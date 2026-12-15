# Edge routing: user entry / admin-console entry (issue #450, feat-261105-01)

> **Language:** English · [简体中文](edge-routing.zh.md)

> This document is the single source of truth for "two entrypoints + two hosts": which entrypoint can
> reach which APIs, where the deny takes effect, how certificates are loaded, and which places a port
> change has to touch. The configuration-generating side lives in `portal/src/routes.js` (`routes.yml`)
> and `portal/src/tlsassets.js` (`tls.yml`); the static side lives in `deploy/traefik/traefik.yml`.
>
> Related: #450 (the decision record is the last comment on the issue), #456 (certificate lifecycle,
> **not** in this ticket), #233 (firewall, not landed), #234 (CSRF same-origin gate), env.md §2/§5/§10.

## 1. The two entrypoints

| Entrypoint | Port | Host | Purpose |
|---|---|---|---|
| `web` (the user surface, the default value of `TRAEFIK_ENTRYPOINT`) | `TRAEFIK_WEB_PORT` (dev 8090 / production 80) | `PORTAL_HOST` = `station.<umbrella domain>` + all preview hosts `<fde>-p-<port>.<umbrella domain>` + the LLM host | user-surface SPA, user APIs, all previews, LLM injection |
| `websecure` (user-surface TLS, **no router is attached to it today**) | `TRAEFIK_WEBSECURE_PORT` (dev 8443) | — | reserved (8443 answers 404 for everything today; that is not a regression) |
| `adminsecure` (the admin console) | **hard-coded 9443** (see §4) | `adminHost` = `ADMIN_PUBLIC_HOST` or `admin.<umbrella domain>` (on the live deployment: `admin.fde.erix.vip`) | admin-console SPA (the very same bundle, hash routing) + admin API + login-related endpoints |

`admin.<umbrella domain>` is already covered by the existing wildcard `*.fde.erix.vip` ⇒ **zero DNS actions**.

**LiteLLM admin plane (`litellm.<umbrella domain>`, issue #1193).** The LiteLLM admin API and its **built-in UI** (`/ui`) are exposed to admins on the host `litellm.<umbrella domain>` (env `LLM_ADMIN_HOST`). The router pair mirrors the portal/preview form: a `litellm-admin` router on the `web` entrypoint (no `tls`) plus a `litellm-admin-secure` router on the `websecure` entrypoint (`tls: {}`, priority 200). Its rule is **`Host(litellm.<umbrella domain>)` only — no middlewares**: no ClientIP, no header injection, so the client's own `Authorization` is passed through to LiteLLM verbatim (an admin endpoint without a key is rejected by LiteLLM itself with 401). The service `llm-admin-gateway` points at the LiteLLM gateway URL (`flushInterval: 100ms`) and is a **separate service** from `llm-gateway` (which lives in `llm-routes.yml` and is removed when there are zero active data-plane bindings). This admin host is **separate from the `llm.<base>` data plane** (the LLM injection routers above).

## 2. Each entrypoint only reaches its own API surface (isolation matrix)

The admin-console entrypoint (`adminsecure`, with `tls: {}`) has exactly three routers:

| router | rule | priority | Notes |
|---|---|---|---|
| `admin-api` | `Host(admin) && PathPrefix(/api/admin)` | 200 | admin API |
| `admin-auth` | `Host(admin) && (PathPrefix(/api/auth) \|\| PathPrefix(/api/me) \|\| PathPrefix(/api/site))` | 200 | login / logout / current user / password change / **host information (#450 A2)** |
| `admin-spa` | `Host(admin)` | 100 | SPA static assets and frontend routing (catch-all) |

On the user entrypoint (`web`), besides the pre-existing `portal` (100) / `internal` (200) / previews (200), there is one extra deny router:

| router | rule | priority | Points at |
|---|---|---|---|
| `admin-deny-user` | `Host(portal) && PathPrefix(/api/admin)` | 300 | `noop@internal` + `admin-deny` |

The admin-console entrypoint gets one extra "every remaining API is always denied" router:

| router | rule | priority | Points at |
|---|---|---|---|
| `admin-deny-api` | `Host(admin) && PathPrefix(/api) && !PathPrefix(/api/admin) && !PathPrefix(/api/auth) && !PathPrefix(/api/me) && !PathPrefix(/api/site)` | 300 | `noop@internal` + `admin-deny` |

**Priority rule**: `300 (deny) > 200 (internal / previews / admin API) > 100 (portal / admin-console SPA)`.
The `internal` rule only matches `/api/internal` and never intersects the `/api/admin` path, so 150 would
have been enough; but then "the deny takes effect" would depend on the implicit premise "these paths never
overlap" (extend internal's prefixes one day and it silently stops working). 300 states the invariant as
"the deny always beats every local route", with no reliance on path-exclusivity reasoning.

**⚠ The allow surface and the deny's exclusion list must stay complementary item by item** (a rule added in
#450 A2): the admin-console entrypoint's allow surface is made of two routes (`admin-api`'s `/api/admin` +
`admin-auth`'s `/api/auth`, `/api/me`, `/api/site`), and `admin-deny-api` excludes them with an **explicit
`!PathPrefix` exclusion list**. The deny's priority (300) is higher than the allow surface's (200), so
**one omission on either side** means "the deny swallows the route that is allowed" — the symptom is "an
endpoint that should return 200 turns into 404", and in A1's real-machine matrix `/api/sessions` returning
404 on the admin-console entrypoint is exactly this mechanism. Therefore adding or removing any
admin-console allowed endpoint must change **both places at once**; `portal/test/routes.test.js` asserts
"which router wins for a given path" with a **rule evaluator** (not string matching), plus a separate
structural assertion that compares the two prefix sets item by item.

**Preview routes are attached only to the user entrypoint** (`entryPoints: [<TRAEFIK_ENTRYPOINT>]`): the
admin-console host cannot reach anybody's preview. A unit test pins this down (the
`#450 预览路由只挂原入口：管理台入口上没有 preview router` case in `portal/test/routes.test.js`).

The actual effect (measured on real hardware 2026-11-05, matrix in §7):

| Request | User entrypoint | Admin-console entrypoint |
|---|---|---|
| `GET /` (user host) | 200 (SPA) | **404** (that host is not on the admin-console entrypoint) |
| `GET /api/sessions` (user host) | 200 (reaches portal) | — |
| `GET /api/admin/*` (user host) | **404 deny** (does not reach portal) | — |
| `GET /` (admin host) | **404** (that host is not on the user entrypoint) | 200 (SPA) |
| `GET /api/admin/*` (admin host) | — | 200 (reaches portal) |
| `GET /api/auth/*`, `/api/me` (admin host) | — | 200 (reaches portal) |
| `GET /api/sessions`, `/api/internal/*` (admin host) | — | **404 deny** (does not reach portal) |
| `GET /api/site` (both hosts) | 200 (reaches portal, via the `portal` catch-all) | 200 (reaches portal, via `admin-auth`) |
| `GET /` (preview host) | 200/403 (the preview chain) | **404** (previews are not attached to the admin-console entrypoint) |

> `PathPrefix` has **string-prefix** semantics (measured: `/api/adminx` also falls into the `/api/admin`
> match). The real API surface has no endpoint that carries an `admin*` prefix yet is not under
> `/api/admin`, so this has no practical effect; if such an endpoint is ever added, keep this in mind when
> changing the rules.

## 3. How the deny is implemented (why `ipAllowList` + `rejectStatusCode: 404`)

The `admin-deny` middleware:

```yaml
admin-deny:
  ipAllowList:
    sourceRange: ["192.0.2.0/24"]   # RFC 5737 TEST-NET-1: documentation-only, non-routable, never matches a real client ⇒ always rejects
    rejectStatusCode: 404
```

- **Why not `headers.customResponseCode`**: Traefik v3.7 has no middleware that "just returns a status
  code" (measured: `strings traefik | grep -i customresponse` only yields `CustomResponseHeaders`).
  `headers` can only modify response headers.
- **Why not an empty `sourceRange`**: measured, Traefik logs
  `ERR error="sourceRange is empty, IPAllowLister not created" entryPointName=web routerName=deny-a@file`
  — the middleware is **not created at all**, the route falls back to the catch-all → **silently passes the
  request through**. That ERR is also the direct reason why "when `ADMIN_IP_ALLOWLIST` is empty the
  generator **does not emit** the `admin-allow` middleware at all" (see §6).
- **The service points at `noop@internal`** (a Traefik built-in service): a deny route never actually
  proxies the request onward. Should the `admin-deny` middleware fail to take effect for any reason, what
  you get is Traefik's own `418`, **not** a request delivered to portal — fail-closed.
- **Status code 404** (not 403/401): it does not tell the prober "there is something protected here". The
  response body is Traefik's `Not Found` (deny hit) or `404 page not found` (no route hit), and both are
  distinguishable from the backend's response body (one of the criteria in §7).

## 4. The port: why 9443 is hard-coded, and "which two places a port change has to touch"

**Measured conclusion (2026-11-05, `traefik:v3.7.13` + this repository's static file + a throwaway
container)**: `${VAR:default}` inside the static configuration **is not interpolated**, and
`TRAEFIK_ENTRYPOINTS_*_ADDRESS`-style static env overrides are ignored under `--configFile` as well:

```
# address: "${TRAEFIK_ADMIN_PORT:19443}", env TRAEFIK_ADMIN_PORT=19443
ERR Command error error="command traefik error: error while building entryPoint adminsecure:
    building listener: error opening listener: listen tcp: lookup tcp/19443}: unknown port"
# address: "${TRAEFIK_ADMIN_PORT}", env TRAEFIK_ADMIN_PORT=19443
ERR ... listen tcp: address ${TRAEFIK_ADMIN_PORT}: missing port in address
# the file does not mention adminsecure, only TRAEFIK_ENTRYPOINTS_ADMINSECURE_ADDRESS=:19443 is given
/api/entrypoints → [('traefik', ':8080'), ('web', ':8090'), ('websecure', ':8443')]   # the new entrypoint does not exist
```

⇒ the address is hard-coded as `:9443`. The **two coupled places** this creates:

1. `adminsecure.address: ":9443"` in `deploy/traefik/traefik.yml` (the port Traefik actually listens on);
2. `TRAEFIK_ADMIN_PORT=9443` in `deploy/.env` (injected by compose into portal, used to derive / display the admin-console URL).

**Why there is no `ports:` mapping**: `station-edge` uses `network_mode: host`, so the host port = the
container port; under host networking Docker silently discards the mapping with
`WARNING: Published ports are discarded when using host network mode` (compose does not even warn), so
writing one is only a false claim. "The host port follows the deployment side" therefore does not hold
under host networking; all there is is **the two literals agreeing**.

**The consistency has a machine criterion**: `portal/test/deploy-env-defaults.test.js` reads the static
file's `adminsecure.address`, compose's interpolation default, and `loadConfig({}).adminPort`, comparing
the three verbatim; a change in any one of them alone turns the test red.

**Changing the port = change both places + restart the edge** (the static configuration is read only at
startup): after editing `deploy/traefik/traefik.yml` and `deploy/.env`, run
`docker compose up -d --force-recreate station-edge` (recreating portal so it picks up the new env).
The admin console **does not offer** a write entry point for the port (a Traefik entryPoint address can
only live in the static configuration, and the price of writing it wrong is that the whole edge fails to
come up = the user surface + all previews + the admin console go offline together; if it really is to be
put in the UI, the right answer is a separate edge instance dedicated to the admin console whose static
configuration portal generates).

## 5. The certificate loading surface (D5)

```
<TRAEFIK_DYNAMIC_DIR_HOST>/            # host-side ./deploy/traefik/dynamic, mounted at the same path in both containers
├── routes.yml          # fully rebuilt by portal's routes.js (manual edits forbidden)
├── llm-routes.yml      # the LLM section + per-FDE keys in plaintext, mode 600 (fully rebuilt by portal)
├── tls.yml             # ← added by this ticket: declares only the certificate loading surface (materialized by portal's tlsassets, manual edits forbidden)
└── certs/
    ├── tls.crt         # placed by hand by the operator (fullchain, 644)
    └── tls.key         # placed by hand by the operator (private key, 600, **the owner must be the uid of the Traefik process**)
```

> ⚠ **The private key's owner is a hard requirement, not fastidiousness** (hit it live during the 2026-11-05
> rollout): inside the `station-edge` container root has **no `CAP_DAC_OVERRIDE`** (compose tightens the
> capabilities), so only "root owner + 0600" is readable; a `0600` private key owned by `<fde_name>`(1000)
> makes Traefik report `open …/tls.key: permission denied` + `Error while creating certificate store`, and
> **the TLS handshake on 9443 fails outright** (`SSL_ERROR_SYSCALL`, not even the self-signed fallback).
> When placing a certificate by hand: `chown 0:0 tls.key && chmod 600 tls.key` (644 is fine for the cert).
> #456's upload surface writes from portal (also root inside the portal container) ⇒ satisfied by
> construction; **do not turn this into the lazy fix "chmod 644 the private key"**.
>
> ⚠ **After swapping the certificate you must touch `tls.yml`**: replacing only the **content/owner** of
> `certs/*` does not make the file provider re-read the certificate (measured: after the chown fix the
> handshake still failed, until `tls.yml` was rewritten once). That is exactly why the fingerprint comment
> below exists — it is not documentation decoration, it is **the only reload handle**.

- **The three files never overlap and are each materialized independently**: `tls.yml` has no `http:`
  section, `routes.yml` has no `certFile` anywhere. One breaking must not implicate the other two (this is
  exactly the reason for "`tls.yml` is generated only when both files are present": a `tls.yml` pointing at
  a nonexistent file makes the file provider fail to load the whole directory, taking all routes down with
  it).
- **Generation condition**: `certs/tls.crt` and `certs/tls.key` both exist **and are non-empty** ⇒ write
  `tls.yml`; any one missing / an empty file / not a regular file / a read failure ⇒ **delete** an existing
  `tls.yml` (idempotent, ENOENT counts as success).
- **Generated content**: `tls.stores.default.defaultCertificate` + `tls.certificates` (both are written: the
  former is the fallback certificate when SNI does not match; with only the latter, visiting a name that is
  not covered gets Traefik's built-in self-signed certificate). The private key appears **only in path
  form** (it is nowhere in the body, the logs, or the DB).
- **The upload surface (#456)**: `PUT /api/admin/tls` writes `certs/tls.{crt,key}` and then **proactively**
  calls `materializeTlsAssets()` to rewrite `tls.yml` ⇒ rotating a certificate **does not require restarting
  the edge** (nor `docker compose up`). The private key is written by portal (root inside the container ⇒
  the owner is naturally Traefik's uid, mode 600). `POST /api/admin/tls/verify` proves it really took effect
  using "the default gateway + `servername=adminHost` + comparing only `fingerprint256`" (the probe criterion
  at the end of §5).
- **The reload handle**: the generated file carries one comment line that changes with the certificate,
  `# fingerprint=sha256:<certificate byte hash> keymtime=<private key mtimeMs>`. Traefik's file provider is
  **file-driven**: replacing only `certs/*` without touching `tls.yml` does not necessarily trigger a
  reload, changing this line always does. #456 (certificate upload / verification / rollback) only has to
  rewrite `tls.yml` when rotating, **no edge restart needed** (measured: after removing/placing a
  certificate the server certificate switched within seconds, §7).
- **Failure isolation**: any failure on the certificate surface (no certificate, unreadable, cannot write)
  **never throws** and does not affect the publication of `routes.yml` / `llm-routes.yml` — it only degrades
  to "the admin-console entrypoint uses Traefik's built-in self-signed certificate". The availability of the
  user surface and of all previews outranks the quality of the admin console's certificate.
- **The chicken-and-egg of the first certificate**: portal materializes `tls.yml` once at container start,
  but **the certificate is placed by hand by the operator** ⇒ on the first deployment `certs/` is empty and
  the admin-console entrypoint answers with Traefik's built-in self-signed certificate (browser warning; the
  `__Host-` cookie is still usable under `COOKIE_PROFILE=prod`, because the browser treats it as an
  untrusted site yet the Secure attribute still holds). After the certificate is placed **no restart is
  needed**: `tls.yml` is generated at the next route materialization (startup / any route change), or is
  rewritten proactively by #456's upload surface; the least-effort option is to rebuild portal once after
  placing the certificate (`docker compose up -d station-portal`).
- **The certificate must cover `admin.<umbrella domain>`** (#456's hard-validation criterion): when it does
  not, the browser reports a certificate-name mismatch, which directly contradicts the requirement "the
  admin console has its own SSL certificate".
- **Installed on the live deployment** (2026-11-05): the Let's Encrypt `*.fde.erix.vip` under
  `/docker/cert/fde.erix.vip/` (`notAfter 2027-02-03`, a 4-layer chain) ⇒ `certs/tls.crt` = the whole
  `fullchain.pem`, `certs/tls.key` = `privkey.pem`. That certificate **also covers**
  `station.fde.erix.vip`, so HTTPS on the user surface needs no extra certificate. ⚠ The probe uses
  `curl --resolve admin.fde.erix.vip:9443:127.0.0.1`; hitting `https://127.0.0.1:9443` directly fails
  because the SAN does not contain that IP (that is not a configuration problem).

## 6. The origin allowlist (`ADMIN_IP_ALLOWLIST`, D4)

- Comma-separated CIDRs; **empty = no `ipAllowList` attached = allow everything** (= today's status quo, the default does not break the live deployment).
- Non-empty ⇒ all three admin-console routers attach `admin-allow` (`ipAllowList.sourceRange` equals the parsed env value item by item).
- One invalid entry ⇒ that entry is dropped + warn; all entries invalid ⇒ an extra warn "the admin-console entrypoint is no longer restricted by origin" (the security implication must not be left to human inference).
- **Why the generator emits no middleware at all when the list is empty**: an empty `sourceRange` is refused by Traefik (see the ERR text in §3), and "attaching a middleware that does not exist" is more dangerous than attaching nothing (the router gets disabled). So "empty = absent", not "empty = `sourceRange: []`".
- Background (#450 §D3): on this machine `*.fde.erix.vip` → the host's tailnet IP (value in the cold tier `~/projects/docs/station-dev-machine.md`) (Tailscale), the platform is reachable only from inside the tailnet; but **FDE containers can reach any listening port on the host through the bridge gateway** (#233's firewall has still not landed) ⇒ new ports are reachable from containers. This env is a knob the operator **can tighten on the spot**, not a claim that "things are already secure".

## 7. Real-machine verification record (2026-11-05, throwaway containers; not one live container was touched)

Method: `traefik:v3.7.13` + **this repository's real static file** + `routes.yml`/`tls.yml` produced by the
real generator; the backend is nginx (custom conf: every path `return 200 "BACKEND-HIT <path>"`,
`access_log /dev/stdout`) ⇒ **every request produces exactly one line in the backend log**, and "the deny
produced no backend request" is judged from the access log (not by guessing status codes).

- **Listen ports**: connecting from another container on the same network straight to the edge container's
  `9443` (no docker port mapping) completes the handshake ⇒ `adminsecure` really does listen on 9443;
  `8090` is provable the same way.
- **Certificate loading**: after placing a self-signed certificate (CN=`admin.fde.erix.vip`),
  `openssl s_client -servername` reads `subject=CN = admin.fde.erix.vip` (not `TRAEFIK DEFAULT CERT`)
  ⇒ `tls.yml` took effect. Removing `certs/tls.key` ⇒ `tls.yml` is deleted ⇒ **without a restart** the server
  certificate falls back to `CN = TRAEFIK DEFAULT CERT`; putting the key back ⇒ it becomes
  `CN = admin.fde.erix.vip` again (routes kept answering normally throughout).
- **The isolation matrix** (status codes and backend hit counts agree): on the user entrypoint
  `/api/admin/users` → 404 + **0** backend hits; on the admin-console entrypoint `/api/sessions`,
  `/api/internal/x` → 404 + **0** backend hits; on the admin-console entrypoint `/`, `/api/admin/users`,
  `/api/auth/login`, `/api/me` → 200 + exactly 1 backend hit each.
- **The origin allowlist**: `ADMIN_IP_ALLOWLIST` (allowing the private ranges + the tailnet CGNAT range, concrete values in the cold tier `~/projects/docs/station-dev-machine.md`; the client is not among them) ⇒ all three admin-console routes return 403, the user surface stays 200, admin-console requests produce 0 backend hits; changing it to `172.17.0.0/16` (client included) ⇒ the admin console returns 200, `/api/sessions` is still 404 (the deny is unaffected by the allowlist).
- Known noise: when `tls.yml` is deleted Traefik logs one line
  `ERR Error occurred during watcher callback ... tls.yml: no such file or directory`, then self-heals
  (measured: after the deletion the routes in `routes.yml` kept answering normally). This is the file
  provider's normal reaction to a "file disappeared" event.

## 8. Troubleshooting manual

| Symptom | Most likely cause |
|---|---|
| The admin-console entrypoint refuses the connection | the edge was not restarted (the static configuration is read only at startup); or a port change touched only one of the two places (§4) |
| The whole stack looks healthy but every preview and internal route 404s | `routes.yml` was replaced **out of band** by an atomic rename (tmp + `mv`): the file provider's watcher does not necessarily pick that up (`providers.file.watch: true` at `deploy/traefik/traefik.yml:33-36` only reacts to events it actually sees), so the handle is `docker restart station-edge` ([measured] 261014; the container name re-checked 261214 via `docker ps`) |
| The admin-console entrypoint 404s (even the SPA 404s) | `routes.yml` did not generate the admin-console section (`adminHost` missing); or the `admin-deny-api` rule is written wrong (the `/api` prefix covers `/`) |
| Certificate-name mismatch on the admin-console entrypoint | the placed certificate does not cover `admin.<umbrella domain>`; or `certs/tls.key` is missing so `tls.yml` was deleted (falling back to the built-in self-signed certificate) |
| 403 on the admin-console entrypoint | `ADMIN_IP_ALLOWLIST` is non-empty and the current origin is not in the list (the `403 Forbidden` comes from `admin-allow`) |
| 404 on the admin-console entrypoint while the user entrypoint is fine | normal (the deny is working): that host does not exist on the user entrypoint, or that API is not in the admin-console allowlist |
| `/api/admin/*` on the user surface turns 404 | normal (this is how it is since #450); to call the admin API use the admin-console host:9443 |
