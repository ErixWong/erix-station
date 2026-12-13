# new-api API source-level analysis (selection-support material · checking the [unverified] items)

> **Language:** English · [简体中文](new-api-api-analysis.zh.md)

> **Analysis target**: `QuantumNous/new-api`, commit `69a50029819a26c53e6babd276d49cfe2f8880ad` (`main` branch, commit time 2026-09-15 14:00:05 +0800, `feat(channel): per-route pass-through for advanced custom channels (#7386)`)
> **Version status**: the repo **still has no v1.0.0 release**; the latest tag / GitHub release is `v1.0.0-rc.37` (2026-09-11), the first rc is `v1.0.0-rc.1` (2026-04-29), 65 rc tags in total. HEAD has accumulated another 25 commits after rc.37 (2026-09-12 ~ 09-15).
> **Analysis date**: 2026-09-16
> **Analysis method**: read-only source analysis (Go backend + TypeScript frontend + `docs/`). Cloned into a research directory outside the repos, `~/projects/.research/new-api` (`--depth 50`); **erix-station and every other repo were left untouched**. Because the analysis environment has no Go toolchain and the docker daemon is not reachable, **nothing was [measured] at runtime**; every conclusion below gives a "file:line/function name" source so it can be re-checked.
> **Purpose**: verify the three items that the selection document [`llm-gateway-selection.md`](./llm-gateway-selection.md) §5.2 lists as "must be [measured] before choosing new-api", plus the feasibility of hard requirements #2/#3/#4/#5 (§1) on the new-api side.

---

## Conclusions at a glance

| Question | Verdict | In one line |
|---|---|---|
| Q1 key-lifecycle admin API | ⚠️ scriptable, but **not a first-class citizen** | Token CRUD is complete (`POST/PUT/DELETE/GET /api/token/*`), but there are 3 automation friction points: bootstrapping hard-depends on a password-based session (a PAT cannot issue a PAT), the create endpoint returns no id/key (needs the two-step search + `/{id}/key`), and every endpoint is user-scoped (no admin-side creation of another user's token) |
| Q2 HTTP status code when quota is exceeded | ❌ **not 429** | Token quota exhausted/expired → **401** `{"error":{"message":"Invalid token",...}}`; this request's pre-consume shortfall → **403** `code=pre_consume_token_quota_failed`; user wallet/subscription shortfall → **403** `code=insufficient_user_quota`. 429 belongs only to "request-rate limiting" and "upstream pass-through", never to quota |
| Q3 credential acceptance channels | ❌ hard-coded multi-channel, **no configuration to narrow it** | `Authorization` (the Bearer prefix may be omitted), `x-api-key`, `x-goog-api-key`, query `key`, `mj-api-secret`, WebSocket subprotocol `openai-insecure-api-key.*` are all hard-coded in `TokenAuth` of `middleware/auth.go`, and neither `setting/` nor the environment variables offer a switch |
| Q4 usage-query API | ✅ present, usable for reconciliation | Admin side `GET /api/log/` (time range + token_name/username/model filters + `request_id`), `GET /api/log/stat`, `GET /api/data/` daily aggregation; token side `GET /api/usage/token/`, `GET /api/log/token`. Note that detail filtering **only accepts `token_name` (not unique)** and does not support `token_id` |

---

## Q1 the programmatic admin API for the token (key) lifecycle

**Verdict: ⚠️ there is a complete REST CRUD that portal can drive fully automatically, but compared with LiteLLM's "first-class admin API" it has three structural friction points; the OpenAPI documentation already lags behind the implementation.**

### Evidence

**(1) Token CRUD routes are complete, and the guard is `UserAuth` (not an admin)**

`router/api-router.go:271-284`:

```go
tokenRoute := apiRouter.Group("/token")
tokenRoute.Use(middleware.UserAuth())
tokenRoute.Use(middleware.TokenOperationAudit())
    tokenRoute.GET("/", controller.GetAllTokens)          // list (key masked)
    tokenRoute.GET("/search", ..., controller.SearchTokens)
    tokenRoute.GET("/:id", controller.GetToken)
    tokenRoute.POST("/:id/key", ..., controller.GetTokenKey)   // fetch the plaintext key
    tokenRoute.POST("/", controller.AddToken)             // create
    tokenRoute.PUT("/", controller.UpdateToken)           // full update; ?status_only=true changes only the status
    tokenRoute.DELETE("/:id", controller.DeleteToken)
    tokenRoute.POST("/batch", controller.DeleteTokenBatch)
    tokenRoute.POST("/batch/keys", ..., controller.GetTokenKeysBatch)  // batch fetch of plaintext keys (≤100)
```

Create / update / delete / batch delete / query / fetch-key all have programmatic endpoints; every token write passes through `middleware.TokenOperationAudit()` and is audited (`middleware/audit.go:210-256`, actions `token.create/token.update/token.delete/token.key_view`).

**(2) How the admin side authenticates: `Authorization` header + JWT or PAT (no session cookie, no system token)**

`middleware/auth.go:158-187` `classifyDashboardCredential`: **reads only the `Authorization` header**, first parsing it as an internal JWT (`service.ParseDashboardAccessToken`) and, if that fails, as a PAT (`model.ValidateAccessToken`, i.e. the `users.access_token` field); `middleware/auth.go:189-200` `authorizationToken` accepts `Bearer <x>` or a **bare** `<x>`.

- `docs/authentication.md`, section "PAT call contract": "`User.AccessToken` (the panel PAT) continues to be supported via `Authorization: Bearer <pat>`, and the original single-value `Authorization: <pat>` stays compatible. `New-Api-User` no longer participates in authentication".
- `docs/openapi/api.json` `components.securitySchemes`: `AccessToken1` = "panel short-lived JWT or User.AccessToken PAT; New-Api-User is no longer required"; `SessionAuth1` (cookie `session`) is annotated "deprecated: Gin session is no longer used for panel authentication"; `NewApiUser1` is annotated "deprecated and no longer part of authentication".
- There is **no** bypass of the system/admin-token kind: the environment-variable inventory at `common/init.go:90-230` lists no such credential.

**(3) But a PAT cannot bootstrap itself (the key friction point)**

`controller/access_token.go:24-49` `GenerateAccessToken` (`GET|POST /api/user/token`) starts on its very first line with:

```go
if middleware.RequireSecurityProof(c, service.VerificationOperation{Scope: service.VerificationScopeAccessTokenGenerate}) == nil {
    return   // the security proof check failed (a PAT caller necessarily fails it) - RequireSecurityProof has already written out 403 SECURITY_PROOF_INVALID
}
```

`middleware/secure_verification.go:39-49`: inside `RequireSecurityProof` the first requirement is `GetSessionAuthIdentity` (an SID/version is mandatory; the comment at `middleware/auth.go:131-146` states outright "PAT-authenticated requests intentionally fail this check"), and only then is `X-Security-Proof` validated. `docs/authentication.md` spells it out the same way: "a PAT is not a browser login session ... and it cannot issue a Security Proof bound to a concrete login session".

→ **portal cannot "trade an existing PAT for a new PAT"**, it must establish a real login session first. The usable path (all HTTP, no manual UI step):

1. `POST /api/user/login` (username + password; if Turnstile/2FA is enabled the corresponding handling is required) → returns a 15-minute JWT `access_token` + a refresh cookie (`docs/authentication.md`, section "browser endpoints").
2. `POST /api/verify`, body `{"method":"password","scope":"access_token.generate","password":"..."}` (`controller/secure_verification.go:137-155`; `service/security_verification.go:404-438`, users without 2FA/Passkey are allowed to use `password` as the verification method, see `service/security_verification.go:195-205`) → returns `proof_token`.
3. `POST /api/user/token`, carrying `Authorization: Bearer <JWT>` + `X-Security-Proof: <proof_token>` → returns the PAT (a random string of length 29~32).

That is: **you must keep an account password long-term (or keep the PAT long-term and re-run the flow above after it gets revoked)**; `POST /api/user/token` is additionally bound by `UserCriticalRateLimit("access-token")` (by default 20 requests/20 minutes, per user, `middleware/rate-limit.go:181-190` + `common/init.go:131-133`).

**(4) The create endpoint returns neither id nor key → the two-step dance is mandatory**

`controller/token.go:278-359` `AddToken`: the server generates a 48-character random string itself with `common.GenerateKey()` (`common/utils.go:231-257`, character set `0-9a-zA-Z`, **no `sk-` prefix, no `-`**), and the final response is only:

```go
c.JSON(http.StatusOK, gin.H{"success": true, "message": ""})   // controller/token.go:355-358
```

→ to obtain the key you need: `GET /api/token/search?keyword=<name>` (or `GET /api/token/`) to fetch the `id` (`controller/token.go:144-158`, returns the masked key + id), then `POST /api/token/:id/key` (`controller/token.go:188-206`, returns `{"key":"<48-char plaintext>"}`, the client has to prepend the `sk-` prefix itself, see `web/src/features/keys/components/api-keys-provider.tsx:125-140`). For batches: `POST /api/token/batch/keys`, body `{"ids":[...]}`, upper limit 100 (`controller/token.go:532-535`). Note that `POST /api/token/:id/key` is guarded by `CriticalRateLimit()` (**per IP**, 20 requests/20 minutes, `router/api-router.go:279` + `middleware/rate-limit.go:174-179`) -- fetching keys one at a time gets rate-limited, so portal should use the batch endpoint.

**(5) Request/response fields (quota / model limits / expiry / group / alias)**

`model/token.go:14-30` (the `Token` struct; request and response share the same schema, `controller/token.go:34-38`):

| Field | Meaning and source |
|---|---|
| `name` | alias (here: `alice@client-x`). ≤50 characters (`controller/token.go:286-289`); **no uniqueness constraint** (`model/token.go:17` has `index` only) -- uniqueness requires a naming convention that portal enforces itself |
| `remain_quota` / `unlimited_quota` | quota and "not counting quota". `remain_quota` has lower/upper bound checks (`maxTokenQuota()`, `controller/token.go:45-53`) |
| `expired_time` | Unix seconds, `-1` = never expires (`model/token.go:21`); an already expired token cannot be re-enabled (`controller/token.go:419-427`) |
| `model_limits_enabled` + `model_limits` | model allowlist. **The format is a comma-separated string, not JSON** (`model/token.go:338-343` `strings.Split(token.ModelLimits, ",")`); the frontend splits on `,` accordingly (`web/src/features/keys/components/api-keys-cells.tsx:145-146`). A model outside the allowlist is answered with 403 by `middleware/distributor.go:87-96` |
| `group` | token group; it must be one of the groups available to that user, otherwise 403 (`middleware/auth.go:455-472`) |
| `allow_ips` | token-level IP/CIDR allowlist (newline/comma separated, `model/token.go:84-104`); an address off the list returns 403 (`middleware/auth.go:433-435`) |
| `status` | 1/2/3/4 = enabled/disabled/expired/exhausted (`common/constants.go:242-245`) |

**(6) Token ownership: everything is user-scoped, there is no "admin creates a token on someone else's behalf" endpoint**

`controller/token.go:333`: `UserId: c.GetInt("id")` -- you can only create tokens for yourself; `/api/token/*` as a whole is guarded by `middleware.UserAuth()` (an ordinary user is enough). The admin side offers only user management and quota top-ups: `POST /api/user/` (create a user, an initial password may be specified, `controller/user.go:969-1024`), `PUT /api/user/` (change a user's password, `controller/user.go:647-715`), `POST /api/user/manage` (`{"action":"add_quota","id":N,"mode":"add","value":X}`, `router/api-router.go:157` + `controller/user_quota.go:14-47`).

→ the landing shape is one of two: (a) every FDE key hangs off one technical account and `name` carries the `alice@client-x` alias (simplest, but you lose per-user quota/usage tiering); (b) one user per FDE + their own PAT (you have to run "login + password proof + fetch PAT" once per user, and it is bound by `USER_SESSION_ACTIVE_LIMIT=50` / `USER_SESSION_ISSUANCE_LIMIT=100/24h`, see `docs/authentication.md`).

**(7) Wallet quota is a hard precondition of relay**

`service/billing_session.go:388-400`: `userQuota <= 0` → 403 `insufficient_user_quota`; `userQuota - preConsumedQuota < 0` gives 403 as well. **Handing out token quota without topping up the user wallet is not enough** -- onboarding must call `/api/user/manage` to add quota at the same time.

**(8) Documentation drift (the "first-class citizen" claim falls short)**

`docs/openapi/api.json` (title "backend admin API") does exist and defines the `AccessToken1` security scheme, but it is **not in sync with the actual routes**. The comparison below is [measured] over the three groups token/log/data (a script diffed them against the route table I parsed by hand):

- route exists, documentation missing: `GET /api/token/auto-groups`, `POST /api/token/{id}/key`, `POST /api/token/batch/keys`, `GET /api/data/users`, `GET /api/data/flow`, `GET /api/data/flow/self`, `GET /api/log/channel_affinity_usage_cache` (7 entries in total, and the fetch-key one is exactly what automation needs);
- documentation still describes it, implementation already deprecated: `GET /api/log/search`, `GET /api/log/self/search` (`controller/log.go:64-77` returns `{"success":false,"message":"该接口已废弃"}` -- "this interface is deprecated" -- straight away);
- request/response schema granularity is coarse: `POST /api/token/` has only "200 success" and no response schema (`docs/openapi/api.json` → `paths["/api/token/"].post.responses`), so the crucial fact "creation returns no key" cannot be learned from the documentation.
- CI does not validate the documentation: `.github/workflows/` runs go vet/build/test plus the frontend build only, with no OpenAPI consistency check.

### What this means for our scenario (requirement #2)

- **Feasibility: fully automatable**, but portal has to orchestrate the 5~6-step chain "login → fetch security proof → fetch PAT → create token → search for the id → fetch the key", and hold an account password long-term as the bootstrap credential (password rotation interrupts the automation).
- **Not recommended**: handing the key lifecycle of `fde_llm_bindings` entirely to new-api's user layer -- the user-layer model (user → token) is not isomorphic to this scenario's hierarchy (FDE / client project), and there is no admin endpoint for creating a key across users. Recommended: "one technical account + `name` carries the alias + portal maintains the `token_id ↔ binding` mapping table".
- Consistent with the judgement in the selection document: **an API exists but it is Web-UI-centric** (the frontend `web/src/features/keys/api.ts` is the de facto documentation of the endpoints); the endpoints have clearly settled down during the rc period (see Q1 evidence (2)), yet they must still not be treated as a stable contract.

---

## Q2 the HTTP status code returned when quota is exceeded

**Verdict: ❌ not 429.** Quota-related refusals appear in exactly two places: **401** (token exhausted/expired/disabled, intercepted in the auth middleware) and **403** (this request's pre-consume shortfall / the user wallet or subscription is short, refused at the billing pre-consume stage). 429 is used only for request-count rate limiting and upstream status-code pass-through. This directly violates selection-document §1 requirement #3, and it also affects the agent-side `rate_limited, retryable` classification.

### Evidence

**(1) Token quota exhausted / expired → 401 Unauthorized (and the copy is identical to "key invalid")**

`model/token.go:220-251` `ValidateUserToken`:

```go
if token.Status == common.TokenStatusExhausted ||
    token.Status == common.TokenStatusExpired ||
    token.Status != common.TokenStatusEnabled {
    return token, ErrTokenInvalid
}
if token.ExpiredTime != -1 && token.ExpiredTime < common.GetTimestamp() { ...; return token, ErrTokenInvalid }
if !token.UnlimitedQuota && token.RemainQuota <= 0 { ...; return token, ErrTokenInvalid }
```

`middleware/auth.go:410-421` `TokenAuth`:

```go
} else {
    abortWithOpenAiMessage(c, http.StatusUnauthorized,
        common.TranslateMessage(c, i18n.MsgTokenInvalid))
}
```

Response body (`middleware/utils.go:14-32` `abortWithOpenAiMessage`):

```json
{"error":{"message":"Invalid token (request id: ...)","type":"new_api_error","code":""}}
```

The copy comes from `i18n/locales/en.yaml:47` `token.invalid: "Invalid token"` -- **exactly the same status code, the same `code` (empty) and the same message as "key does not exist / was revoked / was typed wrong"**. The two i18n keys `token.exhausted` / `token.expired` in the repo (`i18n/keys.go:56-57`) **have no call site at all and are dead keys** (a repo-wide grep finds only the definitions), which shows the implementation does not intend to tell them apart.

Addendum: token pre-consume/settlement never sets `status` to exhausted (`model/token.go:408-434` `DecreaseTokenQuota` only changes `remain_quota`/`used_quota`); once the balance lands on 0 or a negative number, **the next request goes through (1) → 401**.

**(2) Remaining quota is not enough for this request's pre-consume → 403 Forbidden, `code=pre_consume_token_quota_failed`**

Chain: `controller/relay.go:128` `relay.PrepareRequestBilling` → `relay/request_billing.go:64` `service.PreConsumeBilling` → `service/billing.go:37` `NewBillingSession` → `service/billing_session.go:207-211`:

```go
if err := PreConsumeTokenQuota(s.relayInfo, effectiveQuota); err != nil {
    return types.NewErrorWithStatusCode(err, types.ErrorCodePreConsumeTokenQuotaFailed, http.StatusForbidden,
        types.ErrOptionWithSkipRetry(), types.ErrOptionWithNoRecordErrorLog())
}
```

The original error text comes from `service/quota.go:396-411` `PreConsumeTokenQuota`: `"token quota is not enough, token remain quota: %s, need quota: %s"` (the atomic pre-reserve failed, `model.TryReserveTokenQuota`). The response is emitted by `controller/relay.go:104-106`:

```json
{"error":{"message":"token quota is not enough, ... (request id: ...)","type":"new_api_error","param":"","code":"pre_consume_token_quota_failed"}}
```

(`relaykit/types/error.go:180-203` `ToOpenAIError`: the default branch yields `type:"new_api_error"` and `code` is taken from `errorCode`; `relaykit/types/error.go:299-315` constructs this error.)

**(3) User wallet / subscription quota is short → 403, `code=insufficient_user_quota`**

`service/billing_session.go:228-240` (pre-consume funding failed) and `:388-400` (the `NewBillingSession` wallet precondition, executed **before** the token pre-consume); the error code is defined at `relaykit/types/error.go:86`.

**(4) Where 429 actually belongs**

Every occurrence of `http.StatusTooManyRequests` in the repo's non-test code:

| Location | Semantics |
|---|---|
| `middleware/rate-limit.go:135-144` (+ the various `*RateLimit` at `:109-133`) | interface call-frequency rate limiting per IP / user (includes `CriticalRateLimit`, carries `Retry-After`) |
| `middleware/model-rate-limit.go:95,119,144,153` | a user's **model request count** limit (success count / total count, counted inside a window) |
| `middleware/email-verification-rate-limit.go:39,50`, `middleware/task_artifact_access.go:238`, `controller/plugin_protocol.go:214`, `controller/responses_websocket.go:110`, `service/auth_session.go:451` | other rate limits such as e-mail / task / session issuance |
| `controller/relay.go:324` (Midjourney group saturation code=30), `controller/video_proxy.go:305`, `service/task_polling.go:713` | semantic mapping / pass-through of an upstream 429 |

**No quota path uses 429 at all**; neither `setting/` nor the environment variables offer a switch like "status code returned when quota is exceeded" (a repo-wide `grep '"429"' setting/ common/ relaykit/` has no hit).

**(5) Channel-level `status_code_mapping` does not rescue it either**

`service/error.go:140-164` `ResetStatusCode` can map a status code to another value (for example 429), but it is only called inside the relay handler and only for **upstream/forwarding failures** (`relay/compatible_handler.go:166`, `relay/claude_handler.go:143`, etc.). Quota errors already return at the `PrepareRequestBilling` stage (`controller/relay.go:128-130`), **earlier** than the handler, so they never go through `ResetStatusCode`; and the auth 401 is a direct `Abort` in the middleware.

**(6) A trap that comes with it: the trust-quota bypass (it delays the "overrun" by one request before it surfaces)**

`common/quota.go:3-5` `GetTrustQuota()` hard-codes `10 * QuotaPerUnit` (**no environment-variable switch**); `service/billing_session.go:316-340` `shouldTrust`: when both the token's remaining quota and the user's balance are above that threshold, the pre-consume is **skipped entirely** (`effectiveQuota = 0`), the request goes out as usual, and at settlement `DecreaseTokenQuota`/`DecreaseUserQuota` do not clamp (the `service/quota.go` `PostConsumeQuota` path, the balance may go negative). Consequence: when a large-quota token overshoots, **the request in flight does not fail** -- the balance is instead driven negative, and only the **next** request gets 401 because `RemainQuota <= 0`.

### What this means for our scenario (requirement #3)

- The agent-side 429-based `rate_limited, retryable` classification **is never triggered**; quota exhaustion is taken by the agent as a "credential error" (401 + "Invalid token").
- More dangerous is the semantic confusion: **401 cannot tell "key revoked/does not exist" apart from "quota exhausted"**, and 403 cannot tell "model allowlist refusal / group not permitted" (`middleware/distributor.go:87-118` is also 403) apart from "quota too low" (only the `error.code` string separates them: `insufficient_user_quota` / `pre_consume_token_quota_failed`).
- If new-api is kept anyway, the error-classification rules on the agent side must be rewritten explicitly (put both "401 + `Invalid token`" and "403 + the two codes above" into "quota/credential terminal, do not retry"), and you must accept that auto-retry never triggers rate-limit backoff -- the opposite of requirement #3's intent; the other option is to add yet another status-code rewriting component in front of the gateway, which adds a component to the security path and conflicts with the "lightweight" orientation of §1 requirement #6.

---

## Q3 credential acceptance channels (can it be narrowed to accept only `Authorization`)

**Verdict: ❌ it cannot.** The gateway hard-codes at least 6 kinds of credential channel (7 ways of supplying a value), all of them inside `TokenAuth` in `middleware/auth.go`, and `setting/`, the environment variables and the plugin system offer no switch that could turn them off. Selection-document §1 requirement #5 **cannot be satisfied** on the new-api side.

### Evidence

`middleware/auth.go:361-406` `TokenAuth` (the first authentication gate of every relay route, see `router/relay-router.go:21-23` and `:71-74`):

| # | Channel | Location | When it applies |
|---|---|---|---|
| 1 | `Authorization: Bearer <key>` | `middleware/auth.go:387-391` | always |
| 2 | `Authorization: <key>` (**accepted with no Bearer prefix**) | `middleware/auth.go:389-391` + `:400-404` (the prefix is stripped only when it matches `Bearer `/`bearer `, otherwise the whole string is taken as the key) | always |
| 3 | `Sec-WebSocket-Protocol: openai-insecure-api-key.<key>` | `middleware/auth.go:363-364` → `:482-501` | always (`TokenAuth` writes that subprotocol into `Authorization` on its very first line) |
| 4 | `x-api-key: <key>` | `middleware/auth.go:365-371` | the path contains `/v1/messages` or `/v1/models` |
| 5 | query `?key=<key>` | `middleware/auth.go:372-379` | the path is `/v1/models`, `/v1beta/models*`, `/v1beta/openai/models`, `/v1/models/*` |
| 6 | `x-goog-api-key: <key>` | `middleware/auth.go:381-385` | same as 5 |
| 7 | `mj-api-secret: <key>` (fallback when `Authorization` is empty or equal to the literal `midjourney-proxy`) | `middleware/auth.go:392-399` | always |

These channels are also used for **protocol determination**, which cements them further: `router/relay-router.go:27-30` decides whether `/v1/models` answers in the Anthropic / Gemini / OpenAI response format from `x-api-key`+`anthropic-version`, `x-goog-api-key` and the query `key`.

**There is no switch**:

- no `setting/` subdirectory contains any credential-source option (the only token-related setting is `MaxUserTokens`, `setting/operation_setting/token_setting.go`);
- the complete environment-variable inventory at `common/init.go:90-230` has no related entry;
- the plugin system **cannot** serve as relief: JS plugins only register fixed host-protocol routes (`router/task-plugin-protocol-router.go:14-22`, `openai_responses.create` / `openai_video.create`, etc.), which are extension points for "exclusively owned paths", not a general request pre-hook; `middleware/task_plugin.go` only participates once a plugin route has already matched.

**Extra narrowing gaps (in this scenario they must be read as risk surface)**:

- `middleware/auth.go:288-296` `TokenAuthReadOnly` (`/api/usage/token/`, `/api/log/token`) is satisfied by any non-empty `Authorization` and **does not check the token's status, expiry or quota** (the comment on lines 284-287 says so explicitly); it only rejects `status == disabled`;
- `middleware/auth.go:397-403` looks the credential up using `parts[0]`: `Authorization: <valid-key>-anything` is truncated to the fragment before the first `-` before the lookup (the mechanism was meant for `<key>-<channelId>` channel pinning, admin-only, see `middleware/auth.go:506,536-552`), so credential matching does not require the whole string to match exactly.

### What this means for our scenario (requirement #5)

- There is no way to make the gateway "explicitly reject the other credential channels". To satisfy topology §4-L7 the only option is a pre-policy on the Traefik side (or a new sidecar/plugin): "delete/reject `x-api-key`, `x-goog-api-key`, `mj-api-secret`, the `Sec-WebSocket-Protocol` subprotocol, and reject requests carrying `?key=`"; standard Traefik middleware can delete request headers, but it has **no native ability to reject a particular query parameter** (a plugin/custom middleware is needed).
- If you only "delete the non-Authorization headers" without rejecting, the attack surface is not fully closed: processes inside the container can still present credentials via the query `key` or the WS subprotocol. → the conclusion is: **choosing new-api moves the enforcement point of requirement #5 out of the gateway into our own L7 component and introduces a new in-house filtering layer** (direction consistent with the selection document's judgement that "#5 is not met out of the box by any candidate"; this document draws conclusions about new-api only and does not judge how narrow the other candidates can be made).
- Also note: even when only `Authorization` is used, new-api still accepts a bare value **without the Bearer prefix**, so where necessary Traefik should also enforce the format (`^Bearer ` prefix enforced).

---

## Q4 programmatic query of usage / consumption records

**Verdict: ✅ present, and enough to reconcile "gateway-side usage ↔ business-side bookkeeping".** The admin plane can pull details and aggregates by time range; the token side can self-query as well. The one structural limitation: **detail filtering only supports `token_name` (which is not unique)**, `token_id` is not supported.

### Evidence

**(1) Admin-side details: `GET /api/log/` (AdminAuth)**

`router/api-router.go:312` + `controller/log.go:13-38` `GetAllLogs`, query parameters:

```
p / page_size（common.GetPageQuery，common/page_info.go:41-70，兼容 ps / size）   // pagination; ps / size are accepted as aliases
type              日志类型：2=消费、1=充值、6=退款 …（model/log.go:85-92）   // log type: 2 = consumption, 1 = top-up, 6 = refund, ...
start_timestamp / end_timestamp   （Unix 秒）   // Unix seconds
username / token_name / model_name / channel / group / request_id / upstream_request_id
```

Returns paginated `Log` details (`model/log.go:59-83`): `created_at, type, quota, prompt_tokens, completion_tokens, model_name, token_name, token_id, channel, group, request_id, upstream_request_id, use_time, is_stream, other`. → **`request_id` can be used to align record by record with the agent-side `onUsage`**.

Aggregates: `GET /api/log/stat` (`router/api-router.go:313` + `controller/log.go:103-128`) returns `{quota, rpm, tpm}` under the same filters.

**(2) Admin-side daily aggregation: `GET /api/data/`, `/api/data/users` (AdminAuth)**

`router/api-router.go:336-341` + `controller/usedata.go:31-58`, backed by the `quota_data` table, grouped by `model_name, created_at` with `sum(quota)/sum(count)/sum(token_used)` (`model/usedata.go:173-183`). Note the self-service version `GET /api/data/self` has a **1-month span limit** (`controller/usedata.go:63-76`); the admin-side `/api/data/` has no such limit.

**(3) Token-side self-query (no admin credential needed)**

- `GET /api/usage/token/` (`router/api-router.go:287-293`, `TokenAuthReadOnly`) → `controller/token.go:229-276` `GetTokenUsage`: returns `object=token_usage, total_granted, total_used, total_available, unlimited_quota, model_limits, model_limits_enabled, expires_at`. **These are cumulative values with no time range.** That handler parses `Authorization` on its own and demands the strict two-part `Bearer <x>` form (`controller/token.go:230-240`), stricter than `TokenAuth`.
- `GET /api/log/token` (`router/api-router.go:343-345`, `TokenAuthReadOnly`) → `controller/log.go:79-101` `GetLogByKey`: returns the **most recent 1000** log rows for that token (`model/log.go:140-148`, `common/constants.go:60 MaxRecentItems = 1000`), ordered by id descending, **with no time-range/pagination parameters**.

**(4) Limitations and caveats**

- detail filtering **accepts only `token_name`** (`controller/log.go:19`; `model/log.go:478-480` `logs.token_name = ?`); the `Log` table has a `token_id` column and index (`model/log.go:71`) but **there is no matching query parameter** (`tokenId` is absent from the `GetAllLogs` signature at `model/log.go:464`). → reconciliation approach: portal enforces uniqueness of `token_name` (e.g. `fde@client/project`), or filters a second time client-side on the `token_id` in the response.
- `/api/log/search`, `/api/log/self/search` are deprecated (`controller/log.go:64-77` returns `该接口已废弃` -- "this interface is deprecated" -- directly); do not use them.
- log storage can be separated: the primary database supports SQLite/MySQL/PostgreSQL, and the log database may additionally be ClickHouse (`AGENTS.md`, section "Tech Stack"); `common.UsingLogDatabase(common.DatabaseTypeClickHouse)` affects the pagination/sorting implementation (`model/log.go:140-145,466-470`).

### What this means for our scenario (requirement #4)

- Reconciliation is feasible: portal uses a PAT to call `GET /api/log/?type=2&start_timestamp=..&end_timestamp=..&token_name=..&page_size=..` to pull the details and aligns them with the agent `onUsage` by `request_id`; `GET /api/log/stat` or `/api/data/` serves day-granularity cost checks.
- The sources of divergence remain as the selection document describes them (extra judge/fold calls), and **free models skip billing** (`relay/request_billing.go:61-63`) plus "the trust bypass pre-consumes nothing yet settles in the end" leave a window where "live balance" and "already consumed" disagree; reconciliation should treat the log details as authoritative, not a `remain_quota` snapshot.
- portal has to maintain a unique `token_name → binding` mapping; that is a small amount of newly added convention cost.

---

## Verification checklist against the selection document (source-level verdicts on the three §5.2 items that must be [measured])

Selection document §5.2 requires that these three items be actually tested before choosing new-api. This pass is a source-level verdict (it was not [measured] at runtime); the verdicts are:

| §5.2 item that must be [measured] | Source-level verdict | Basis and conclusion |
|---|---|---|
| **① is the HTTP status code for quota exceeded 429** | ❌ **does not meet the bar (already conclusive at the source level, no [measured] needed)** | token already exhausted/expired → `401` + `{"error":{"message":"Invalid token","type":"new_api_error","code":""}}` (`model/token.go:220-251` + `middleware/auth.go:410-421` + `middleware/utils.go:14-32` + `i18n/locales/en.yaml:47`); this request's pre-consume shortfall → `403` `code=pre_consume_token_quota_failed` (`service/billing_session.go:207-211`, `service/quota.go:396-411`); user balance/subscription short → `403` `code=insufficient_user_quota` (`service/billing_session.go:388-400`, `relaykit/types/error.go:86`). 429 is used only for request-count rate limiting and upstream pass-through, no quota path carries 429, and no configuration can change that (`status_code_mapping` at `service/error.go:140-164` only acts on errors inside the handler). → **the agent-side `rate_limited, retryable` cannot fire as designed**; per the selection document §6-2 fallback rule "any single item below the bar falls back to LiteLLM", this item alone triggers the fallback condition. |
| **② scriptability of admin-API key creation / revocation** | ⚠️ **feasible but not a first-class citizen** (automation has to work around 3 friction points) | create: `POST /api/token/` (`router/api-router.go:280`), but **the response carries no id/key** (`controller/token.go:355-358`), so the two-step `GET /api/token/search` + `POST /api/token/:id/key` is required (or `POST /api/token/batch/keys`, ≤100); revoke: `DELETE /api/token/:id`, batch `POST /api/token/batch`; authentication: PAT (`Authorization: Bearer <PAT>`), but **a PAT cannot bootstrap itself** -- `POST /api/user/token` needs a login session plus a password-type `X-Security-Proof` (`controller/access_token.go:24-49`, `middleware/secure_verification.go:39-49`, `docs/authentication.md` section "PAT call contract"), so portal must hold the account password long-term; every token endpoint is user-scoped and there is no admin-side creation for other users (`controller/token.go:333`); quota additionally needs `POST /api/user/manage` to top the user up (`service/billing_session.go:388-400`). → **it can be scripted, but with many orchestration steps, a password dependency, and no admin contract where "the parameters are the business concepts"**; contrasted with LiteLLM `/key/generate` (returns the key, admin may act on behalf of a user, `budget`/`models`/`alias` handed over directly) the gap is obvious. |
| **③ v1.0 finalisation timing / interface drift risk** | ❌ **the risk is proven to be real** (interfaces still change during the rc period, and the documentation already lags) | still no v1.0.0 release: latest `v1.0.0-rc.37` (2026-09-11), rc starting point `v1.0.0-rc.1` (2026-04-29), **65 rc tags** in total, **15 rc releases** in the last 6 weeks (rc.23 08-01 → rc.37 09-11, roughly 2~3 per week); HEAD has **another 25 commits within 4 days** after rc.37. Drift instances: **at rc.1 `docs/openapi/api.json` required the `New-Api-User` header and used the session cookie as the primary authentication** (`securitySchemes.NewApiUser1.description` = "必须提供", "must be provided"), **at HEAD it has switched to PAT, no longer requires `New-Api-User`, and adds `docs/authentication.md`** (that file does not exist in rc.1), and the documentation states outright "upgrade notes: the old session Cookie is no longer used; after upgrading, existing panel logins will be invalidated" -- **exactly the layer of interfaces portal depends on**. In addition the current OpenAPI documentation already lags the implementation: 7 registered routes are missing across the three groups token/log/data (including the required `POST /api/token/{id}/key`, `POST /api/token/batch/keys`), and 2 deprecated endpoints are still described (`controller/log.go:64-77`); CI has no documentation consistency check. → **choosing new-api means shifting the interface-drift cost onto our own onboarding/offboarding orchestration**, and every upgrade requires regressing this 5~6-step auth+token chain. |

### Aggregate judgement (input for selection document §5; this document does not amend it on its behalf)

- Of the three items, **① (429) and ③ (v1.0 finalisation risk) are below the bar / proven risks**, while ② is "feasible but with heavy friction".
- Per the rule in selection document §6-2 (recommendation 2), "any single item below the bar falls back to LiteLLM", **the source-level evidence already constitutes a fallback reason**, and there is no need to first produce [measured] results; if new-api is still kept as the lightweight alternative, all of the following must be accepted at once: (a) custom error classification on the agent side, (b) a self-built / external L7 credential-channel filter (requirement #5), (c) regressing the auth and token orchestration on every upgrade.

---

## Unconfirmed items and leads (no evidence-free [inference])

1. **Runtime behaviour was not [measured]**: the analysis environment has no Go toolchain (`go` does not exist) and no permission on the docker daemon (`permission denied ... /var/run/docker.sock`), so the real-world behaviour of 401/403, and the consistency between the two topologies with Redis enabled and disabled, were not verified. Lead: with and without Redis, `ValidateUserToken` uses identical conditions (`model/token.go:220-251`, only the status write-back branch differs), and the pre-consume path has degradation and compensation logic (`model/quota_reserve.go:203-240`).
2. **Whether any third-party setting or environment variable can force "quota exceeded → 429"**: none found. Lead: every occurrence of `http.StatusTooManyRequests` in non-test code has been classified item by item (see Q2 evidence (4)); `grep '"429"' setting/ common/ relaykit/` has no hit.
3. **Whether a "system token / static admin credential" bypass exists**: none found. Lead: neither the environment-variable inventory at `common/init.go:90-230` nor the authentication model in `docs/authentication.md` (JWT / PAT / Refresh Cookie / Security Proof) contains such an item.
4. **Whether the plugin system can act as a credential-filtering hook**: judged to be unable. Lead: plugin routes are driven by the host-protocol table and registered per exclusively owned path (`router/task-plugin-protocol-router.go:14-22` + `pkg/jsplugin/routing.go`), and no general request pre-hook was seen; final confirmation would need one [measured] run in an environment with `TASK_PLUGIN_ENABLED=true`.
5. **Cross-version details**: this document addresses commit `69a5002` only. If P3 adopts new-api, pin the tag and repeat this report's Q1/Q2 check items before upgrading (in particular the response body of `POST /api/token/` and the credential-channel list of `TokenAuth`).

## Appendix: how to re-check the evidence

```bash
# reproduce the analysis target of this document
git clone --depth 50 https://github.com/QuantumNous/new-api.git ~/projects/.research/new-api
git -C ~/projects/.research/new-api rev-parse HEAD   # 69a50029819a26c53e6babd276d49cfe2f8880ad
```

- token routes: `router/api-router.go:271-284`
- credential channels: `middleware/auth.go:361-406` (+ `:288-296` for the read-only variant; the WS subprotocol entry points are `:363-364,482-501`)
- the 401 decision: `model/token.go:220-251`, `middleware/auth.go:410-421`, `i18n/locales/en.yaml:47`
- the 403 decision: `service/billing_session.go:207-211,228-240,388-400`, `service/quota.go:396-411`
- where 429 belongs: `middleware/rate-limit.go:135-144`, `middleware/model-rate-limit.go:95,119`
- token fields: `model/token.go:14-30,338-352`; the create response: `controller/token.go:278-359`
- PAT bootstrap: `controller/access_token.go:24-49`, `middleware/secure_verification.go:39-49`, `docs/authentication.md`
- usage endpoints: `controller/log.go:13-38,79-101,103-128`, `controller/token.go:229-276`, `controller/usedata.go:31-58`
- documentation drift: `docs/openapi/api.json` (compared against `router/api-router.go:271-345`)
