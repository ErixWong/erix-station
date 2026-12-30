# FDE Station Design Specification

> **Language:** English · [简体中文](fde-platform.zh.md)

> Status: **specification + platform already live** (v0.1.62, 5 FDE containers running, re-checked 2026-11-10; items still marked "not implemented / pending decision / pending company confirmation" inside a section are governed by that section's own marker — this line does not blanket them)
> Origin: six rounds of design discussion on 2026-09-12, archived in an internal-network Gitea issue #24 (its hostname lives in the cold layer: `~/projects/docs/station-dev-machine.md`)
> Upstream: erix-agent (the engine); this document describes **the host platform** only.
>
> **This document states only "what it is".** To understand "why", to see **the rejected options**, and how to derive scenarios it does not cover, read [`principles.md`](principles.md).
> The list of documents still to be written is in [`../README.md`](../README.md).

---

## 0. Open questions (blocking downstream work, look here first)

| # | Question | Impact | Status |
|---|---|---|---|
| Q1 | Does the company already have a unified LLM gateway (candidate analysis and activity screening: see [`llm-gateway/llm-gateway-selection.md`](llm-gateway/llm-gateway-selection.md); one-api / one-hub were dropped because they stopped being updated) | Decides whether the portal does "tenant binding" or "also acts as the gateway" (§11) | ⚠️ undecided |
| Q2 | Ownership of egress control | The platform side guarantees the credential layer (virtual key) plus auditing; network-layer blocking (whether a container may reach the network, which domains it may visit) is the security team's job (§11) | ✅ decided: external dependency (security team), decision-maker 2026-09 (issue #3) |
| Q3 | What local admin is for: break-glass only, or also available to FDEs? | Authentication design (§6) | ⚠️ undecided |
| Q4 | LLM virtual key granularity: one key per FDE, or one per customer project? | Cost attribution precision vs the number of keys (§11) | ⚠️ undecided |
| Q5 | Port tiers: build both the project level and the run level, or start with the project level only? | Port-model complexity (§8) | ⚠️ undecided |
| Q6 | Deployment shape: bare docker on the same host machine, or K8s later? | Orchestration implementation (§14). Currently designed for **a bare Linux host + Docker** | Provisionally bare metal |
| Q7 | The portal's tech stack and dependency policy: zero-dependency Node, or are framework dependencies allowed? | Implementation choice | ✅ decided (native `node:http` + native frontend, zero web frameworks; runtime dependencies are `pg` and a YAML config parser, principles.md; landed in WP1) |

---

## 1. Positioning

**The development workstation platform for FDEs.**

| | |
|---|---|
| **What it is** | Manages the lifecycle, identity, access paths and cost of "one container mini computer per FDE"; provides one shared Web chat interface that drives the erix agent inside the containers; lets an FDE reach the dev server pages started by their own projects |
| **What it is not** | Not the agent implementation (that is erix-agent); not a multi-role orchestrator (erix's boundary stops at a single task); not code hosting |
| **Why build it in-house** | The shape of FDE work (several customer projects in parallel, needing a real machine to run dev servers plus browser verification, needing a human to take over) does not match general-purpose CI / sandbox platforms; and erix-agent's host contract (the injectable `runToolLoop`) is naturally suited to doing this |

### Key premises (confirmed in the discussion)

- The host is **one bare Linux host**; containers are managed by Docker itself (no K8s)
- Container cost **is not a constraint**
- **The isolation unit is the project directory (cwd), not the container** — the container is just "a mini computer" (the v0.1.x original wrote "repository / worktree"; **D8 has revised it** ⇒ appendix A.1)
- Several runs may run in parallel in the same project (`ERIX_AGENTD_CAPACITY` defaults to 2; a run's data/notes/transcript/artifacts are isolated per run); **clashes on working files are borne by the user (git is the backstop)**, and only if trampling actually shows up do we add an execution lock at project granularity — **there are no worktrees** (see [`directory-as-project.md`](directory-as-project.md) "parallel runs in the same project allowed"); back-flow still goes through fork/PR
- Pair programming is **not needed**: fork + PR is enough

---

## 2. Terminology (to avoid confusion with existing concepts)

| Term | Meaning |
|---|---|
| **FDE container** | One FDE's "mini computer": a long-lived development environment |
| **project** | A repository directory inside the container: `~/projects/<project>` |
| **run** | One `runToolLoop` lifecycle (one agent task) |
| **worktree** | git's own linked worktree. **It is currently not the isolation unit of a run**: a run works directly inside `~/projects/<project>` (cwd) (the D8 revision ⇒ appendix A.1). The v0.1.x-era definition was "a git worktree exclusively owned by one run, `~/worktrees/<project>-<runId>`, branch `agent/<runId>`", and `prepareWorktree`/`cleanupWorktree` have since been removed wholesale |
| **slot** | A block of ports assigned to one run |
| **session** | A chat session (a UI concept); one session strings several runs together |
| **ingress** | The single entry gateway (Traefik), the mandatory path of every external request |

> ⚠️ Beware the double meaning of the word `projects`: on the **dev machine**, `~/projects/` is the workspace root (where pi loads AGENTS.md level by level); inside an **FDE container**, `~/projects/<project>` is a user project directory. When writing documents or code, always distinguish them explicitly.

---

## 3. Overall architecture

> **Current stance for issue #117 phase 2**: where the old LLM-gateway details kept further down in this file mention a real upstream key, per-provider direct sending, or station-mock-llm, all of that is a historical design; today LiteLLM holds the model catalog and the upstream credential, and Traefik injects the per-FDE virtual key and sends every FDE route to the single `llm-gateway` service. The runtime contract is in [`../data/model.md`](../data/model.md) §1.20 and [`../../deploy/litellm/README.md`](../../deploy/litellm/README.md).

```
                          ┌──────────────────────────────────────────────┐
  FDE browser ───────────▶│  ingress: Traefik (host net; owns 80/443,     │
                          │ --api=false; sole ingress; joins no docker net)   │
                          └───┬───────────────┬──────────────┬───────────┘
      station.<domain>        │               │ *.fde.<domain>│  llm.<domain>
    (portal: login/projects/chat)│               │ (proj preview) │(LLM calls: Traefik
                              ▼               ▼              │  injects credentials by source subnet)
                    ┌──────────────────┐  ┌──────────────────────────────┐ ▼
                    │  station-portal  │  │ FDE container "alice" (own   │ ┌───────────────┐
                    │  users/proj/ports │  │ own /29, e.g. 10.200.1.0/29 │ │ LLM gateway   │
                    │  lifecycle        │  │  station-agentd (daemon/bridge)│ │(backend net;   │
                    │  events/SSE      │  │  station-runner (child proc/run)│ │ data-plane pub;│
                    └────────┬─────────┘  │  :4000+ dev servers          │ │ 127.0.0.1:4100 │
                    backend network        │  workspace volume            │ │ admin unpub)   │
                    publish only          └──────────────┬───────────────┘ └───────────────┘
                    127.0.0.1:8080       sole DB writer    │ all outbound (zero listening):
                    ┌────────▼─────────┐                │ via Traefik /api/internal
                    │  station-db      │◀───────────────┘(SSE downlink + POST uplink)
                    │  postgres        │  (the internal API loops back to the portal via Traefik; the container never connects to the DB directly)
                    └──────────────────┘
```

> Process names inside the container (station-agentd / station-runner) ⚠️ pending the decision-maker's confirmation; the fully-outbound container ↔ portal model is the decision-maker's ruling (2026-09, issue #3 comment, D1'/D2'), see §10.3 and [runner-integration.md](runner-integration.md); under H-B everything outbound goes **through Traefik** (internal API + LLM injection, decision-maker 2026-09, issue #5 final).

**Networking** (H-B final, decision-maker 2026-09, issue #5):
```
Traefik: host network (no docker network attached at all; the host is naturally the .1 endpoint of every bridge, so it can reach every /29)
docker network: backend    ← portal + station-db + station-litellm (litellm profile)
docker network: fde-alice  ← only alice's containers (10.200.1.0/29, the portal manages IPAM)
docker network: fde-bob    ← ... (10.200.2.0/29)
~~edge / control~~ dropped: Traefik on the host needs no edge; the shared control network was the root of lateral privilege escalation (§5)
```

> **The single source of truth for the network and access topology is [`topology.md`](topology.md)** (topology, IPAM, links L1–L10, routing model, hardening checklist, connectivity matrix, reconciler, measured evidence); §5/§6.4/§10.3/§11 of this document are already aligned to H-B, and the details are governed by topology.md.

---

## 4. Component responsibilities

| Component | Responsibilities | Explicitly not done |
|---|---|---|
| `station-edge` (Traefik, **host networking**, exclusively owns 80/443, `--api=false`) | TLS, routing by host, forwardAuth, **LLM credential injection by source subnet** (H-B, §11), access logs (raw, not the audit truth), the single outward-facing entry point | Does not touch business logic |
| `station-portal` | The user system, project/port allocation, container lifecycle, events and messages, SSE, LLM-gateway **tenant binding** (opening / revoking / quota of virtual keys, see §11; the gateway itself is a separate component, not a module inside the portal), usage accounting | Does not run agents, does not execute tools, does not hand-roll an LLM streaming proxy |
| `station-db` (Postgres) | Users/sessions/messages/transcript/events/port tables/usage/audit | Does not store code |
| `fde-<name>` (an FDE container) | `station-agentd` (the resident daemon/bridge, the only thing making outbound connections to the portal) + `station-runner` (one child process per run, running the erix agent) + dev servers (process model: see [runner-integration.md](runner-integration.md) §2, naming ⚠️ pending the decision-maker's confirmation); platform state always lands in the DB through the portal's internal API — **the container never connects to the DB directly** (decision-maker 2026-09, issue #3 comment) | Does not publish ports, **listens on no outward-facing port**, does not mount `docker.sock`, **holds no platform secret (DB credentials included)** — the only platform credential is the per-container token, held by agentd alone |

**Only `station-docker-proxy` mounts `/var/run/docker.sock` (read-only)**; the portal **does not mount it directly**, it reaches the Docker API through `DOCKER_HOST=tcp://station-docker-proxy:2375` — the proxy is an in-house zero-dependency Node admission proxy (a 12-entry method+path allowlist plus a parameter-level allowlist for `POST /containers/create`; the full contract is in deploy-contract §5.1. The earlier "tecnativa/docker-socket-proxy + category-level env allowlist" design has been replaced). FDE containers never mount it.

---

## 5. Networking and isolation model (H-B final, decision-maker 2026-09, issue #5)

> This section has been rewritten for the H-B final (the two final ruling comments in issue #5). **The single source of truth is [`topology.md`](topology.md)** (the full L1–L10 link chain, the connectivity matrix, the 10-item hardening checklist, the 9 measured pieces of evidence, the reconciler's responsibilities); this section keeps only the spec-level model and its invariants.

### 5.1 Topology (this decides everything)

**Network inventory**:

| Network | Members | Subnet |
|---|---|---|
| **host** | Traefik (host network mode, no docker network attached at all, exclusively owns 80/443) | — (occupies no docker network) |
| **`backend`** | portal (publish only on the `127.0.0.1:8080` loopback) + station-db + station-docker-proxy + the LLM gateway (joins via an opt-in profile in issue #117 phase 1) | **explicit `172.30.0.0/24`** (isolated from the FDE pools `10.200.0.0/16` / `10.201.0.0/16`, topology.md §2/§3; the member table follows deploy-contract §2.1) |
| **`fde-<name>`** | that FDE's main container + its own services (db/redis/sidecar) | **one dedicated `/29` per FDE** (default pool `10.200.0.0/16`; large FDEs reserve `10.201.0.0/16` `/28`), the portal manages IPAM (topology.md §3) |

**Dropping `control` (the correction in this revision)**: the old "portal + db + all FDE containers sharing `control`" meant that any FDE container could connect directly to the portal and to other FDE containers — **the shared network is the root of the isolation hole behind lateral privilege escalation** (evidence in the body of issue #5). Under H-B the portal no longer shares a network with any FDE container; the container → portal internal channel now goes through Traefik (§5.3).

**Isolation mechanism: originate vs forward**:

- The host is the `.1` endpoint of every bridge, so a connection **originated** from the host to any container in a `/29` works by nature — Traefik on the host network inherits exactly this capability (measured: host-network service → custom bridge container ✅, topology.md §10 evidence 1)
- **Forwarding** between containers across bridges is dropped by the `DOCKER-ISOLATION` chains: FDE A → FDE B is blocked on every port, and even "a multi-homed container doing L3 forwarding + two-way static routes" does not get through (measured, topology.md §10 evidence 3/5)
- → **isolation between FDEs is guaranteed by the topology, with zero configuration**: with no shared network, there is no second path

### 5.2 Holes that must be plugged at the same time (H-B updated version)

| Hole | Consequence | The fix |
|---|---|---|
| `-p 4000:4000` published on the host | bypasses ingress, direct access | FDE containers are never published; only Traefik (host network) holds 80/443 |
| shared docker network | alice's container reaches bob directly with `curl bob:4000` | **a dedicated `/29` per FDE**, no shared network at all (`control` is dropped, §5.1) |
| **container → host service** (a newly added hole) | **measured**: from an FDE container the host's `gitea:3000` / `mssql:1433` / `portainer:9000` are reachable via the gateway IP (a gap shared by all options, topology.md §6 item 7) | **layered firewall**: tighten two layers, INPUT (host-local services) + DOCKER-USER (forwarded/published traffic), with rules generated from the exact CIDRs of `fde_networks` (covers both pools, including `/28`) — see topology.md §6.1 |
| a tunnel built inside the container (cloudflared/ngrok) | bypasses the platform and goes straight to the outside | the security team's network-layer policy (§11.4, issue #3) + platform auditing |

### 5.3 "not published" does not mean "listens on no port"; the actual paths under H-B

The dev server inside the container **still listens** on ports (4000+), it is just reachable only inside the container's own `/29`:

- **Preview**: Traefik (host) → forwardAuth (`http://127.0.0.1:8080/api/forward-auth`) → straight to the container IP `http://10.200.<n>.2:<port>` (one router+service per allocation, §6.4; topology.md §4-L2)
- **All platform channels are outbound, through Traefik** (the direction reversal is the decision-maker's 2026-09 ruling, comment on issue #3; going through Traefik is H-B final D-5, issue #5): no runner listens on a port inside the container any more (the 3000 role is dropped, §12.3), and the portal **never accesses the container on its own**; `station-agentd` is entirely outbound — `https://station.<base>/api/internal/*` (container side: `--add-host station.<base>:<gateway IP>`), and on Traefik an `ipAllowList` (derived exactly from `fde_networks`, one `/29` or `/28` per `subnet`, topology.md §5.1) restricts the source before looping back to the portal at `127.0.0.1:8080` (SSE downlink + POST uplink, §10.3; for the trade-off comparison see [runner-integration.md](runner-integration.md) §11.2; topology.md §4-L3)
- **LLM calls**: worker → `https://llm.<base>` → Traefik injects the per-FDE LiteLLM virtual key by source subnet → a single `llm-gateway` service → LiteLLM (default host loopback `127.0.0.1:4100`; topology.md §4-L7)
- **hosts injection (when the FDE container is created, via docker `--add-host` or an equivalent controlled way)**: inside the container, resolving `station.<base>` and `llm.<base>` **goes through neither internal nor public DNS**, and both map to that FDE's bridge gateway IP (default pool `10.200.<n>.1`; large FDEs `10.201.<n>.1`). The development-time `*.localhost` workaround is invalid inside containers and must be injected the same way (env.md §0/§1; topology.md §4-L3)

---

## 6. Access control and authentication

### 6.1 "visible only to its owner" = two things holding at the same time

| Layer | Mechanism | Attacks it blocks |
|---|---|---|
| ① **Network topology** | a dedicated `/29` per FDE; dev ports not published; Traefik on the host network reaches every container with zero attachment (H-B, §5) | other FDEs' containers connecting directly; direct connections from the internal network / the public internet to host ports |
| ② **Front-door authorization** | Traefik forwardAuth: looks up `preview_grants` (the preview grant credentials) by token hash to resolve `user_id`, then compares it against the `fde_id` and the `exposure` of the allocation the hostname maps to (the owner in person or an explicit admin are exceptions, see portal.md §2.7 step 5; **the cookie `sub` is not resolved**; `login_sessions` is consulted only for the portal's own session check, also by hash; details in [portal.md](../api/portal.md) §2.7 / [topology.md](topology.md) §5.2) | other people on the same VPN, a phished session, a forwarded link |

**① without ②**: anyone who can reach ingress can see it → the requirement is not met.
**② without ①**: one `curl 172.x.x.x:4000` bypasses the door → worse (the illusion of protection).

> **Core principle: authentication sits at the edge, and the application itself is unaware of it.** The dev server gets no modification at all; the agent inside the container reaches its own services over `127.0.0.1`, completely unaffected.

### 6.2 Why not IP allowlists / basic auth as the primary mechanism

- **IP allowlist**: VPN pools and DHCP change; **the company's egress NAT collapses everyone into the same source IP** (either loose enough that everyone can see it, or strict enough that you cannot even get in); it fails on multiple devices, phones, customer sites. → the right layer to use it at is "the whole platform is reachable only inside the VPN internal network".
- **basic auth**: the browser resends credentials automatically per host+realm (a leak surface on shared browsers / screen recordings); a password prompt per subdomain; static key rotation and departures mean editing container by container; it cannot express graded visibility; no access auditing; SSO is not reused. → use it only as **a fallback** (deny-all when forwardAuth is down) or for internal non-browser clients.

### 6.3 Domains and cookies (the two traps you will certainly hit)

| Trap | The fix |
|---|---|
| **SameSite kills the iframe**: the portal is on `station.a.com`, the preview on `b.com` → cross-site → inside the iframe the cookie is not sent, and the preview shows the login page | **Put the FDE pages under the same registrable domain as the portal**: portal = `station.<base>`, preview = `alice-p-4000.fde.<base>`. Same site → `SameSite=Lax` sends normally inside the iframe. ⚠️ **the P1 preview grant credential is no longer the portal session cookie**: the portal issues a one-time ticket, and forwardAuth exchanges it for **a host-only preview cookie on the preview host** (the portal session cookie is host-only and is never sent to the preview domain) — the same registrable domain layout is kept so that "the preview host's own cookie" is same-site inside the iframe; details in [portal.md](../api/portal.md) §2.5/§2.7/§2.8 |
| CSP / caching / Referer leaks | `Content-Security-Policy: frame-ancestors https://station.<base>`; `Cache-Control: private, no-store`; `Referrer-Policy: no-referrer` |

### 6.4 Traefik skeleton (H-B, decision-maker 2026-09 final, issue #5)

```yaml
# ===== static configuration (traefik.yml / CLI args) =====
# Traefik runs on the host network, exclusively owns 80/443, admin fully off
api: false   # --api=false: FDE can reach Traefik, so leaving dashboard/API on makes it a jump host (topology.md §6 item 1)
entryPoints:
  websecure:
    address: ":443"
    http:
      # Measured conclusion: aliasHeadersStrategy must be placed under entryPoints.websecure.http --
      # Writing it as entryPoints.websecure.aliasHeadersStrategy makes Traefik fail to start outright (schema validation error).
      aliasHeadersStrategy: delete   # Prevent header-alias spoofing: alias headers such as X_FDE_Identity can bypass injection,
                                     # Traefik itself warns at startup (measured, topology.md §10 evidence 9)
      # the public entryPoint does not trust forwarded headers: do not configure forwardedHeaders.insecure,
      # source determination always uses the request remote address (see the dynamic config and the "security premise" note below).
```

```yaml
# ===== dynamic configuration (portal writes file provider via reconciler, same source as DB port_allocations / route outbox) =====
http:
  routers:
    # portal (browser ingress for login/projects/chat/SSE)
    portal:
      rule: "Host(`station.<base>`)"
      entryPoints: [websecure]
      priority: 100
      service: portal
    # internal API: mounted on the station.<base> chain + source allowlist (H-B final D-5).
    # priority must be > portal, otherwise under the same Host the portal route may match first and bypass internal's ipAllowList.
    internal:
      rule: "Host(`station.<base>`) && PathPrefix(`/api/internal`)"
      entryPoints: [websecure]
      priority: 200
      middlewares: [internal-allow]
      service: portal
    # preview: one router + one service per allocation (exact Host match, each with its own priority).
    # Rejected the original "single HostRegexp + service: fde-dynamic" "zero per-port config" plan --
    # a single service cannot express per-allocation backend addresses and lifecycle (issue #9, topology.md §5)
    fde-alice-p-4000:
      rule: "Host(`alice-p-4000.fde.<base>`)"
      entryPoints: [websecure]
      priority: 200
      middlewares: [fde-auth, strip-cookie]
      service: fde-alice-p-4000
    # LLM injection: one router + one headers middleware per FDE (each with its own priority);
    # identity comes from network source (ClientIP), not self-reported; forbidden to write a fallback route without a ClientIP condition (no match 404 = default deny)
    # (issue #117 phase 2: inject LiteLLM virtual key per binding by fde_llm_bindings;
    #  all FDEs share the llm-gateway service; no binding generates no LLM route = fail-closed;
    #  this segment is actually published in a separate file llm-routes.yml, mode 600)
    llm-alice:
      rule: "Host(`llm.<base>`) && ClientIP(`10.200.1.0/29`)"
      entryPoints: [websecure]
      priority: 200
      middlewares: [llm-key-alice]
      service: llm-gateway
    # Large FDE (/28) example: rule: "Host(`llm.<base>`) && ClientIP(`10.201.7.0/28`)" (subnet derived from fde_networks, topology.md §5.1)
  middlewares:
    fde-auth:
      forwardAuth:
        address: "http://127.0.0.1:8080/api/forward-auth"   # Traefik is on the host, portal is published on loopback, no longer addressed over the container network
        authRequestHeaders: [X-Forwarded-Host, X-Forwarded-Uri, X-Forwarded-Method, X-Forwarded-Proto, Cookie, Origin, Access-Control-Request-Method, Accept-Language]   # #241: Origin/ACRM must be in the allowlist, otherwise portal can neither recognize preflight nor echo ACAO (headers outside the allowlist are all dropped); #1031: Accept-Language in the allowlist, otherwise the preview host's deny text (domain unassigned / ticket invalid / released...) cannot render in the reader's language -- users who never set a locale cookie always fall back to Chinese
        authResponseHeaders: [X-Auth-User]
    strip-cookie:
      headers:
        customRequestHeaders:
          Cookie: ""   # after allow, delete Cookie: preview cookie reaches only forwardAuth, never passed through to upstream (B2 measured verification)
    internal-allow:
      ipAllowList:
        # derived precisely from fde_networks: one entry per subnet whose state in {allocated,active} (topology.md §5.1).
        # example (if fde_networks currently has the two blocks 10.200.1.0/29 and 10.201.7.0/28):
        sourceRange: ["10.200.1.0/29", "10.201.7.0/28"]
        # ⚠️ pool range ≠ allowed range: 10.200.0.0/16 / 10.201.0.0/16 are only value pools, forbidden to write directly into sourceRange
        # do not configure ipStrategy.depth / ipStrategy.excludedIPs: default to judging by request remote address (does not read X-Forwarded-For)
    llm-key-alice:
      headers:
        customRequestHeaders:                 # override any Authorization shipped with the container (measured: forged headers can be overridden)
          Authorization: "Bearer <the real upstream api_key of the alice binding>"   # 2026-09-20 revision (issue #38): there is no longer a platform virtual key / X-FDE-Identity
  services:
    portal:
      loadBalancer:
        servers: [{ url: "http://127.0.0.1:8080" }]
    fde-alice-4000:
      loadBalancer:
        servers: [{ url: "http://10.200.1.2:4000" }]   # container IP; drift on rebuild is rewritten by reconciler (H-B's only tech debt, topology.md §4-L8/§8)
    llm-provider-<first 8 chars of id>:
      loadBalancer:
        servers: [{ url: "<llm_providers.base_url, e.g. http://127.0.0.1:4000>" }]   # 2026-09-20 revision (issue #38): send directly to per-provider upstream, no longer share llm-hub
        # responseForwarding.flushInterval must be set small (≤100ms), otherwise the token stream is buffered into one chunk (topology.md §6 item 5)
```

> **Preview-link Cookie boundary (B2, already verified by a real run with `traefik:v3` + `traefik/whoami`)**: `fde-auth`'s `authRequestHeaders` is a **minimal allowlist** -- forwardAuth receives only `X-Forwarded-*` (Host/Uri/Method/Proto) and `Cookie` (the preview credential `__Host-fde_preview`; the portal session cookie is host-only and cannot reach the preview host). After allowlisting, the `strip-cookie` middleware **deletes `Cookie`**, ensuring the request headers the preview upstream (dev server) receives have **no `Cookie`** (whoami echo: upstream has no `Cookie` header). **Method coverage (#263 re-tested and confirmed, 2026-10-13)**: stripping is **consistent across GET/POST/PUT/PATCH/DELETE** (same-version `traefik:v3.7.13` clean testbed + live echo two-method re-test), the B2 promise holds; the once-suspected "only effective for read methods" is not reproducible and has been falsified and closed. The app's own session credentials therefore **must not rely on Cookie**, but go through `Authorization: Bearer` (for the notice see `~/AGENTS.md` preview-access section item 7 / #262). **The 302 stage**: when forwardAuth returns `302 + Set-Cookie + Location`, Traefik **passes that response through to the browser verbatim** (does not strip `Set-Cookie`, does not cache); `Location` must be an **absolute URL** (portal §2.7 step 6 already does this; a relative path would be rewritten by Traefik into a path relative to the forwardAuth address).

> **Probe discipline for preview assertions (transferred to #227)**: a probe that only hits one method can yield a wrong layer verdict. On 2026-10-12 a single echo endpoint returned `GET / → COOKIES=None` but `POST / → COOKIES=sid=…`, and that was read as "the edge strips cookies only on read methods"; the reading was falsified the next day by a three-way re-test (#263 closed as `not_planned`, see the method-coverage paragraph above). **Preview-related assertions therefore must probe both directions (a read method and a write method) before attributing a behaviour to a layer** ([measured] 261012, corrected 261013).

> **Preflight and deny CORS (#241, measured on real hardware with `traefik:v3.7.13` on 2026-10-11)**: ① **preflight is allowed without auth at portal** (no `cors`/`headers` middleware added at the edge): the upstream dev server already returns `Access-Control-Allow-Origin` itself; Traefik's CORS middleware writes headers **before** the reverse proxy, and `ReverseProxy` does **`Add` rather than `Set`** on the backend response, so stacked the client receives two `Access-Control-Allow-Origin` → the browser reports "contains multiple values" and breaks an otherwise-healthy credentialed request. After the preflight is judged allowed by portal, Traefik forwards `OPTIONS` verbatim to the upstream, and the app returns `Access-Control-Allow-*` itself (measured 204 + full set of headers). ② **the deny branch's response headers are passed through by Traefik to the client**: when the auth sub-response returns `403`, the status code, response body, and **custom response headers** the client receives are all sent by portal (measured: `Access-Control-Allow-Origin`/`-Allow-Credentials`/`Vary` all appear; per-hop headers like `Connection`/`Keep-Alive` are dropped). So echoing ACAO only needs to be done in portal's deny branch (see portal.md §2.7).

portal's `/api/forward-auth` logic: **parse `X-Forwarded-Host` → look up `port_allocations.hostname` exactly → look up `preview_grants` by token hash (one-time ticket / host-only preview cookie; only portal's own session looks up `login_sessions`) → authorize by `exposure`** (**does not parse the session cookie's `sub`**). Port/slot allowlisting and audit logging all happen here; for execution order and failure semantics see [portal.md](../api/portal.md) §2.7 and [topology.md](topology.md) §5.2, not redefined here.

**The admin console entry is in place (#450 / feat-261105-01, 2026-11-05)**: the admin plane is no longer just "a few more
`/api/admin/*` endpoints on the same host", but a separate entrypoint + separate host** -- entrypoint `adminsecure` (port 9443, hardcoded in the static config)
+ host `admin.<umbrella domain>` (overridable by `ADMIN_PUBLIC_HOST`). This entrypoint mounts only three routers (admin API `/api/admin/*`,
auth-related `/api/auth/*` + `/api/me`, SPA catch-all), all with `tls: {}` (certs loaded from `dynamic/tls.yml`);
The user entrypoint uses a higher-priority (300) deny route to block `/api/admin/*` as `404`, while the admin entrypoint uses explicit exclusion rules to block
non-allowlisted `/api/*` as `404` too. **Preview routes still mount only on the user entrypoint** (the admin host cannot reach others' previews).
Capability boundaries are therefore decided by the intersection of "host x entrypoint", independent of which origin the page renders in (hash routing unchanged).
For details and the real-machine verification matrix, see [`../deploy/edge-routing.md`](../deploy/edge-routing.md).

**Admin console nav is a grouped left sidebar (issue #818)**: the top bar keeps only "who am I / how do I get out" (title / identity /
language / logout), all 15 sections sink into the sidebar's **6 groups** (Users & workspaces / Models & capabilities / Platform access / Platform config /
Runtime observability / Macros) + one pinned item "About" at the bottom (no group: it doesn't help anyone decide). The sidebar and the content are **two independent scroll surfaces**,
narrow screens (< 900px) auto-collapse into a 44px icon rail, full-word tooltips come from CSS `:focus-within` / `:focus-visible` (keyboard-accessible,
no hamburger drawer). **Expansion policy**: by default only the group of the current route is expanded, navigating forces the target group expanded (the group you just clicked into staying collapsed =
you can't see where you are); under the "Jump to..." filter state all groups are force-expanded, clearing restores it. Expansion state is stored in the browser `localStorage`, key
`admin.nav.expanded` (value = array of group ids) -- **it is "which groups this browser wants to see today", not an account attribute, so it does not go into the DB**.
Group names are new i18n keys `admin.navGroup.*` (the names and routes of those 15 items in `admin.tabs.*` are not changed by a single character).
**Group icons are self-maintained inline SVG** (no icon library imported): the geometry is in `portal/frontend/src/lib/icons.ts`, rendering goes only through
`components/AppIcon.vue`; a missing key ⇒ an empty `<svg>` is returned and it does not throw (one decoration missing, not the whole navigation gone).
The procedure for adding an icon and the trigger condition for "when it's worth switching to an icon library" are written in that file's header comment (later #817 reuses the same rules).

**Routes are generated by portal and idempotently published to the Traefik file provider via reconciler, same source as the DB port allocation table** (DB transaction writes `port_allocations` + route outbox/revision, §8.1) -- manual edits are not allowed, nor are FDE containers allowed to self-register via labels (the two properties "not in the route table = unreachable" and "FDE cannot self-register routes" must hold). The dynamic config file contains all virtual keys, host file permission **600**, writable only by portal and read-only for Traefik (topology.md §6 item 8).

> **LLM gateway credential entry tightened (H-B)**: the LLM gateway data plane accepts only the `Authorization` header injected by Traefik via the `fde-<name>-llm` router; the gateway must explicitly **reject** other credential input channels (`X-API-Key`, HTTP Basic, cookie, query token) — otherwise a container can bypass the "source subnet → identity" determination and present credentials directly (topology.md §4-L7).

> **Security premise (ipAllowList / ClientIP both judge by request remote address, does not read `X-Forwarded-For`)**: containers go **directly to the host Traefik (host:443), with no proxy in between**, which is the premise for "source subnet = identity" to hold. Written as a config constraint: the public entryPoint does not configure `forwardedHeaders.insecure`; `ipAllowList` / `ClientIP` do not configure an XFF-based `ipStrategy` (`depth` / `excludedIPs`). **Acceptance item**: forged/duplicated `X-Forwarded-For` headers must not affect source determination (the reverse assertion of topology.md §10 evidence 8).

### 6.5 Access tiers (reusing the Codespaces vocabulary)

| Tier | Meaning |
|---|---|
| `private` (default) | Only the owner can access (the owner's preview grant credential, or an explicit admin exception — the deciding subject is the preview grant credential, not the session; see portal.md §2.7 step 5) |
| `org-visible` | Visible to authenticated colleagues (opened only when needed) — **not enabled**: the write side has no entry (see the stance note below) |
| `public` | token link / truly public (**not granted by default**) — **not enabled**: same as above |

> ⚠ **Delivery stance (#250 ruling, 2026-10-11)**: the three tiers in this table are **the complete set of the vocabulary**; what is actually delivered is only `private`.
> The only write point in the whole repo = `private` hardcoded at account creation (`portal/src/portalloc.js:101`), **no UPDATE** (on a real host all 20 live allocations are `private`).
> Rationale (the decision-maker): **previews are not shared externally** — once a test environment is left open long-term, it comes to be treated as production; ad-hoc person-to-person sharing goes through the §2.8 one-time ticket.
> Also: access control blocks "access" but **cannot block "misidentification"** — the only marker an outsider can see is the domain (the current `*.fde.erix.vip:8090` looks like the real site);
> If we want to signal the test nature externally (candidates: an umbrella domain such as `*.lab.erix.vip`), that is **an external branding decision**, requiring changes to both the Traefik host and the cookie domain; **unresolved**.

---

## 7. Account lifecycle

### 7.1 Dual-channel authentication

| | FDE day-to-day | Local admin |
|---|---|---|
| Source | OIDC (JIT provisioning: on first login the record is provisioned by email; **role is not decided by claims**) | portal local tables |
| Credential | Company SSO | Password hash + **mandatory TOTP** (target argon2id; the P1 skeleton temporarily uses `crypto.scrypt`, migration item in portal.md §2.9.4) |
| Count | N | 1~2 (written into the on-call document) |
| Purpose | Day-to-day | break-glass, initial bootstrap (the first admin can only be created locally) |
| Audit | Routine | **mandatory audit + alert on every login/operation** (a local-account login is itself an anomaly signal) |

**`role` is assigned locally by the platform** (admin console / `bootstrap-admin`); the IdP's group claims **do not participate in authorization** (ruling `2026-11-30`):
SSO only answers "who you are" (record provisioned via JIT by email); "what you may do" is decided only in the portal's local tables.
⇒ OIDC onboarding does **not depend** on group claim names, it only needs issuer + client registration; the admin console's role dropdown is this project's authorization entry, not a temporary piece waiting to be deleted.

**Boundary of the login authentication methods (issue #1214)**: that change touches **only how a local account signs in on the user face** —— three independently tickable, conjunctive methods (passphrase + email verification code + TOTP, portal.md §2.2); turning the passphrase off means passwordless login, and that is confined to the user-face host. The admin console entry and the local `admin` account remain **passphrase + mandatory TOTP**, and the OIDC convention (issue #135) is unchanged.

Two **identity guardrails** (issue #648):
- **The last active admin cannot be killed by a single PATCH**: changing some account's `role` to a non-`admin` value, or its `status` to `disabled`, whenever the result leaves no active admin in the database ⇒ `409 last_admin`. The test is judged on the **target account**, regardless of whether the actor is an admin; **but when `actor` is the target itself (self-demotion / self-disable) the confirmation flag cannot exempt it** — once demoted, nobody could promote that person back into the admin console, so `confirm_last_admin: true` is blocked all the same (`details.field` points at the cell actually being changed). Only when **another** admin handles the last active admin does `confirm_last_admin: true` let it through, and an extra audit line is recorded. The contract is in portal.md §`PATCH /api/admin/users/:id`. The "count 1~2" row of the table above is held up by this: break-glass accounts are not left with nobody able to enter the admin console at all after a misclick.
  - **The same invariant also covers the three automatic write paths (issue #1001)**: `git-credential.js` (`updateAssignedAccount` revoking a credential, active→awaiting_credential), `provisioner.js` (`onboardFde` aligning with git state, active→awaiting_credential) and `offboarding.js` (the `disable-user` step of §7.3 setting `disabled`) can equally move a person out of the active-admin set; all three have been wired to the **same** advisory lock as the admin console's PATCH/DELETE + the same `UPDATE ... WHERE` guardrail (never introducing a separate new lock key), **and they take locks in the same order as the admin console** (first take the target row with `... FOR UPDATE`, then `pg_advisory_xact_lock`, otherwise the two opposite directions would wait on each other into a cycle), and on a hit they throw `last_admin` ⇒ **`409`** (the `git-credential` one answers 409 directly via `DELETE /api/admin/fdes/:name/git-credential?host=…`; the `provision` one is mapped to 409 by a dedicated catch branch in `http.js`, so it is not swept into `500 provision_failed`; the `disable-user` one is a background step machine that only marks that step `failed`). **State after rejection**: `users.status` definitely does not change (the guardrail UPDATE rolls back in the same transaction); credential deletion has already hoisted the pre-check ahead of the file/audit writes ⇒ so on rejection neither is touched; but `onboardFde`'s earlier steps (network allocation, the `containers` row) **may already be committed** — that is the pre-existing shape shared by any onboardFde failure, retried to convergence by the reconciliation loop, it is not "nothing changed". Details in portal.md §`PATCH /api/admin/users/:id`.
- **Someone without a workspace is not left parked in the workbench**: the workbench admission gate only looks at "is there a workspace" (`!fde_name`, independent of `role`) — a person with `role='fde'` but an empty `fde_name` (the ④ class of #648) gets a server-side error on every API call in the workbench (the 500 `internal` from `/api/dirs` and the `validation_failed` from `/api/sessions`), so they are rewritten to the admin console just like an admin without a workspace; whereas someone who has both a workspace and admin rights still gets into the workbench as before.

### 7.2 onboarding = one workflow (5 steps)

1. Create the user record (role comes from the claim)
2. **Allocate a subnet (IPAM) → create the `fde-<name>` network → start the container** (H-B final D-1/D-10, issue #5): portal queries `fde_networks` to recommend the next free `/29` (an admin may change it), created explicitly with `docker network create --subnet`; the container **attaches only to its own network** (no more `control` attachment), with the user space bind-mounted
3. **Pre-allocate a whole stretch of preview domains + trigger the derived chains in the same transaction** (introduced by issue #240, with issue #246 delivery ① switching the port source to the global number pool; the decision-maker ruled on 2026-10-11): `ensureFdePreviewPorts` in `portal/src/portalloc.js` writes **a whole block of 10 rows** into `port_allocations` **inside one DB transaction** (`scope='fde'`, port = **the smallest unoccupied aligned block in the global pool `22000–29999`** (#246; the old implementation hardcoded `4000–4009`), `role='spare'`, `exposure='private'`, `state='allocated'`, that is the stance), and **within the same transaction** enqueues the route outbox/revision + materialize revision ⇒ the reconciler **publishes the Traefik routes idempotently** and the materializer rewrites `~/.erix/ports.json`; neither derived chain needs a manual trigger (a PG transaction cannot contain file writes, so it is still "write the desired state + outbox in a transaction", flushed to disk asynchronously by the reconciler, §8.1; historically `port_allocations` was never written by product code, and after rows were inserted by hand the routes and `ports.json` never moved — that is exactly the action #240 set out to eliminate). The idempotency test = the existing partial unique index `port_allocations_live_port_key (fde_id, port) WHERE state <> 'released'` + `ON CONFLICT DO NOTHING` (**coexisting with #246's global index**: rerunning for the same FDE inserts nothing, while a number collision across FDEs rolls the whole thing back and reports `preview_port_block_taken`) ⇒ rerunning `cli.js provision-fde` only fills the gap, and if the block is already complete it inserts nothing and enqueues nothing, with the output line carrying `block=<start>-<end>`
4. **Materialize the user-space files (bind mount)**: portal writes the host `/docker/fde-station/users/<fde>/` directly (H-B final D-6, issue #7, no inbound network needed at all; the earlier wording "landing files inside the container requires the container network to be reachable" is thereby void) — including `AGENTS.md`, `~/.erix/config.json`, the project's `.erix/ports.json`, the templates and `manifest.json`. **The complete contract for the file list, path mapping, atomic writes, UID/permissions, failure retry, rebuild idempotency and project-directory ownership is in [`user-space.md`](user-space.md)** (this item was expanded from the original single-point description "write templates/AGENTS.md" into that contract)
5. **Create the LLM binding**: from the LiteLLM provider and primary model required by the account-creation form (embedding / vision optional) create a model-allowlist-restricted per-FDE virtual key and publish the LLM injection route; the key is written only into the host's Traefik dynamic config (600), **never into the container** (zero LLM credentials inside the container, §11)

> **Boundary**: the platform delivers up to "**one repository directory inside the container** + port allocation + templates" and no further. The platform is not bound to a single git host product; the admin console can create Gitea/GitLab (optionally platform-minted) and GitHub hosts. GitHub is supported via `per_fde_pat`: the platform cannot mint per-FDE credentials for it (credentials are provided by the admin/FDE, the host's mode is permanently "needs credentials", and configuring an admin key is rejected), azure remains unclaimed. The agent does the clone on their behalf; Git credentials are dropped by the FDE through the portal (#110) into the platform-exclusive `platform/git/credentials` (#399: bind-mounted read-only into the container at `/run/erix/git`, so git's 401-erase cannot delete it; FDE-self-configured credentials still go into their own `home/.git-credentials`); GitHub additionally writes `~/.config/gh/hosts.yml` for the gh CLI to read. This write-through credential file does not enter the DB, logs, or audit payloads; details in [`user-space.md`](user-space.md) §4.1.1. The platform does not distribute SSH keys (SSH's mandatory private-key `0600` conflicts with group-readable `0640`).

**Account-creation execution (issue #111 A; the LLM binding updated per issue #146)**: when the admin console creates an FDE, email, `fde_name`, an enabled Git host, plus a provider from the LiteLLM catalog and at least one enabled primary model that supports tool-calling are mandatory. When the catalog is unreachable (the LiteLLM profile is not enabled or is failing) it fails closed and refuses to create the user. The user, the model selection (stored in the `fde_onboarding.steps` JSONB), the Git host binding and the queue record are written within the same DB transaction. The portal background runs provision, user-space materialize and `llm-binding` in sequence and persists step status; a failed LLM key creation only records that step as `failed` and does not block the account itself, while the overall terminal state still follows the Git credential status, taking `done` / `awaiting_credential`. **In `per_fde_pat` mode the credential has not been dropped at account-creation time and the user sits in `awaiting_credential`, yet materialization still takes effect as usual (see [`user-space.md`](user-space.md) §8.1) — platform files are never missing because a credential is still pending**; when an admin/FDE drops the credential and flips the status back to `active`, the portal enqueues one extra materialize revision within the same transaction (issue #183). **The same definition of "live" status also applies to container reconciliation (issue #185)**: an `awaiting_credential` FDE is still inside the reconciler's "should have a container" expected set — when deleting/replacing a Git credential flips the status to `awaiting_credential`, the existing container **must not** be judged an orphan and deleted and recreated (a running run is not killed); `disabled` is still excluded (after offboarding the container is cleaned up as usual). An admin can retry that individual step with onboarding retry; if a binding already exists (for example the admin configured one by hand first), the account-creation step is skipped and does not overwrite. Failures in other steps are still retried explicitly by an admin, and completed steps are skipped.

### 7.3 offboarding (issue #110, implemented; the final policy is in issue #160)

> **Policy (ruled by the decision-maker): decommission = disable only, never delete the account.** The `users` row and all associated DB records are **retained permanently** (audit requires at least 10 years of retention); a workspace is **not auto-cleaned by default**; upstream Git accounts have access revoked via `prohibit_login` and the **upstream account is not deleted**.

```
Immediately disable the account / invalidate login sessions and stop active runs
→ stop the container + revoke the runner token + revoke the LLM virtual key + delete the Git credentials and CLI config
→ revoke upstream Git account access (minted accounts get prohibit_login=true; self-managed credentials of per_fde_pat users are untouched, GitLab deferred)
→ release the network, ports and routes (and revoke the preview grant credentials that are **still `active`** on all allocations of that FDE: revoked unconditionally and idempotently by allocation id, `used` left as is — #252, portal.md §2.8)
→ (only when a retention period is explicitly configured) record the workspace expiry time — deletion only happens in workspace directories once ops has explicitly enabled it
```

Eight idempotent steps (`STEPS` in `portal/src/offboarding.js`): `disable-user` / `stop-container` / `revoke-runner-token` / `revoke-llm-key` / `delete-git-credential` / `revoke-git-account-access` / `release-network-routes` / `schedule-workspace-purge`.

The admin console's `DELETE /api/admin/users/:id` **never deletes the `users` row under any circumstance**: inside the transaction it immediately sets `status='disabled'` + `disabled_at`, clears `login_sessions`/`login_pending`/`api_tokens`, and revokes `preview_grants` (only `state='active'` is revoked, `used` left as is, #252); if FDE resources or a workspace exist it returns `202` and persists the offboarding queue, otherwise it returns `204` (likewise only a disable). The worker executes step by step idempotently, failures can be retried by an admin, and the account stays disabled.

`ERIX_WORKSPACE_RETENTION_DAYS` defaults to **`0` (never auto-clean)**, in which case `workspace_purge_after` is always `NULL`; only an explicit positive number records an expiry time. The expiry sweep only handles records with `fde_offboarding.state='done'`, first guards the deletion of `/docker/fde-station/users/<fde_name>` with the real path, and **deletes no DB rows at all** — users, Git bindings, offboarding records and audit are all retained.

**Re-hiring an FDE with the same name** (issue #161): the original disabled row is reused rather than creating a new one, and the two employments carry over the same user ID and audit/history; for the retention policy and rehire details see the "Offboarding and retention policy" and "Reactivation" sections of [`user-space.md`](user-space.md).

and it comes with a **scheduled reconciliation with the IdP** task (pull the IdP user list → compare → disable; issue #135, SSO scope, not yet implemented). Being disabled on the SSO side ≠ disabled on this platform — **onboarding and offboarding are the two ends of the same workflow, and doing only the former is the most common way an internal platform rots**.

---

## 8. Port allocation model

### 8.1 The DB is the source of truth, the JSON is a derived view

```
DB: port_allocations (authoritative, the only write entry point)
 ├─ id / fde_id / scope(project|run|fde)      ← 'fde' opened up by migration 0018 (#240, §8.2)
 ├─ run_id (always NULL when scope='fde'; project_id was retired with P5, migration 0008)
 ├─ port / role
 ├─ hostname / url            ← generated from the same source as the Traefik route
 ├─ exposure(private|org-visible|public)
 └─ state(allocated|active|released) + released_at
        │ the same DB transaction also writes the route outbox/revision (H-B final, issue #5/#9;
        │ a PG transaction cannot contain file writes, so this is no longer "the route and the DB in one transaction")
        ▼
reconciler publishes idempotently → Traefik file provider (one router+service per allocation, §6.4)
        │ portal writes one way (writes straight into the host bind mount, D-6/issue #7, no container network reachability needed; the contract is in user-space.md)
        ▼
~/.erix/ports.json inside the container (a single FDE-level file, de-projectised by P5, directory-as-project §3; read-only for the agent, never written)
```

**Why the DB is the source of truth**: the URL and the Traefik route must come from the same source (a mismatch is where 502s come from); after a host/portal/Traefik restart the reconciler rebuilds all JSON + routes in full from the DB (self-healing, topology.md §8); concurrent requests rely on the unique constraint + a transaction; only the DB can hold who is using what, when it is reclaimed, and who has been shown it.

**Why the JSON is still there**: an agent can read its ports without issuing an API call (one fewer failure point, works offline); it can be grepped and used for debugging; it fits the "this little computer" mental model.

**Sync rule**: platform → container, **one way**. Since #240 **there is no "request a new port" path**: onboarding already pre-creates a whole stretch (§8.2: one aligned block from the global port pool), and since #246 **which numbers you get is decided at run time** ⇒ inside the container you always take them from `~/.erix/ports.json` (**it is the only source of truth**), never pick your own, and never assume from memory that they are some fixed ports. #246 delivery ② also does **not** open an FDE self-service write entry point: changing the block is still **an admin endpoint** (the "admin changes the block" row of the §8.2 table / portal.md §4.7a), and the FDE side can only **read** through the list endpoints of §4.7a.

**The two places where it is announced (the container side does no port control, it only announces)**: ① `~/.erix/ports.json` (the derived endpoint of this diagram: a whole stretch of allocations + each one's real `url`); ② the `SYSTEM_PROMPT` in `runner/worker.js` (restating "the port stretch is allocated by the platform / **the manifest is the only source of truth** / you must pick from the manifest and bind `0.0.0.0` / do not invent domains or ports / do not ask the platform to add more"). Both places are derived from the same DB facts. Anti-drift tests: `portal/test/materializer.test.js`, `runner/test/system-prompt.test.js` — after #246 neither place may contain a port number (the old wording "restating 4000–4009" was in essence carrying a second manifest around, which is bound to drift when the port pool changes); derive from the constants in `portal/src/previewpool.js` when needed instead of retyping them in the tests.

**The third place (#257 + #258, final 2026-10-12)**: ③ `~/AGENTS.md` is **the single source of truth for the application-side requirement chain** (which conditions preview access must satisfy + who produces each error shape), and ② keeps only a **mandatory pointer** to it — "read `~/AGENTS.md` before starting work" — without restating the rules (copying them into the prompt would make a second source of truth); for the responsibility boundary, the red lines and the anti-drift assertions see [`user-space.md`](user-space.md) §4.1.2.

### 8.2 Allocation policy (onboarding issues **one aligned block from the global port pool**; issue #246 final, replacing #240's "everyone gets 4000–4009")

> **Ruling (the decision-maker, 2026-10-11, issue #246)**: there is **only one port pool globally, `22000–29999`** (8000 numbers = **800 blocks**).
> Onboarding hands out by default "**the smallest unoccupied aligned block in the pool**" (the 1st FDE `22000–22009`, the next `22010–22019` …, block size 10);
> **an admin can override it** (specifying a block start or a single port). **Overlap = a hard invariant** (the decision-maker: "allocation must check for overlap"):
> within live rows `port` is **globally unique**, enforced by migration **0019**'s partial unique index `port_allocations_live_global_port_key
> UNIQUE (port) WHERE state <> 'released'` at the **DB layer**; `released` rows hold no place ⇒ **numbers can be reclaimed and reused**.
>
> **History (#240, superseded by this section)**: #240 fixed the allocation granularity at the **FDE level** but hardcoded the ports as `4000–4009` (everyone the same stretch),
> while the existing index only judged duplicates per FDE ⇒ the real machine's `<fde_name>` and `tetris` held 4000–4009 at the same time (**10 groups of overlap**).
> This ticket only swaps out "which numbers are picked"; it does **not change** the other rulings #240 set: the granularity stays FDE-level; the original plan of "project creation allocates the block's first port +
> an 8-port block (slot) + a per-user total quota" is still void (project registration was retired with P5, `projects.slot` no longer takes part in port allocation,
> `port_allocations.project_id` has already been DROPped by migration 0008, and run-level port blocks are still P2); **an "over the limit" case still does not exist,
> and the error code `port_quota_exceeded` is still a deleted state** (portal.md §1.2 / §3.3; no replacement error code is minted).

| Item | Value | Basis |
|---|---|---|
| Granularity | `scope='fde'` (the third value opened up by migration **0018**; `run_id` is always NULL, consistent with `CHECK ((scope='run') = (run_id IS NOT NULL))`) | §7.2 step 3, migration 0018 |
| Count | by default **one block = 10 rows**, written in one shot at onboarding; no quota, nothing added later; an admin can change the block | the decision-maker's ruling (#246) |
| Port pool | the single global pool **`22000–29999`** (800 blocks); the single source of the constants is `portal/src/previewpool.js`, the same stance as migration 0019 | the decision-maker's ruling (#246), migration 0019 |
| Port selection | **the smallest unoccupied aligned block in the pool** (the start aligned to a multiple of 10); the occupancy test = **global live rows** (`state <> 'released'`, regardless of FDE/scope/role), judged **block-wide** (if any number inside the block is taken, the whole block is skipped) | `previewpool.js:firstFreePreviewBlockStart`, `portalloc.js:choosePreviewBlockStart` |
| Overlap invariant | within live rows `port` is **globally unique**, guaranteed by the **DB**; the application layer does **not** run a "query before insert" duplicate check; it only computes a candidate block and translates `23505` into `preview_port_block_taken` (carrying a retry hint), and the caller retries | migration **0019**'s `port_allocations_live_global_port_key` |
| `port` CHECK | **branched by state**: a live row must satisfy `BETWEEN 22000 AND 29999`; a `state='released'` row keeps its historical number (`BETWEEN 4000 AND 29999`) | migration **0019** |
| Role | `role='spare'` (reusing the existing enum, nothing newly minted) | schema.sql §4 |
| Visibility | `exposure='private'` (outward sharing goes through the §2.8 preview ticket) | §6.5 |
| State | `state='allocated'`; only when forward-auth first lets a request through is it idempotently promoted to `active` | §8.6 |
| Admin changes the block | **= relocation** (#246 delivery ②): `POST /api/admin/fdes/:fdeName/ports/block` releases the old block + revokes the grants + inserts the new block + enqueues the two derived chains **inside a single transaction**; **not an append** (`ensureFdePreviewPorts` is insert-only, so merely reusing it would leave 20 live rows); if the target block is held by a foreign live row ⇒ `409 preview_port_block_taken`, and **the block is not swapped out quietly** | `portalloc.js:moveFdePreviewBlock`, portal.md §4.7a |
| Read surface for listing ports | `GET /api/me/ports` (the user themself) and `GET /api/admin/fdes/:fdeName/ports` (admin, **reading someone else's must write an audit record**); only live rows are listed, `port ASC`, and the DTO must contain `id` — otherwise the ticket-minting endpoint `POST /api/ports/:id/preview-ticket` cannot be used by a person | portal.md §4.7a |
| Retry on a taken block | when no block start is explicitly given ⇒ on `preview_port_block_taken` **start a new transaction and recompute**, **3 attempts in total** (`PREVIEW_BLOCK_MAX_ATTEMPTS`); when one is given explicitly ⇒ no recomputation. ⚠ The retry **covers only the small stretch of port allocation** (in onboarding it sits after the network/container and before the LLM linkage ⇒ an already-created network/container is not rolled back) | `portalloc.js:provisionFdePreviewPorts`, the onboarding step sequence in `provisioner.js` |
| Fixed container roles | `3001` is **dropped** (code-server retired, the container's only interactive entry point is the FDE chat interface, issue #71, the decision-maker 2026-09-24; the original `3000` runner internal API is likewise dropped: the container's platform channel listens on nothing and is entirely outbound, §10.3, issue #3 comment) | kept over from the old §8.2 |

- **The container side does no port management** (decision-maker ruling 2): the platform only guarantees that the stretch of preview domains **assigned to this FDE** **has a route**; which
  port the FDE container actually listens on, the platform **does not check, does not restrict, does not reconcile**. The idea of "strictly managing ports inside the container" is void, replaced by
  **inform + best effort** (for where that lands, see the closing paragraph of §8.1).
- **The application-side requirement chain is governed by `~/AGENTS.md`; this document does not recopy it** (#257 + #258 landing points final, 2026-10-12): "getting an application
  to run under a preview domain" also requires meeting a set of conditions **unrelated to port allocation, all on the application side** (host allowlist / carrying credentials when hopping ports / backend CORS /
  one release per host / the application's own login state must not use cookies (#262: the edge strips the `Cookie` header for every method), etc.); their **single source of truth**
  is that section of the `~/AGENTS.md` handed down by the materializer (for the stance, see [`user-space.md`](user-space.md) §4.1.2),
  and `runner/worker.js`'s `SYSTEM_PROMPT` carries only a mandatory pointer to "read that first". This section and §8.4 only register **where the stance comes from**
  and do not recopy the rules (a recopy would be a second source of truth that goes stale).
- **Derivation must be automatic** (decision-maker ruling 4): writing to the DB and enqueuing the route outbox / materialize revision happen in the **same transaction**,
  relying on a manual `enqueueFullRebuild` / `runMaterializerOnce` is forbidden.
- **Idempotence and backfilling existing rows** (decision-maker ruling 7): the idempotence criterion of `ensureFdePreviewPorts` remains **the partial unique index +
  `ON CONFLICT (fde_id, port) WHERE state <> 'released' DO NOTHING`** (not "query first, then insert"; there is no TOCTOU)
  ⇒ a second call inserts zero rows and enqueues nothing; it backfills exactly as many rows as are missing, and **the block start is derived backwards from this FDE's existing live rows** (a rerun does not open another segment);
  an existing FDE reruns `node portal/src/cli.js provision-fde --fde-name <name>` to backfill the whole segment (the output line carries `block=<start>-<end>`).
- **A block encroached on by another FDE is not force-patched**: if the block this FDE already has contains **foreign** live rows (historical manual inserts / an admin changing a block can both cause that),
  the whole segment moves to the next free block, instead of inserting half-way into the incomplete segment and being rejected by the global index (pinned by `portal/test/portalloc.test.js`).
- **Existing rows were reshuffled once and for all by migration 0019** (replacing #240's "legacy rows are not migrated"): live rows are ordered by `fde_name` and reshuffled into the port pool,
  and `hostname`/`url` are rewritten in the same transaction (the base domain is derived backwards from the old hostname, no umbrella domain is hard-coded); overflow live rows that do not fit into one block (on the real machine only
  `tetris`'s **4100**) are set to `released`; `released` historical rows (on the real machine `portsprobe`'s 4000–4009) **keep their old numbers and are not rewritten**.
  The accepted cost: every existing preview URL of <fde_name> / tetris is rewritten, **the applications inside the container must change the port they listen on**, and old links break.
- **An admin changing a block is a relocation transaction, not issuing another block** (#246 delivery ②, the easiest sentence in this section to get wrong): `ensureFdePreviewPorts`
  has zero `UPDATE port_allocations` in the entire file (**insert-only**), so if "changing the block" just reuses it to append a segment, the old 10 rows are still live,
  keep occupying numbers, and the old domains stay reachable (on the real machine it would end up with 20 live rows). So `moveFdePreviewBlock`, inside **one transaction**, first follows
  the offboarding precedent to release the old rows (`state='released'` + `released_at=COALESCE(…, now())`) and revokes their
  `preview_grants` (`state='revoked'` + `revoked_at=COALESCE(…, now())`, **touching only `state='active'`**:
  `used` is historical fact and is left as it is; stuffing it into `revoked` would hit the baseline's two-way CHECK `(state='used') = (used_at IS NOT NULL)`
  i.e. that real-machine 500 of #252; revocation is **sent unconditionally**, and revoking 0 rows also counts as success. The full stance is in portal.md §2.8 "the stance for revoking grants"), then the new block is inserted;
  The fixed order and "any step failing ⇒ the whole transaction rolls back leaving zero residue" are pinned step by step by `portal/test/preview-ports.test.js` (contract: see portal.md §4.7a).
  `released` rows hold no slot ⇒ **numbers are reclaimable** (moving out and then back into the same block must succeed).
- **Recomputing after a number race is not rolling back the whole account creation** (#246 delivery ②, a boundary added on top of delivery ①): the retry covers only the small stretch of "port allocation" — the account-creation order is
  calling port allocation "after the network and container have landed, before the LLM linkage" (`provisioner.js` verified) ⇒ on a conflict **the already-created network/container is not rolled back**,
  the LLM binding has not run yet. `withFdeLock`'s lock key is `fde:${fdeName}`, which **cannot serialize different FDEs racing for the same free block**,
  so "the index + recompute in a new transaction" is the right answer (do not count on locking); recomputation is capped at 3 attempts, and once they are used up the fallback action is pointed at the admin change-block endpoint.
- A periodic reaper reclaims entries whose `released_at` has expired; the Traefik configuration is published idempotently by the reconciler from the route outbox (§8.1, H-B)

### 8.3 `ports.json` structure

> **The canonical schema is governed by [`user-space.md`](user-space.md) §4.3.1 (it includes the `schema`/`generation` wrapper and the `state` field); what follows is only an illustration of the field semantics. Field names use snake_case, and `run_id` is always a run UUID (after P5, hostname/url no longer contain a project-name segment/run-tok, uniformly `<fde>-p-<portLabel>`, §8.5).

```json
{
  "schema": 1,
  "generation": 42,
  "project": "proj1",
  "fde": "alice",
  "allocations": [
    { "scope": "project", "port": 4000, "role": "frontend", "run_id": null, "state": "allocated",
      "url": "https://alice-p-4000.fde.erix.vip", "exposure": "private" },
    { "scope": "run", "port": 4001, "role": "backend", "run_id": "6f1c2a34-9b8e-4f2d-a1c5-7d8e0f1a2b3c", "state": "allocated",
      "url": "https://alice-p-4001.fde.erix.vip", "exposure": "private" }
  ]
}
```

### 8.4 Two hard conventions inside the container

1. Ports always come from `~/.erix/ports.json`; **do not pick your own** (#240 pre-created them, #246 changed this into a port-pool block: the platform hands out **a whole segment belonging to this station** from the global port pool 22000–29999 (10 by default), and there is **no** "apply for a new port" path, §8.2. The **single source of truth for ports is this very manifest** — do not assume from memory that it is some few fixed numbers)
2. The dev server must bind **`0.0.0.0`** (inside the container) — contrary to the usual security advice, because the container network is private and only ingress can get in; binding `127.0.0.1` leaves ingress unable to reach it

### 8.5 hostname grammar (hard-coded; no project-name segment after P5 de-projectization; #57 stage-2 umbrella-domain revision)

> **`BASE_DOMAIN` semantics = umbrella domain (#57 final)**: `BASE_DOMAIN` is no longer "the registrable domain" but the **umbrella domain** `fde.<registrable domain>` (currently `fde.erix.vip`).
> Derived results: portal = `station.<BASE_DOMAIN>` = `station.fde.erix.vip`, LLM = `llm.<BASE_DOMAIN>` = `llm.fde.erix.vip` (both generators live in `config.js` and are untouched);
> preview domain = `<fde>-p-<portLabel>.<BASE_DOMAIN>` = `alice-p-8001.fde.erix.vip` (after #246 the port segment comes from the port pool ⇒ the actual shape is `alice-p-22000.fde.erix.vip`) — **the hard-coded `.fde.` segment in the grammar has been deleted** (the umbrella domain already contains `fde.`; otherwise it would stack into `.fde.fde.erix.vip`).
> code default fallback = `BASE_DOMAIN=localhost` (`config.js`, the shape when you start the server locally without touching env vars; to put an umbrella domain on local too, configure `BASE_DOMAIN=fde.localhost` explicitly); dev goes over `http://…:8090`, production over `https/443`, **the same code path** (the URL's scheme/port is derived from the public entry `config.portalPublicBaseUrl`, see `projects.previewUrl`).

> **Single entry point**: `hostname` / `url` are **generated by portal** (§8.1 "the DB is the source of truth"; the single implementation entry is `portal/src/projects.js` `buildHostname`, for URLs also see `previewUrl` in the same module), the frontend only displays/redirects and the agent only reads — **no other party may concatenate or rewrite them** (portal.md §8-4 / this section §8.4).
> **Length constraint (the precondition for DNS-label safety, written as-is in #202; the budget width widens with the #246 port pool)**: single-label cap **63** characters, whole domain ≤ **253** (RFC 1035). The fixed part of the first label `<fde>-p-<portLabel>` = `-p-` (3) + the port-segment width (**take the digit count of the largest port in the pool**: in the #240 era it was always 4 digits ⇒ 7; the #246 pool has 5 digits ⇒ **8**) ⇒ **the budget the FDE name gets inside the preview domain = 63 − 8 = 55** (the old figure was 56 ⇒ **a 56-character name now gets a 400 at account creation**). Both numbers are **derived** from the pool bounds in `portal/src/previewpool.js` (`MAX_FDE_NAME_LEN_FOR_HOSTNAME`); neither the port nor the budget is hard-coded: hard-coding `4000` would let a 56-character name pass application validation and then get blown up at INSERT by 0017's CHECK with 23514 (the real failure path of the old implementation). `buildHostname`'s `padStart(4,'0')` is **not truncated**, a 5-digit port enters the domain verbatim (the old documented shape "project-name segment / at most 134" was voided along with P5 de-projectization, existing hostnames were rewritten by migration 0008, and when #246 rearranges existing rows migration 0019 rewrites the first-label port segment).
> **Enforcement points (four layers, all on the same rule: per-label ≤63 + total length ≤253)**: ① 400 at account creation (`admin.js createUser` → `projects.validateFdeNameForHostname`, validating the **final hostname** as a whole; the probe port takes the **widest** number in the pool ⇒ the worst case gets probed; the error message carries the actual length and "shorten to within 55"); ② **before pre-allocation** (#240: `portalloc.js ensureFdePreviewPorts` re-checks with the same function before writing the hostname, `code='preview_hostname_invalid'` — otherwise a single mistyped row in a segment would let 0017's DB CHECK explode into a bare 23514 in the middle of the account-creation transaction); ③ route generation is fail-closed (`routes.js isValidHostname`); ④ the DB backstop CHECK (migration **0017**, whole-domain regex, NOT VALID). FDE_NAME_RE (≤63) itself does not change: directory names / container names / git-credential paths are not bound by DNS-label limits, so 56..63 characters stay legal on those paths.

**grammar** (lowercase, DNS-label safe):

```
hostname := <fde> "-p-" <portLabel> "." <BASE_DOMAIN>   -- #57: <BASE_DOMAIN> is the umbrella domain fde.<registrable domain>; the grammar no longer inserts a .fde. segment
<fde>       := [a-z0-9]([a-z0-9-]{0,53}[a-z0-9])?   -- users.fde_name; the character set matches the schema.sql CHECK, the preview-domain length budget is ≤55 (#246, see above)
<portLabel> := [0-9]{4,}                        -- decimal; zero-pad when shorter than 4 digits, **do not truncate when longer than 4 digits** (port-pool ports are 5 digits)

-- full-domain example: alice-p-22000.fde.erix.vip (= <fde>-p-<portLabel> + umbrella domain fde.erix.vip)
```

| segment | character set | length | generation rule |
|---|---|---|---|
| `<fde>` | `[a-z0-9-]`, lowercase, does not start or end with `-` | 1..55 (preview-domain budget; the character set itself allows up to 63, only the account-creation domain rule is tightened) | `users.fde_name` (= the `<name>` part of the container name `fde-<name>`, and the first segment of the preview domain) |
| `-p-` | literal | 3 | fixed marker (P5 de-projectization: the project-name segment of the old `p-<project-name>` has been deleted) |
| `<portLabel>` | `[0-9]` | ≥4 | port in decimal: **zero-pad when shorter than 4 digits, do not truncate when longer than 4 digits** (#246 port-pool ports are 5 digits, e.g. `22000`; the old rule "always 4 digits, 4000..4999" is voided) |

- **Immutability (hard-coded)**: `hostname` / `url` are a **one-off allocation identifier, never rewritten at runtime**. That is what keeps bookmarks / shared links / iframes / preview cards from drifting (principle three "URL stability"; §8.2 for the project-level fixed-port use). **The only exception**: when migration **0019** rearranges the existing live rows into the port pool in one shot, it rewrites the first-label port segment in the same transaction (the decision-maker has accepted the price "every existing preview URL is rewritten and the old links break", §8.2); apart from that, only `released` retires a host.
- **Collision handling**: `fde_name` is globally unique + **the port is globally unique among live rows** (since #246 this is no longer merely "unique within the same FDE") ⇒ hostnames have no collision by construction; the backstop is two unique indexes: `port_allocations_live_hostname_key` (already present in schema.sql) + **`port_allocations_live_global_port_key` (migration 0019)**.
- **Combined segment lengths are not handled at the schema layer**: the `users.fde_name` CHECK in schema.sql only governs the character set / a single label ≤63, not combination budgets like "63 − 7" — the combined rule is enforced by the application/DB enforcement points above (#202).

### 8.6 Trigger conditions for `allocated → active` and the idempotent update (hard-coded)

> **Ruling**: `allocated → active` is triggered by **the first forward-auth pass** (the first successful authorization on the preview path). Why this instead of "the runner reports a listener": a forward-auth pass is a definite signal that "the port has been authorized at the edge and was actually accessed", and it **adds no new internal endpoint at all**; "the runner reports a listener" would require agentd to reliably probe the listening state of a detached dev server (an extra probing mechanism + a new endpoint). model.md §2.2 has been synced to the same final wording.

- **The test**: the Traefik callback to `/api/forward-auth` (portal.md §2.7) returns `200 + X-Auth-User` (a pass) — that triggers it.
- **When the DB is written**: portal performs the idempotent upgrade **inside that same forward-auth handling**, after the pass test succeeds:
  ```sql
  UPDATE port_allocations
  SET state = 'active'
  WHERE id = $1 AND state = 'allocated';
  ```
  `WHERE state='allocated'` guarantees **idempotence**: only the first pass upgrades, later passes affect 0 rows and never write again; an already `released` row is never upgraded by mistake.
- **No route re-publish**: `allocated` and `active` have identical forwarding semantics (forward-auth step 2 passes both, portal.md §2.7), so the upgrade **writes nothing to the route outbox and re-sends no Traefik route** — `active` is only a UI "online" display state plus a reporting measure.
- **Recovery after a rebuild**: the `active` state lives in the DB (principle three); after the FDE container / Traefik routes / `ports.json` are rebuilt, **`state='active'` in the DB does not fall back** (the DB is the source of truth, a rebuild merely re-materializes the derived view). When the reconciler rebuilds all routes from the DB it generates them from the current `state` and does not depend on historical "was it ever passed" events. The only path backwards is `released` (project deletion / run end / reaper); there is no `active → allocated` reverse transition.
- **Semantic boundary (best effort, not a hard online probe)**: a forward-auth pass only proves "authorization passed and the request reached the edge"; it does **not** prove that the upstream dev server returned 200 (authorization and upstream health are two different things). Therefore the meaning of `active` = "has been authorized and accessed", and the UI "online" indicator should follow that measure; a hard online probe of the dev server (the reconciler periodically probing the upstream for a 200) is left as an optional P2 preview-card enhancement, not done in P1.
- **P1 impact**: P1 has no preview routes (deploy-contract.md §7 P1 scope), so during P1 an allocation stays `allocated` and `active` only appears once P2 previews are enabled; this does not affect P1 port allocation / materialization / reclamation.

---

## 9. Data model

### 9.1 Table list (draft)

> **The table structures take [`schema.sql`](../data/schema.sql) + [`model.md`](../data/model.md) as the single source of truth** (executable DDL, measured to run against an empty database with `psql -f`). This section no longer maintains an inline draft table list — the historical drafts left out new tables and `client_event_id`, and the checkpoint `seq` rule was outdated, so we reference them directly to remove the ambiguity.
>
> Tables grouped at a glance (for the writers / state machines / the boundaries between the three kinds of data see model.md §0/§2/§3):
> - Accounts and authentication: `users` / `login_sessions` / `api_tokens`
> - Containers and projects: `containers` / `projects`
> - Sessions and conversations: `chat_sessions` / `runs` / `messages`
> - Port allocation and routing: `port_allocations` / `route_outbox` / `route_revisions`
> - Engine persistence: `transcript_rounds` / `transcript_recovery_rows` / `run_events` (includes `client_event_id`)
>   (~~that single-row-per-run snapshot table~~ was removed by migration `0041` along with issue #640: since erix-agent 0.33.0 there is no run snapshot)
> - Tools and approvals: `tool_calls` / `tool_outputs` / `judge_decisions` / `approvals` / `artifacts`
> - Usage and audit: `usage_ledger` / `audit_log`
> - Task queue: `run_queue` (includes the lease fields)
> - Networking and IPAM: `fde_networks`
> - LLM gateway bindings: `fde_llm_bindings`

### 9.2 The three kinds of data must not be mixed (important)

| Layer | Content | Who reads it | Foldable |
|---|---|---|---|
| ① `messages` | The conversation humans read (includes the `synthetic` marker) | UI / humans | No |
| ② `transcript_rounds` | canonical messages (the model context + the resume source) | `runToolLoop` | Yes (fold only affects the view, the archive stays complete) |
| ③ `run_events` | The streaming event log (carries seq) | Frontend / replay | No |

> **①≠②**. judge injects **synthetic messages carrying the user role** into the transcript (for instance "[audit interception] the direction may be drifting…"), and the wrapup protocol, direction hints and nudges all go in there too. Rendering them directly = the user thinks they said it themselves. → `messages.synthetic` must be filtered or marked.

### 9.3 The store adapter (plugging into erix-agent)

Implement erix-agent 0.14.0's `TranscriptStore`: `appendRound / load` are required; the paired `saveRunState / loadRunState` and `markRunState` are optional capabilities. The Station adapter is validated through `erix-agent/contract-tests`; see runner-integration §9 for details. (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)

Four cautions:

1. ~~**The run snapshot capabilities must come in pairs** (`saveRunSnapshot` + `loadLatestRunSnapshot`)……~~ **Obsoleted (issue #640)**: erix-agent 0.33.0 retired run snapshot entirely; this site has deleted those two methods, the agentd forwarding, the four internal endpoints and the table backing them (migration `0041`). Recovery relies only on the ledger (round records + `transcript_recovery_rows`). `checkpoint_failed` stays in the retryable value domain as **a legacy archive error code** (for the reason see `runner/lib/termination.js`), but new runs no longer produce it.
2. **The store adapter must wrap retry** (this rule is unchanged; only the target is now **ledger writes**: `appendRound` / `saveRunState` / recovery rows). The adapter = an HTTP adapter that calls portal internal endpoints (no direct DB connection, D1'/D2'); the retry parameters are in [runner-integration.md](runner-integration.md) §9.2. (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)
3. **Use a UUID for runId**; do not derive it from cwd (it collides when there are several users).
4. `run_events` / usage / session state do **not belong** to the `TranscriptStore` contract → portal fills them in on the internal endpoint side (persisting events and assigning seq, advancing `last_seq`, `usage_ledger` bookkeeping; agentd is only responsible for reporting, runner-integration §4.2/§7).

> **The original "⚠️ Strongly recommended: local file first + async replication to the DB" has been obsoleted by the decision-maker's ruling (2026-09, issue #3 comment, D2')**: storage is **pure DB (Postgres), with no file copy**; the runner's TranscriptStore implementation = an HTTP adapter that calls portal internal endpoints. The central-DB jitter risk is instead compensated by the adapter's retry wrapper (runner-integration §9.2), and its cost (jitter beyond the retry window makes a running task fail with `checkpoint_failed`) is recorded in runner-integration §9.4.

---

## 10. The event stream and the realtime layer

### 10.1 The event envelope

| erix callback | Envelope |
|---|---|
| `onEvent` (`round_start`/`attempt`/`tool_use`/`tool_result`/`usage`/`round_end`/…) | `{seq, ts, session_id, run_id, type: same as LoopEvent}` (among these the `usage`-type events are **for realtime display only** and do not take part in bookkeeping, see below) |
| `onDelta` / `onReasoningDelta` | `{type:"assistant_delta"｜"reasoning_delta", text}` |
| `onToolCall` (argument deltas) | `{type:"tool_call_delta", ...}` |
| `onJudge` | `{type:"judge", kind, action, decision}` |
| The `runToolLoop` return value | Feeds the U2 terminal payload (`termination`/`usage`/`rounds`/`final_text`), and **does not produce events directly** — the `run_end` event is synthesized by portal inside the U2 terminal transaction (runner §7.6) |

`seq` (erix does not provide it) is assigned by the host when the rows are persisted.

> **The single authoritative source of usage**: bookkeeping defers to `onUsage` (reported along with the U2 terminal payload `usage` → `runs.usage` + `usage_ledger`, `source='erix'`, one row per run); the `usage`-type events that appear in `onEvent` are **only for realtime display and produce no second bookkeeping row** (runner-integration §4.2/§6.3).
> **The single producer of `run_end`**: portal synthesizes it from the U2 terminal state (the worker no longer sends `run_end` through U3, runner §7.6) — the "runToolLoop return value" row in the table above only states where the data comes from, it does not mean the worker emits events directly.

### 10.2 Transport

- **SSE rather than WebSocket**: events are one-way (input goes over POST), and SSE brings its own disconnect-reconnect plus `Last-Event-ID`
- **Events are persisted to the DB first, then portal reads from the DB and pushes the stream** — it does not pass the container's stream straight through. The benefits: **a portal restart does not kill the tasks that are running** (the run loop is in the container, the state is in the DB); synchronization across several clients; after a disconnect, missed events are replayed by seq
- A single node only needs an in-process EventEmitter; with several nodes, add DB LISTEN/NOTIFY or pub/sub

### 10.3 portal ↔ container (entirely outbound, option B; the decision-maker 2026-09, issue #3 comment)

> This section was rewritten according to the decision-maker's ruling (D1'/D2', superseding the original description "portal → container push + the container writes the DB"). For the complete protocol (endpoints, leases, event batching, approval relay) see [runner-integration.md](runner-integration.md) §4; for the internal endpoint contract see [../api/portal.md](../api/portal.md) §9.

- **container → portal**: the only channel = portal's **internal HTTP API** (`/api/internal/*`, H-B final D-5, issue #5: **through Traefik** — `Host(station.<base>) && PathPrefix(/api/internal)` + `ipAllowList` (derived exactly from `fde_networks`, one entry per `subnet`, topology.md §5.1) restricting the source, then looping back to portal's `127.0.0.1:8080`; the container side reaches it through `--add-host station.<base>:<gateway IP>`, see topology.md §4-L3. The original "reachable only from the `control` network, not through Traefik" was obsoleted together with the cancellation of `control`). All platform state writes (events / transcript / checkpoint / usage / approvals / state convergence) go through that API and are **persisted by portal to the DB** — **the container does not connect to the DB directly, and portal is the only business writer in Postgres**. The container's only platform credential is the **per-container token** (generated when the container is created, stored in the DB, injected into the container env), presented on every request with `Authorization: Bearer`, and it may only operate on this FDE's resources.
- **portal → container**: **no active push, and the container listens on no port**. Instead agentd keeps an outbound **long-lived SSE connection (downstream)**: dispatch wake hints / approval decisions / stop commands / revocation; dispatching itself is **pull** (claim long-poll hold + NOTIFY/event wake on the portal side; push is deferred as a P2 optimization ⚠️ pending the decision-maker's confirmation).
- **Lease and heartbeat** (parameters ⚠️ pending the decision-maker's confirmation): claim issues a lease (lease 90s), the heartbeat renews every 15s and doubles as the fallback poll for stop commands; 3 consecutive lost heartbeats (45s) declare the container dead, and lease expiry allows re-claim.
- **Cancellation**: `AbortController` cannot cross processes → portal writes a `cancel_requested_at` marker in the DB, delivers it over the SSE `stop_request` with the heartbeat response as fallback, and agentd aborts the matching worker; terminal-state convergence is still reported by the runner side and persisted by portal.
- **Why do it this way**: the container is the trust boundary (principle one) — DB credentials never enter the container (the leak surface is minimized, and revoking the token at offboarding cuts it off); the container has zero listening and zero inbound (the attack surface is minimized, and no authorization implementation is needed on the container side); portal does not need to know whether a container is online (the heartbeat is the proof of being online).

---

## 11. LLM access and egress control

> **Direction and implementation update (issue #117, 2026-10-03)**: the LiteLLM per-FDE virtual key scheme has been restored and phase 2 is complete: LiteLLM is the source of truth for credentials and for the model catalogue; the portal admin API proxies credentials/models, and the Station binding stores the LiteLLM `model_info.id`, the data-plane `model_name` and the virtual key; Traefik injects the key per FDE according to the source subnet, and all routers share the `llm-gateway` data-plane service. `model_info.id` and the `model_name` in the request body are different values and must not be swapped. For implementation details see [`../data/model.md`](../data/model.md) §1.20; the direct-to-upstream descriptions marked 2026-09-20 in this section are all the historical scheme.

### 11.1 First, break the problem down

| # | Question | Essence |
|---|---|---|
| i | Who holds the upstream credentials | A company-wide token hub vs portal holding them itself |
| ii | Can an FDE change endpoint/model/key | **Enforced on the control plane; in essence it is a network egress problem** |
| iii | Can data be sent out to an external LLM | **A network egress problem** |

### 11.2 The core insight (what drives the approach)

> **The FDE has a shell inside their own container; you cannot stop them from editing the config with file permissions.**
> Read-only mounts, non-root, platform injection — **can only prevent "accidental edits"**. They can kill the runner and start their own process, or `curl` an external API directly.

**The only effective guarantee is: the network cannot reach it.** Make the LLM gateway the only reachable LLM egress; other LLM domains get no DNS resolution / the IP is unreachable → changing the endpoint or swapping the key is equally ineffective.

> **Responsibility boundary (the decision-maker 2026-09, issue #3)**: "the network cannot reach it" is implemented by the **network-layer egress policy** and is the **security team's responsibility**; the platform bears no implementation responsibility. The technical fact: Docker containers egress through the host NAT by default with no restrictions; the egress policy can only be enforced at the network layer (host iptables/nftables keyed on the docker network / container IP / veth interface, or a forced egress proxy with a domain allowlist, or network-device policy on the segment the containers sit on), and the platform's business code cannot implement it. The non-transferable part on the platform side is the **credential red line**: **zero LLM credentials** in the container (after H-B even the virtual key is not placed there — only a placeholder key + endpoint; the real virtual key is injected by Traefik per source subnet, §11.3), and the downstream real key is never delivered down.

### 11.3 Mode comparison

| Mode | Shape | key enters the container | Can the endpoint be changed to bypass | Needs a self-written proxy |
|---|---|---|---|---|
| A Direct | container → gateway (per-FDE virtual key) | Yes | **Yes** (unless egress control is enforced) | No |
| B Via portal | container → portal → upstream | No | Cannot | **Yes** (SSE passthrough) |
| **C Network-enforced (selected)** | container → Traefik (injects the credential per source subnet) → gateway, **and the gateway is the only reachable LLM egress** (precondition: the security team's network-layer egress policy is already implemented, issue #3) | **No** (H-B final D-4, issue #5: zero LLM credentials in the container, Traefik injects per `ClientIP`) | **Cannot** | No |

**Choose C**: build it on an off-the-shelf gateway (don't write your own streaming proxy); LiteLLM is currently adopted; the 2026-09-20 "direct-to-upstream per-FDE key" is a historical scheme already superseded by issue #117. The portal only does:

1. When provisioning an account, call the gateway admin API to **create a virtual key** (quota, model allowlist, alias `alice@client-x`) — the key is then written by the portal (via the reconciler) into the **host Traefik dynamic config** (file permission 600, only the portal can write, Traefik read-only), **never delivered to the container**
2. When disabling an account, **revoke** (delete the key + delete the corresponding LLM injection route)
3. Periodically pull usage → land it in `usage_ledger`, doing the **business-level accounting** (per FDE / per customer project; the gateway doesn't know this mapping layer)

→ Pending Q1 to confirm whether the company already has a gateway; if not, start a gateway container first (for the candidate analysis see [`llm-gateway/llm-gateway-selection.md`](llm-gateway/llm-gateway-selection.md): LiteLLM is the default and the only recommendation; one-api / one-hub are dropped because they have stopped being updated, and new-api is out because source-level verification fell short — missing 429 semantics, the auth contract rewritten during the rc period, and the credential channel cannot be tightened; for details see [`llm-gateway/new-api-api-analysis.md`](llm-gateway/new-api-api-analysis.md)), still go with C.

> **H-B chain (the decision-maker 2026-09 final, issue #5 D-4; for measured evidence see topology.md §10 evidence 8)**: agent/worker only recognize `llm.<base>` — **zero LLM credentials** in the container, only a placeholder key + `endpoint=https://llm.<base>/v1`; requests go through Traefik (host:443), the router `Host(llm.<base>) && ClientIP(<the exact subnet of that FDE>, default `10.200.<n>.0/29`; large FDE `10.201.<n>.0/28`)` judges identity by **network source**; the headers middleware **overwrites** `Authorization: Bearer <the real upstream api_key of that FDE binding>` (any `Authorization` the container brings is overwritten; **2026-09-20 revision, issue #38**: no longer inject `X-FDE-Identity`; no more platform virtual key — routes are generated from `fde_llm_bindings` (must contain api_key), no binding, no route, the LLM section is a separate file `llm-routes.yml` mode 600); service = per-provider `llm-provider-<id>` → `llm_providers.base_url` (e.g. the mock data-plane loopback `127.0.0.1:4000`, **direct to upstream**); the provider admin config plane goes through the portal admin API. **No fallback route without a ClientIP condition** (no matching source 404 = default deny). Supporting pieces: `aliasHeadersStrategy: delete`; provider service `flushInterval` reduced; LLM route config 600 (§6.4, topology.md §6). (the original "the gateway admin plane is not published, only on the backend network" was removed when the LiteLLM hub was cancelled — issue #38, 2026-09-20.)

> **Clarification (attribution relocated)**: the LLM gateway is an **independent component** — the company already has a gateway, or a gateway container the platform stands up separately (e.g. LiteLLM); it is **not an internal implementation module of the portal**; on the portal side there is only the "tenant binding" logic (items 1/2/3 above). Q1 (whether the company already has a gateway) remains open; this document does not make the selection call for you.

> Mode C's "only reachable" is **a precondition that depends on an external network policy being implemented** (the security team's responsibility, issue #3), not a deliverable of the platform itself; when that precondition does not hold, Mode C degrades to "Mode A + audit alerts" (see the §11.4 degradation path).

### 11.4 Supporting details

- **Zero LLM credentials in the container** (H-B final D-4, issue #5): the container config holds only a placeholder key + `endpoint=https://llm.<base>/v1` (`llm.<base>` resolves via the §5.3 hosts injection to this FDE's gateway IP); the Station DB stores only the LiteLLM virtual key (`fde_llm_bindings.api_key`), not the upstream `api_key`; the virtual key is injected by the portal into the host Traefik dynamic config `llm-routes.yml` (**600**, the portal can write, Traefik read-only; for storage discipline see [`../data/model.md`](../data/model.md) §1.20).
- **Use cheaper models for judge / fold**: `ModelConfigProvider.resolve(slot)` supports `default` / `audit` / `fold`; a long-running judge adds +10~30% to the call volume
- **Quota exhausted**: the gateway 429 → erix classifies it as `KitError(rate_limited, retryable)` → the host must show a friendly prompt, and avoid letting retries keep burning quota
- **Reconciliation**: both the gateway's usage and erix's `onUsage` numbers must be recorded (the difference comes from judge/fold's extra calls)
- **The egress allowlist is handed over to the security team's network-layer policy** (the allowlist contents are maintained by the security team): npm registry, pypi, GitHub/internal git, image registries; **LLM domains are not on the allowlist** — this is how "the only egress" is implemented (the decision-maker 2026-09, issue #3). The platform's interface to the security team: the container network name/naming convention (`fde-<name>`) + the subnet segments `10.200.0.0/16` and `10.201.0.0/16` (the default pool `/29` and the large-FDE `/28` pool; both are reserved exclusively for FDE networks, `control` has been removed, H-B final issue #5), audit events, and the architectural fact that "upstream LLMs go only through the gateway"
- If the security team's egress policy is not implemented → "preventing the use of external keys" degrades to **audit + alerts**, and management must give **written acknowledgement** (a different nature)

**The factual surface of the LiteLLM integration side** (moved in from the `AGENTS.md` hot layer on 261124; the hot layer keeps only the criteria)

- **Stack bring-up shape**: `station-litellm` is an **optional `litellm` profile**, requiring an explicit `docker compose --profile litellm up -d`;
  the data plane and the management plane share the **same port** (for the port and variables see `docs/env.md` §8.2 / deploy-contract §2).
- **Why the virtual key's plaintext is stored in the DB**: the Traefik headers middleware injection needs plaintext ⇒ the plaintext is stored only in
  `fde_llm_bindings.api_key` (for storage discipline see `docs/data/model.md`); **minting a new key with the same alias collides with LiteLLM
  's unique constraint**, so config changes can only go through `/key/update` to update the allowlist in place.
- **The old `api_key` (the real upstream key) was cleared in migration `0010` and set to `revoked`** ⇒ the real upstream key now exists only in
  the LiteLLM credential (encrypted at rest in the LiteLLM DB).
- **A credential has no enable/disable semantics**: a model's enable/disable can only be mapped to `/model/block|unblock`.
- **`litellm_params.model` (the admin console's "Upstream model id") is not auto-prefixed**: write it as
  `<provider prefix>/<upstream model>` (e.g. `openai/deepseek-flash`) — explicit beats implicit.
- **Do not expose LiteLLM's built-in UI externally** (it is not on the acceptance surface, and its front end has known defects).
- **End-to-end mock responses are provided by LiteLLM's native `mock_response`**; `station-mock-llm` and
  `portal/mock-gateway/` have been deleted. The LLM integration e2e (`wp3a`/`wp3b`/`wp4`/`wp5`/`wp6`) goes through the admin console API
  to create the credential / mock model and FDE binding, covering the virtual key allowlist and the injection chain; it no longer depends on the old architecture.

### 11.5 Usage and billing (pricing, unknown pricing, spend and 429) (issue #164)
> ⚠️ **#1181 supersedes the `max_output_tokens` bullet in this section.** `max_output_tokens` is no longer an admin-visible field (single `max_tokens` in the console) and is no longer written to `model_info`; the `≤ floor(context_window/4)` write cap still applies to `max_tokens`, while the runner 1/4 clamp is retired (see portal.md §4.9 / §9.5).


> Background: the per-FDE virtual key minted by the admin console used to have `spend` permanently at `0.0` — LiteLLM's cost table **matches by model name**, and our model catalog uses custom names (`deepseek-v4-pro`, `glm-5.3-flash-awq`, etc.), which the built-in price table does not contain → the amount cannot be computed.

**Where pricing comes from (LiteLLM v1.103.2 behavior, measured)**

- The unit price is in **USD / token** (not per 1M). The admin console UI presents it as "USD / 1M tokens" and converts it to per token before submitting (÷1e6).
- Custom models must declare unit prices **explicitly**, written in **`litellm_params.input_cost_per_token` / `litellm_params.output_cost_per_token`**.
- ⚠️ **Do not write it in `model_info`**: v1.103.2 strips the pricing fields from `model_info` via `without_server_derived_pricing()` on `/model/new` and `/model/{id}/update` (`model_info` is server-derived/display data); what actually takes effect is `litellm_params`, and `Deployment.__init__` then mirrors it into `model_info`. `model_info.pricing_overrides` in `GET /model/info` lists the pricing fields this deployment explicitly overrides, which can be used to tell "explicit pricing" apart from "automatic price-table hits".
- Clearing pricing: pass an explicit `null` in the `litellm_params` of `PATCH /model/{id}/update` (`NULL_CLEARABLE_LITELLM_PARAMS` removes that field from both `litellm_params` and `model_info`); an omitted field keeps its original value. The admin console's "clear pricing" checkbox sends **all four rates as `null` at once**, so a model never ends up half priced by accident.
- **Cache rates are two further fields and they must be configured (#1174)**: `litellm_params.cache_read_input_token_cost` (cache read) and `litellm_params.cache_creation_input_token_cost` (cache write / cache miss fill). They land exactly like input/output — **`litellm_params` only**, mirrored by the server into `model_info`, listed in `model_info.pricing_overrides`, and clearable with an explicit `null`. Both also accept `0`, which is a real configured value (models without a cache-write surcharge).
  - ⚠️ **A missing cache rate is not "free" and not "unknown"**: once **any** explicit rate exists (custom pricing), v1.103.2 stops consulting the built-in cost map for that deployment, and cache read/creation tokens are then billed at the **full input rate** — measured on the dev gateway with cache read/creation tokens, which is why silently under-priced usage was the bug this issue closes. Consequence for the read side: **a cache value visible in `model_info` can be a cost-map display leftover that is not what gets billed**, so the portal reports the provenance per field (`pricing_sources`: `override` / `cost_map` / `fallback_input` / `none`) instead of pretending every number is configured.
  - Rates for admins — **the authority is the upstream channel's own price list**, not a platform-wide rule: Claude commonly costs cache write = input × **1.25** with a 5-minute TTL and input × **2** with a 1-hour TTL; models that do not bill cache writes separately (OpenAI's official API, most open-source models) take **0** (zero is a configured value); aggregator/relay channels sometimes bill 1.25× even for OpenAI models, so copy the channel's number rather than assuming one. Cache read is that model's cache-read discount on the same list (usually a small fraction of the input rate).
- **`max_output_tokens` and `litellm_params.max_tokens` are bound to the same value (#309 slice 1)**: the portal writes the "per-response output budget ceiling" into `model_info.max_output_tokens` (a real field that `model_info` ships with) and writes the same value into `litellm_params.max_tokens` (the side that actually takes effect); clearing goes through the same pair (`model_info` explicit `null` + no key in `litellm_params`). Before writing, it must pass the hard ceiling **`≤ floor(context_window / 4)`** (**product constraint**, decision-maker final on #309: admins can compute it mentally + leave window room for input). ⚠ Do not phrase it as "engine-safety necessity": the engine throws `invalid_budget` only when **the budget is non-positive** (`ctx=262144` filled with `200000` still yields a positive budget and can run), and out-of-band configuration never goes through this write-side validation at all ⇒ the fatal surface is caught by runner's upstream gate (slice 2b). For the contract and the rationale see [`../api/portal.md`](../api/portal.md) §4.9).
  - **The read side is a four-level fallback for the effective value (#309 slice 1.5; shape tightened by #316)**: `model_info.max_output_tokens ?? litellm_params.max_tokens ?? floor(positive integer context_window / 4) ?? null` — when nothing is configured it assumes 1/4 of the window (it can only fail to compute when the window is unavailable; **digit strings / integral floats are normalized to positive integers first, true decimals count as unavailable**, using the very same `positiveIntOrNull()` as the runner), so **missing metadata no longer means compression is off**: the portal always computes an effective value and ships it downstream with the heartbeat, and the engine's compression switch defaults to on. And this fallback value **exactly equals the hand-filled ceiling** (also `floor(ctx/4)`) ⇒ the platform cannot by itself produce a value its own validation would reject. No distinction between "configured value vs assumed value" (decision-maker final), so the portal DTO / form / heartbeat downstream carry a single `max_output_tokens` column; for the name mapping across layers see portal.md §4.9. (This slice only changes the portal's write/read/heartbeat downstream; wiring the runner is slice 2, and entry normalization is #316.)

**The write-side hard floor for the context window: `CONTEXT_WINDOW_MIN = 65_536` (issue #318, 2026-10-20)**

When an admin configures a very small window (slipping and typing 262144 as 2048, or genuinely adding a small-window model) and leaves the output ceiling empty, the portal **saves successfully with zero warnings**,
while the engine budget `window − output ceiling − max(2000, 10%×window)` comes out non-positive ⇒ runner's upstream gate does not send the whole metadata pair to the engine
⇒ **compression silently turns off** (invisible in the UI, only one runner warn). With the hard floor added, the dead zone of `ctx ≤ 2666` simply cannot be entered through the portal,
so no extra warning logic is needed. The write-side contract (two-line validation, ordering, the two `reason` values, on-disk shape) is in portal.md §4.9; only **why 64k** stays here.

Measured basis (2026-10-20, queried live on the dev stack, not estimated):

| Quantity | Value |
|---|---|
| Fixed prefix (system prompt + tool definitions, measured `usage.cacheRead`) | **≈ 3,328 tokens** |
| A single "reply with only two words" turn round trip | **3,829–4,404 tokens** |
| Input tokens of a single run (35 terminal runs over the last 7 days) | **average 27,641 / min 3,555 / max 257,207** |
| Engine "non-positive budget" threshold | **ctx ≤ 2666** |

⇒ **Why 64k and not 32k**: 65,536 ≈ 16 of the "cheapest single-turn round trips", and also ≈ **2.3 times** the average per-run input amount;
while 32 KiB is only **1.2 times** the average amount (from roughly the 8th cheapest round trip on it starts compressing repeatedly, which turns compression from "occasional" into "the norm").
Models below 32k cannot run real tasks on this platform. These three numbers are also written in the `CONTEXT_WINDOW_MIN` comment in `portal/src/llm.js`
 — **please look at them before changing this number**, otherwise the next person will only see an unexplained 64k.

⚠ **Characterization: this is a product constraint, not an engine-safety necessity** (the same characterization as the 1/4 ceiling): the engine's only fatal criterion is "budget non-positive",
the budget of `ctx=32768 / maxOut=8192` is about 21,507 (the engine **can run it**), and refusing it is a product decision. What truly catches the fatal surface is still
runner's upstream gate (#309 slice 2b) — **out-of-band configuration never goes through the portal write side at all**, so that gate and the portal floor are two layers and neither may be removed;
The contract stays unchanged: **misconfigured metadata may at most turn compression off, and must never kill a run**.
Zero migration for existing data: the windows of the 6 live deployments on dev are `262144` / `512000`, all pass (no inventory and no backfill).

**Unknown pricing must be explicit (never silently 0)**

- The admin console's `GET /api/admin/llm/models` (and the models embedded in providers) carries the following for every model:
  - `pricing_configured: boolean` — `true` only when **both the input and the output item are present** (LiteLLM needs both to price completely; filling only half still counts as unconfigured).
  - `pricing_source: 'override' | 'cost_map' | 'none'` — explicit pricing / hit LiteLLM's built-in price table / none (the coarse #164 three-state, kept verbatim).
  - `input_cost_per_token`, `output_cost_per_token` — the effective values (per token).
  - `cache_read_input_token_cost`, `cache_creation_input_token_cost` (#1174) — the effective cache rates (per token). An effective value **is not a configured value**: under custom pricing an unset cache field resolves to the input rate.
  - `pricing_sources` (#1174) — a four-key provenance object, one entry per rate, each `override` | `cost_map` | `fallback_input` | `none`, where `fallback_input` means "LiteLLM will really charge the input rate here, and nobody configured it".
  - `cache_pricing_configured: boolean` (#1174) — `true` only when **both** cache rates are `override` or `cost_map`; `fallback_input` does **not** count.
  - `available: boolean` (#1174) — **usable = enabled and all four rates configured** (`!blocked && pricing_configured && cache_pricing_configured`). Four rates missing ⇒ the model is still savable as a draft (cache-only included) but **not bindable**: the portal's `validateSlotModel()` answers `400 validation_failed` with `details.field=<slot>` on both the admin onboarding path and the FDE self-service change, the slot dropdowns drop it, and the model list badges it. **Existing** bindings keep running (a live FDE must not be cut off by a bookkeeping gap) and only warn; the next save or re-bind is what gets rejected.
- The front end's LLM tab shows an explicit "no pricing set" badge for models with `pricing_configured=false` and an "incomplete pricing" badge for `cache_pricing_configured=false` (it never silently displays 0), and the add/edit forms take all four rates in USD/1M with the hint that a model needs all four to be usable. The edit form prefills a field **only when that field's own `pricing_sources` entry is `override`** — prefilling a cost-map or fallback value would freeze today's price table into an override value.
- Gateway side: an unpriced model records `spend` as `0` (LiteLLM emits a WARNING about the missing `input_cost_per_token/output_cost_per_token`); if `block_requests_for_models_without_pricing` is enabled, requests to unpriced models are **rejected outright** rather than recorded as 0.

**spend and `max_budget` / 429**

- `spend` is accumulated by LiteLLM onto the virtual key / user as "token count × that model's unit price"; only once pricing is configured does the `spend` of a key minted by the admin console start growing.
- Exceeding `max_budget` → LiteLLM returns **429** for data-plane requests; erix-agent's `classifyHttpError` (`src/providers/errors.js`) classifies 429 as `code='rate_limited'` with `retryable=true` (`RETRYABLE_CODES` contains `rate_limited`) → the host must give a friendly hint and avoid keep retrying and burning quota (consistent with §11.4 "quota exhausted").
- **Shipped (#719, reworked into a period quota on 2026-11-23)**: when the portal mints a key / re-saves a key it **already issues `max_budget` + `budget_duration` per the quota set in the admin console** (unit **USD / period**, the period being decided by `budget_duration`). The "quota (USD / period)" section of the admin console's user management can set or clear the quota (amount input + period dropdown), no more hand-setting it on the LiteLLM side:
  - The quota lands in the DB as `fde_llm_bindings.budget_usd` + `budget_period` (migration 0047, the two columns are both NULL / both non-NULL), and that is **the source of truth** (invariant 3: the key is livestock) — after a key is revoked/re-minted the quota is re-issued from these two columns onto the new key (every path where `generateFdeKey` and `updateKey` re-save a key: re-saving after an allowlist change, re-minting when the key is missing, onboard recovery), fixing "key rotation loses the quota".
  - **The period allowlist allows only `'1d'` and `'1mo'` (default `'1mo'`)**, and the portal **never derives or converts a period itself**; it passes the allowlist strings through to LiteLLM verbatim. The semantics (measured by the main agent on the running LiteLLM v1.103.2 container):
    - `1d`: every day at `reset_time_of_day` (this environment: `Asia/Shanghai` + `00:00` ⇒ local midnight).
    - `1mo`: **the 1st of every month** at `reset_time_of_day`; and `value != 1` throws outright (`duration_parser.py:355 _handle_month_reset`) — **only 1 month is supported**, `2mo` is unavailable.
    - `30d`: **special-cased into a month** (`value == 30` inside `_handle_day_reset` ⇒ month reset), **not "30 days later"**.
    - `7d`: **every Monday**, not "7 days later".
    - `1m`: **1 minute**, not 1 month.
    ⇒ So `30d`/`7d`/`1m` cannot be used as "how many days/months", and none of them is put on the allowlist.
  - The reset anchor relies on `litellm_settings.timezone:"Asia/Shanghai"` + `budget_reset_time:"00:00"` (see `deploy/litellm/config.yaml`): the default UTC midnight = 08:00 local, and only anchoring to local 00:00 matches the intuition of "a day".
  - **The reset task ticks about every 597s** (the granularity of LiteLLM's background budget reset loop); after the reset moment the quota is not necessarily zeroed instantly, with a lag of one tick at worst.
  - **`proxy_batch_write_at: 60`** ⇒ it only affects **the freshness of spend persistence/reporting and the daily aggregation** (a tick roughly every 60s), it is **not an overspend window and must not be promised as a ceiling**. Because **the over-quota check makes a budget reservation during authentication first**: for **priceable** requests, before forwarding, LiteLLM v1.103.2 calls `reserve_budget_for_request` (`proxy/spend_tracking/budget_reservation.py:205-296`), which estimates the input tokens with the tokenizer, estimates the upper bound from the model's pricing and reserves it onto the quota counter, then settles when the response comes back — so the quota is already occupied before the request reaches upstream, independent of this 60s batch write.
  - **Requests that cannot be cost-estimated** (`estimate_request_max_cost` returns `None`, e.g. the model is not in the cost table) fall back to "judgement at read time"; and such models usually also have no pricing configured ⇒ `spend` is recorded as 0 forever ⇒ the quota **never triggers** for them (the same causal chain as the next bullet, "ineffective for unpriced models"; the admin console's quota section already warns about it explicitly).
  - **Ineffective for unpriced models**: for a model with `pricing_configured=false` the `spend` is recorded as 0 forever (§11.5 above), so it never accumulates onto the quota ⇒ a period quota cannot actually block an FDE that "only uses unpriced models" (the admin console already warns about this explicitly in the quota section).
  - **Why `tpd_limit` is unusable**: that endpoint is **batch-only** (the `tpd_limit` of `/user/daily/activity` comes back only in batch queries and cannot be issued per key as a limit), so this ticket uses only `max_budget` (USD), not tpd_limit.
  - **`spend` is a running counter ⇒ `spend_scope`**: the `spend` in `/key/info` is zeroed per period only when a `budget_duration` exists; **with no quota it is a lifetime accumulation**. Hence `getFdeBudget` returns `spend_scope`: a non-empty `budget_duration` ⇒ `'period'` (used in this period), no quota ⇒ `'lifetime'` (lifetime accumulation) — this is the **sole basis** for the front end's used-amount label (an FDE without a quota must not label `spend` as "used this period").
   - **The admin console's user list "period / usage" columns go through the whole-table bulk endpoint (issue #800)**: `GET /api/admin/llm/key-usage` covers all keys with one `/key/list` call, matching by `key_id == token` (not `key_alias`); **the amount basis is the same source as the quota gate above (the very same per-key running counter)**, the portal does not compute the period itself nor re-derive the scope — `spend_scope` remains the sole arbiter of "this period vs lifetime" (`null` = no reading, rendered as "—" rather than 0).
  - **Setting a quota for the first time does not zero the history (measured reading, not a bug)**: `/key/update` only changes `max_budget` / `budget_duration` and **does not touch `spend`** ⇒
    the `spend` at the moment the quota is set is still the historical accumulation, so `remaining = max_budget − spend` may already be below the quota from the start
    (dev measured: when `<fde_name>` was set to `0.5`/month, `spend=0.0844` ⇒ remaining `0.4156`). This is **consistent with LiteLLM's own judgement basis**
    (it also compares the same counter against `max_budget`), so it is not a display bug; to make the quota "restart from this month", the only way is to explicitly zero `spend` while setting the quota
 — **not done in this ticket** (a product decision: zeroing wipes the accumulated spend, `total_spend` is stored separately).
  - **The daily aggregation table is UTC day buckets** (`common_daily_activity.py:563-600`): what `/user/daily/activity` returns is bucketed by **UTC day**; `timezone` (we pass 480) **is only used to decide whether end_date extends today into a UTC bucket**, historical dates are **pass-through** (UTC buckets are not recomputed into UTC+8 days). Hence "used this period" (the gateway's real-time counter, local period) and the last row of the usage table (UTC day buckets) **may naturally disagree**, and the two **do not cross-validate each other**.
- **Real-machine acceptance (2026-11-24, dev stack + LiteLLM v1.103.2, run personally by the main agent)**: ① quota exceeded → `429 {"type":"budget_exceeded"}`; ② period reset points: `1mo` ⇒ `2026-12-01 00:00 +08`, `1d` ⇒ the next day `00:00 +08` (measured after the config took effect); ③ the response shape of `/user/daily/activity/aggregated?timezone=480` matches the mapping; ④ passing `max_budget:null,budget_duration:null` to `/key/update` ⇒ both columns cleared together; ⑤ the admin console's three endpoints end to end: `GET /llm/budget` (no quota ⇒ `spend_scope:"lifetime"`), after `PUT 0.5/1mo` reconciled field by field against `/key/info` with a match, `GET /llm/usage?days=7` seven rows, `?days=` an empty string ⇒ 400. The only thing not observed is "the automatic zeroing at the moment the real midnight is crossed" (needs to wait one period; the reset task ticks about every 597s).

---

## 12. Container template and workspace conventions

### 12.1 Directory layout and path mapping

The host `/docker/fde-station/users/<fde>/` maps to `/home/<user>/` (HOME) inside the FDE container. **The full contract for the path mapping table, the file inventory, atomic writes, UID/permissions, failure retry, rebuild idempotence and project-directory ownership is in [`user-space.md`](user-space.md)** — this section keeps only the spec-level skeleton, and the details defer to that contract (the provisional wording "bind mount to the same path inside the container (a path-consistency convention)" has been corrected per issue #7 to "host path ↔ `/home/<user>` explicit mapping").

```
/docker/fde-station/users/<fde>/   # the host machine (user-space.md §2)
├── home/                          # mounted into the container as /home/<user> (HOME: .git-credentials [configured by the FDE itself] + .erix/{config.json,mcp.json,skills,todos} + .cache/station/spool)
├── platform/git/                  # platform-managed Git credentials (#399: portal writes exclusively, ro bind → container /run/erix/git)
├── projects/<project>/            # repositories; contains .erix/{ports.json,AGENTS.md} + .gitignore
├── worktrees/<project>-<runId>/   # legacy directory: no longer created by agentd after the D8 revision (may still exist in older user spaces, the platform does not reclaim it)
└── cache/                         # dependency caches (npm/pnpm/pip)
```

> **Container networking (H-B final, issue #5)**: the FDE container **joins only its own `/29`** (no `backend`, no `control`); Traefik is not inside the container (host network); **zero LLM credentials** inside the container (§11). File delivery (templates/AGENTS.md/ports.json) is written straight to the host bind mounts above by portal (D-6) and needs no inbound network at all; ownership/permissions/atomic writes are in [`user-space.md`](user-space.md) §5/§6.

### 12.2 Conventions inside the container (written into the FDE container's AGENTS.md)

- One project = `~/projects/<project>`; **the cwd of a run is `~/projects/<project>` itself** (the D8 revision). The v0.1.x wording "one run = `~/worktrees/<project>-<runId>` + branch `agent/<runId>`" was retired along with it (⇒ A.1)
- Ports are taken from `~/projects/<project>/.erix/ports.json`, not picked by yourself; the dev server binds `0.0.0.0`
- Changes flow back through fork/PR, not edited directly on the trunk
- **Everything git belongs to the agent (the FDE) to handle itself inside the container**: editing code, commits, branches, and the creation and cleanup of `git worktree` — the platform does not manage content on its behalf and **no longer** creates or cleans up worktrees (v0.1.x once wrote "creation and cleanup belong to agentd" here, retired along with the D8 revision ⇒ A.1; the constraint from the same period "`.git` is shared, so when cleaning up do not accidentally delete other runs' worktrees" no longer applies either)
- one `node_modules` per project directory (v0.1.x had one per worktree) → share it via a pnpm store / npm cache
- the agent performs the clone on the FDE's behalf; Git credentials are placed at `~/.git-credentials` by the FDE through portal (#110, `0640`, owned by the FDE, never in the DB or environment variables; see [`user-space.md`](user-space.md) §4.1.1). The platform does not distribute SSH keys (SSH enforces private key `0600`, which conflicts with group-readable `0640`).

> **The platform's file-reading discipline**: `ports.json` / `config.json` are always read only after being validated by `manifest.json` (to prevent mixed versions across files), see [`user-space.md`](user-space.md) §3/§5.4.

### 12.3 Port template (inside the FDE container)

| Port | Purpose | Exposure |
|---|---|---|
| ~~3000~~ | ~~`station-runner` internal API~~ **cancelled**: the container's platform channel has zero listeners and is entirely outbound (§10.3, the decision-maker 2026-09, issue #3 comment) | — |
| ~~3001~~ | ~~code-server~~ **cancelled**: the container's only interactive entry point is the FDE chat UI (issue #71, the decision-maker 2026-09-24; aligned with the precedent of cancelling 3000) | — |
| Port-pool range (default `22000–22009`) | **a whole block of preview domains pre-created by the platform at onboarding** (`scope='fde'`, `role='spare'`): dev servers / browser debugging (#240 pre-created, #246 changed to issuing an aligned block from the global port pool `22000–29999`, §8.2). The concrete range is in `~/.erix/ports.json` inside the container | Private to the FDE, shareable |
| Other ports | Not pre-allocated (run-level port blocks are still P2; the platform does no container-side port governance, the container may listen to whatever it likes, but without an allocation there is no routing) | — |

> H-B alignment confirmation (issue #5): **no runner listening port** inside the container (3000 is cancelled, the platform channel is entirely outbound through Traefik, §5.3/§10.3); Traefik is not inside the container (host network); none of the ports above is published, each is reachable only through one route per allocation via Traefik (§6.4).

### 12.4 Playwright

Installed into the FDE container (chromium ≈1GB), **no separate sidecar** — to avoid the recurring pitfall of cross-container `localhost` (the `localhost` inside a sidecar is not the FDE's localhost). When cost is not a constraint this is the right trade-off.

---

## 13. Dependencies on erix-agent

### 13.1 The session layer and host assembly: implemented by this platform (the former P0 "wait for upstream to extract src/session" is retired)

The host assembly logic (config → provider → store → session → assembling the `runToolLoop` arguments) is something the platform needs its own copy of. The original plan "extract `src/session/` (`createSession` / `submit` / `stop` / `history`) in erix-agent and ship 0.4.0" **will not happen**: upstream explicitly lists session management as a **permanent non-goal** — the verbatim wording of erix-agent `docs/requirements.md` §2 "Non-goals (never done)": "❌ agent personas/skills/session management/TUI/MCP". Hence that P0 is **retired and deleted** (the decision-maker 2026-09, issue #3 comment).

→ **The session layer and host assembly are implemented by this platform**: portal (session CRUD / enqueueing / status convergence) + `station-agentd` / `station-runner` inside the FDE container (claim / execute / report) + the DB. What is left of the dependency on upstream is **only the run-level interface surface**: `runToolLoop` + the `TranscriptStore` interface (`appendRound` / `load` required, tiering capabilities optional) + `erix-agent/tools` (tool registry / providers; jail, file and notes are assembled by the host or by the notes factory) + `erix-agent/contract-tests` + `config/*`.

The complete process model, outbound protocol, store adapter and run lifecycle design are in [`runner-integration.md`](runner-integration.md).

### 13.2 Gaps on the erix side (all can be wrapped on the host side, without changing the library)

1. `TranscriptStore` has no list/search → the host's SQL solves it naturally
2. `LoopEvent` has no seq/ts/persistence → patched by a host store decorator
3. `onEvent` is a synchronous void and events are spread across 6 callbacks → an additive addition is suggested: the `assistant_delta` / `reasoning_delta` / `tool_call_delta` / `judge` types (an optional enhancement)
4. **Multi-turn must pass `task` explicitly** (host-upgrade-guide §2), otherwise the judge takes the old seed as the baseline
5. ~~`checkpoint_failed` fail-closed semantics~~ → see §9.3 (**history**: since 0.33.0 the same class of failure is `persistence_failed`, and `checkpoint_failed` is kept only as a legacy archive reading)
6. `erix-agent/contract-tests` should be wired into CI (a must for a long-running host)

---

## 14. Deployment and operations (bare Linux host + Docker)

> **The deployment contract (compose fields, image pins, healthcheck, DB migrations, Traefik static/dynamic configuration, how the firewall is applied, socket-proxy, FDE container creation parameters, readiness semantics, P1 scope) has been split out into its own document: [`deploy-contract.md`](deploy-contract.md)** (the P1 deployment contract). This section keeps only the spec-level invariants and decisions; field-level details defer to that contract.
>
> (Note: the task brief said "the deployment section of §12", but §12 of this document is "container templates and workspace conventions", and the deployment section is actually §14 — cite it by its actual location; this section is the original "deployment and operations" section.)

- The platform stack uses `deploy/docker-compose.yml`: `station-edge` (Traefik, **host networking**, exclusively on 80/443, `--api=false`) + `station-portal` (`backend` network, publish only the `127.0.0.1:8080` loopback) + `station-db` (`backend` network, not published) + `station-docker-proxy` (`backend` network, reachable only by the portal); `station-litellm` is an explicit opt-in `litellm` profile (H-B final, issue #5; **compose fields/healthcheck/volume/image pins: see deploy-contract.md §2/§3**)
- FDE containers are created dynamically by the portal through the Docker API (templated, not compose); **the creation contract (network `--subnet`/`--add-host`/UID-GID/capability/agentd commands): see deploy-contract.md §5**
- **Data persistence**: bind mounts always live under `/docker/fde-station/<name>/` (a uniform platform convention; `db/` for pg data, `edge/` for the Traefik dynamic configuration, `portal/` for portal-side artifacts); user space `/docker/fde-station/users/<fde>/` (a host path, mapped to `/home/<user>` inside the FDE container, see [`user-space.md`](user-space.md) §2); **host source ↔ container target ↔ permissions: see deploy-contract.md §2**
- `restart: unless-stopped`; the DB and the portal are configured with a healthcheck (**thresholds and readiness semantics: see deploy-contract.md §2/§8**)
- **Container resource limits**: the creation parameters of an FDE container (e.g. a `--memory` limit) can only be set by the portal via the Docker API (container creation parameters are exclusive to the platform side); the disk/memory pressure of one `node_modules` per project directory (v0.1.x wrote "one per worktree") is mitigated inside the container by the FDE itself using a pnpm store / npm cache (§12.2)
- **Reliability**: the central DB is a single point for the whole platform; the portal is stateless (state lives in the DB) and can be restarted. **DB backup / high availability are out of scope for this project** (owned by the system-level solution, the decision-maker 2026-09, comment on issue #3) — the platform side only guarantees that data lands on volume (bind mount, see above) and that the DB is in a form a system-level backup solution can back up
- **Observability**: run events, judge decisions, tool calls, access auditing, and usage all live in the DB, so dashboards can be built directly on them
- **Long tasks go unwatched** → notify on completion / failure / when approval is needed (email or IM webhook) — **deferred (P2+), not done in P1** (the decision-maker 2026-09, comment on issue #3). The §7.1 local admin-login alert and the §11.4 management written acknowledgement for when the egress policy is not implemented keep their semantics (they are design conclusions), but **implementing the notification channel is itself a deferred item**; it does not block P1
- **Runtime timeouts / leases / heartbeats / backpressure / time authority / log rotation**: see [`env.md`](../env.md) §11 "P1 runtime parameter table"
- **How the firewall is applied** (iptables-nft, idempotent, fail-closed, recovery after docker/host restarts): see deploy-contract.md §4

---

## 15. Phased plan

| Phase | Content | Acceptance |
|---|---|---|
| **P1** | Traefik + portal + DB + a single FDE container (incl. station-agentd / station-runner); login, project list, chat (SSE), stop | On real hardware "login → create project → chat → tool card → stop" runs through end to end; verified with playwright + vision |
| **P2** | multiple FDEs, run-level port blocks + preview cards/iframe, event replay, ~~tool approval~~ (**removed**: the ruling is not to deliver it; for the reason and the conditions under which it could be reconsidered see principles §3 / issue #249; the `approvals` table and internal U10/U11 are kept as protocol archive), account lifecycle workflow (project-level port allocation is already in P1/deploy-contract §7.1) | reconnecting after a disconnect misses no event; **FDE A cannot reach any port of FDE B** |
| **P3** | LLM gateway + usage metering + audit (egress control is an **external dependency**: the security team's network-layer policy, issue #3, not a platform deliverable) | costs can be attributed per customer project; after the security team's egress policy is in place, "changing the endpoint has no effect", and while it is not in place this degrades to audit + alert |

> **The original P0 ("wait for erix-agent to extract `src/session/` and release 0.4.0") has been deleted** (the decision-maker 2026-09, comment on issue #3): upstream lists session management as a permanent non-goal (§13.1), so the session layer is implemented by this platform itself. **The content of P1 is unchanged; only the external-dependency block has been lifted** — P1 is now the first phase.

> **The cross-repository relationship with erix-agent** (consistent with the project's AGENTS.md conventions):
>
> 1. If a capability gap in the engine turns up in the future, still **file it as an issue against the erix-agent repository**; this repository does not implement engine logic. There is currently **no blocking upstream gap** (the session layer is self-implemented, §13.1).
> 2. **Version pin policy**: the erix-station side pins a specific erix-agent version into the FDE container image/template, and upgrades go through canary; the version is recorded in `containers.agent_version` (§9.1).
> 3. This project **does not modify** erix-agent behaviour; it depends only on its public API (`runToolLoop` / `TranscriptStore` / `erix-agent/tools` / `contract-tests` / `config/*`, §13.1).

---

## Appendix A: decision record

| # | Decision | Rationale |
|---|---|---|
| D1 | ingress uses **Traefik**; routes are generated by the portal and written into the file provider | dynamic configuration is simple, forwardAuth is built in, certificates are automatic; routes stay strongly consistent with the DB port table, which is auditable |
| D2 | login goes through **SSO(OIDC) + a local break-glass admin** | SSO day to day; the local account is the only channel when the IdP fails, TOTP + audit enforced |
| D3 | ~~each FDE container attaches to two networks, `control` + `fde-<name>`~~ **superseded by H-B** (the decision-maker 2026-09, issue #5 final, D-1): each FDE gets only its own `/29`, **`control` is dropped**; portal is on the `backend` network, Traefik is on host networking | the shared `control` was the root cause of lateral over-reach; isolation comes from topology (no shared network + Docker does not forward across bridges), and "FDEs are mutually unreachable" is unchanged |
| D4 | **no FDE port is published** | closes off the second path that bypasses ingress; the precondition for all auth taking effect |
| D5 | dev ports are **allocated by the platform**, the DB is the source of truth + `.erix/ports.json` is a derived copy (one-way) | prevents conflicts / URL drift; the agent does not pick its own ports |
| D6 | LLM goes through **mode C: the only reachable gateway egress**; therein "the FDE cannot change the endpoint" **depends on the network-layer egress policy (the security team's responsibility), and the platform bears no implementation responsibility**; while the policy is not implemented this degrades to audit + alert, and management's written acknowledgement is required (the decision-maker 2026-09, issue #3) | "the FDE cannot change the endpoint" can only be enforced by the network, not by file permissions |
| D7 | events/transcript land in the central DB, portal reads from the DB and emits SSE; **only the durable tier is persisted** (issue #502 form M: stream-tier fragments are only forwarded, never persisted, and take no `seq`; the terminal state of an unfinished body is **merged into the existing `run_end` payload** (`payload.partial_text`, zero new types, zero new indexes), and disconnect backfill uses an in-process accumulator inside portal that **only looks at memory**) | a portal restart does not kill tasks; after a disconnect, backfill works by Last-Event-ID (the not-yet-final stretch is reconciled with the frontend via `roundSeq`, not by a watermark). The price of persisting fragments is "one transaction + five index updates" in exchange for **2.09 characters** (queried live on the real dev DB: `avg(length(payload->>'text'))`; the 3.82 in the earlier ticket was a stale reading of the very same SQL, corrected against the live query), and not persisting them loses no content either — fragments can be regenerated, the final draft lives in `messages`/`transcript_rounds`, the not-yet-final one in `run_end.partial_text` |
| D8 | isolation unit = **worktree** (the `agent/<runId>` branch) [**revised ⇒ A.1: it is now the project directory (cwd)**] | the original rationale (**now void**): isolating separate worktrees ⇒ concurrency in the same repository does not conflict, and back-flow goes through fork/PR. **cwd isolation does not guarantee conflict-free working files**: parallel runs each own their own data/artifacts, but the same project files are visible to one another, and collisions are borne by the user (add a per-cwd execution lock once it actually bites, see A.1) |
| D9 | **authentication sits at the edge**, the dev server and the agent are unaware of authentication | the security apparatus stays transparent to the agent's toolchain; zero changes for the application |
| D10 | repository name `erix-station`, display name **FDE Station** | the identifier is short (typed every day), and the display name states the meaning clearly |

### A.1 Revision record

| # | Revision | Time / decision-maker | Rationale and evidence |
|---|---|---|---|
| D8 | the isolation unit changes from **worktree** (the `agent/<runId>` branch) to **the project directory (cwd)**, implemented in #81 P2.5 | 2026-09-24 | the FDE is the developer's own desk container (not a server-side cattle farm), and deliverables should naturally persist in `~/projects/<project>`; the temporariness of the worktree (burned as soon as the run reaches a terminal state) and the mysterious container path kept leaking complexity to users and models alike (repeatedly demonstrated on real hardware: the Tetris project rescued by hand, `hello.sh` reporting a worktree path). The isolation benefit was never actually obtained: `agentd` `capacity=1` executes serially + one active run per session, so parallel collisions do not exist in the current shape. What landed: `prepareWorktree` / `cleanupWorktree` removed, artifact capture (`f402a11`) retargeted to the project directory, `run` data-directory archiving (P1) unchanged, and non-git projects no longer need an mkdir fallback; the reference point is pi (the agent works directly in the project directory). Cost and boundary: an agent dirtying the project is governed by the user's own git discipline (that is what a desk means); if running the same project in parallel ever really becomes needed, add an execution lock per project then — **do not prepay** the worktree complexity |

### A.2 Supplementary decision: #359 "wrap-up light" (called `D9` in `AGENTS.md`)

- **Rationale**: the UI carries exactly one thing, "whether the work in this directory is covered by git" — git details are noise to a professional
  (he would just ask the AI himself), and noise piled on noise to a non-professional. **Untracked and uncommitted are equally red** (both mean zero coverage), so both land in red;
  red is **progress, not an alarm** (the agent goes red the moment it edits anything, until it wraps up), so the wording uses state words and gives no `⚠` and no alarm background color.
- **The notification side comes first**: closing the product loop requires that the agent inside the container really does "commit as soon as it wraps up", and it cannot see the light ⇒ the requirement must first be written into the
  `~/AGENTS.md` that it reads, and the light (P0a/P0b) comes after. Get the order backwards and you get "the light sitting red/yellow for a long time,
  with nobody responsible for turning it green".
- **Implementation coordinates**: collection runs **inside the FDE container** as a low-privilege scanner (`runner/lib/git-light.js`; scan tests `runner/test/gitlight-scan.test.js` and `runner/test/agentd-gitlight.test.js`); agentd reports the facts over L3 to `PUT /api/internal/git-light`; the aggregation and colour projection live in `portal/src/gitlight.js` (`projectGitLightFacts`; criterion tests `portal/test/gitlight-projection.test.js` and `portal/test/gitlight-fail-closed.test.js`). The frontend is `portal/frontend/src/lib/gitLight.ts`, `composables/useGitLight.ts`, `components/GitLightBadge.vue` (each with a `.spec.ts` of the same name); the API is `GET /api/git-light?cwd=` (`docs/api/portal.md`).
- **What is not done** (guarding against scope creep): the branch list / branch count, detached, worktree/submodule structure, the time of the last commit, ↑N/↓N,
  diff content, the inotify event source — none of it is done (measured records are in the body and the appendix of issue #359).

**The status surface and the implementation boundary** (moved in from the `AGENTS.md` hot layer on 261124)

- **Four-state semantics**: 🔴 not landed (uncommitted / untracked / 0 commits but has content) → 🟡 not pushed (commits not pushed / no remote /
  never fetched) → 🟢 wrapped up; ⚪ unreadable or not fully scanned ⇒ **⚪ must never be rendered as green** (green is a promise; without a finished scan you have no standing to make one).
  the one-line criterion given to the user: "each day after being busy you must keep it green".
- **portal performs zero git writes**: no init / no commit / no push / no checkout / no cloning on someone's behalf (same footing as "the
  platform does not clone"). Writes always go through a run = the "let the AI wrap it up" in the UI, and it is **prefilled only, never auto-sent** (firing a run occupies capacity
  and spends tokens). When in doubt, "ask the AI" — **this fallback is kept in every state**. The git details kept are **the repository name and the branch name**:
  the row names the target repository (several repositories in one directory is the actual state of things) and shows the current branch so the wrap-up aims at the right one.
  What is **not** kept are the **file-level** details (diff content, per-entry status, commit history).
- **Data source and cost upper bound**: the scan runs **inside the FDE container** (`runner/lib/git-light.js`) as a low-privilege reader of `<userSpaceRoot>/<fde>/projects/<dir>/.git`; agentd reports the facts every 30s to `PUT /api/internal/git-light`, and the portal only reads `git_light_snapshots` and projects the colour (`projectGitLightFacts`) — **zero subprocess and no `.git` access on the host**. One repository = one `git status --porcelain -uall` +
  three plain-text sha reads (in the container). **`-uno` must not be used** (measured: it makes a root repository with 0 commits report empty output and rc=0 for three dirty sub-repositories,
  taking itself to be clean ⇒ it simply lies). The upper bound comes from `.gitignore` pruning + counting stdout as a stream and killing at 50 + a 2s timeout (a timeout falls to ⚪).

### A.3 Numbering note: the `D9` in this table and the `D9` in `AGENTS.md` are not the same thing

In this table `D8` = worktree (revision: see A.1) and `D9` = **authentication sits at the edge**, whereas the `D9` in `AGENTS.md` §7 and in the portal code
is the one in A.2 (ruled on 2026-10-24, issue #359). Both sides' numbering has already been cited on its own (measured on 261110: across all `*.md` in the repo, `D8`
appears 30 times and `D9` 24 times, including `docs/api/portal.md` and the in-flight `docs/design/event-platform/*.md`),
**no renumbering was done**. Any reference to `D9` must carry the issue number (#359) or the decision name in this table, otherwise the coordinate is not unique.
