# LLM gateway selection (selection support material)

> English (authoritative) · [简体中文](llm-gateway-selection.zh.md)

> Status: **the selection is decided** (LiteLLM is live and is the only gateway; the wording lives in `AGENTS.md` §4.2, re-checked 2026-11-10); **Q1 (does the company already have a gateway) is still awaiting the company's confirmation** — that question does not close itself just because this platform went live.
> Basis: the 2026-09-16 activity check (GitHub API) + a searxng survey.
> Upstream specification: [`fde-platform.md`](../fde-platform.md) §11 (mode C is decided, the Q1 selection is still open); the security hard constraints take [`topology.md`](../topology.md) §4-L7 as the authority. This document changes no specification; it only carries the selection analysis.

---

## 1. The hard requirements of this scenario (the selection yardstick)

From `fde-platform.md` §11 and `topology.md` §4-L7; any candidate must satisfy all of them, or be verifiably able to satisfy them:

| # | Requirement | Source |
|---|---|---|
| 1 | OpenAI-compatible API (the agent side only changes baseURL, zero rework) | §11.2 |
| 2 | **the admin API is programmable**: portal creates / revokes virtual keys automatically inside the onboarding / offboarding workflow (quota + model allowlist + the alias `alice@client-x`) — humans only read the reports, Explicitly not done: manual key management | §11.3 |
| 3 | quota control, over the limit returns **429** (the agent side depends on the `rate_limited, retryable` classification, and auto-retry must not keep burning quota) | §11.4 |
| 4 | usage pulled programmatically (reconciled against the agent's `onUsage` reports; the difference comes from the extra judge/fold calls) | §11.4 |
| 5 | **accepts only the `Authorization` header injected by Traefik**, explicitly rejecting the other credential channels (`X-API-Key` / HTTP Basic / cookie / query token) — otherwise a container could bypass the "source subnet → identity" decision and present a credential directly | topology §4-L7 |
| 6 | deployment shape: a container on the `backend` network (172.30.0.0/24), the data plane through the Traefik loopback `127.0.0.1:4000`, **the admin plane is not published** | topology §2 |

> Note that #5 is the one point that **no candidate satisfies out of the box**: whoever is chosen has to have its configuration feasibility verified one by one, and it goes on the P3 acceptance checklist.

## 2. The two peculiarities of this scenario (they shift the weights)

1. **portal automation is a hard need; the Web UI is decoration**. Key creation / revocation happens entirely as program calls inside the onboarding / offboarding workflow; so "is the admin API a first-class citizen (its own documentation, stable semantics)" carries the highest weight, while "is the back office pleasant to use" weighs close to zero.
2. **this architecture weakens the "distribution" class of selling points**. Zero credentials inside the container, and the real key exists only in the host's Traefik dynamic configuration (600) — the distribution surface is tiny, so "secondary key distribution / channel operations" capabilities are worth little; what gets used every day instead is the accounting layer "aggregate cost per FDE / per customer project" (the business frame of `usage_ledger`; the gateway does not know this mapping, §11.3).

## 3. Candidate activity check (2026-09-16, GitHub API)

**Maintenance activity is an admission condition for a component in the security chain, not a bonus.** The data:

| Project | Stars | Last push | Latest release | Verdict |
|---|---|---|---|---|
| [LiteLLM](https://github.com/BerriAI/litellm) (BerriAI) | 58.9k | 2026-09-16 (that day) | v1.101.0 (2026-09-15) | ✅ active |
| [new-api](https://github.com/QuantumNous/new-api) (QuantumNous) | 48.2k | 2026-09-15 | v1.0.0-rc.37 (2026-09-11) | ✅ active (v1.0 still in rc) |
| ~~[one-api](https://github.com/songquanpeng/one-api)~~ (songquanpeng) | 36.9k | **2026-01-09 (8 months ago)** | v0.6.10 (**2025-02-02, 19 months ago**) | ❌ effectively unmaintained, **eliminated** |
| ~~[one-hub](https://github.com/MartialBE/one-hub)~~ (MartialBE) | 2.9k | **2026-02-19 (7 months ago)** | v0.14.27 (**2025-12-06, 9 months ago**) | ❌ effectively unmaintained, **eliminated** |

Reasons for elimination:

- **one-api**: its star stock (36.9k) is one-off hype; the code has not moved in 8 months and releases have been silent for 19 months. One of a gateway's core duties is keeping pace with the upstream model APIs' changes (new-model adaptation, upstream format changes); being unmaintained means that capability is zero.
- **one-hub**: itself a fork of one-api; once its upstream stopped it has not been pushed for 7 months either; the community is small (2.9k) and its security-patch response capability is doubtful. Unacceptable as a credential-management component.

**The candidate set converges to: LiteLLM vs new-api.**

## 4. LiteLLM vs new-api (the two strong ones)

| Dimension | **LiteLLM** | **new-api** |
|---|---|---|
| Language / deployment | Python; **Postgres is mandatory in production** (under SQLite the budget deduction has a concurrency race, and the official docs do not recommend it either) | Go single binary + SQLite/MySQL, **lighter to deploy** |
| OpenAI compatibility | ✅ the main selling point, 140+ providers / 1800+ models, day-0 support for new models | ✅ and it additionally converts between Claude / Gemini formats |
| **the key lifecycle admin API** | ✅ **first-class citizen**: full REST CRUD such as `/key/generate`, its own documentation, and the parameters are the business concepts themselves (budget, models, alias) — a natural match for portal automation (requirement #2) | ⚠️ an API exists but it is centred on the Web UI; **v1.0 is not final (rc.37)**, so there is interface-drift risk, and automation needs [measured] (**already verified at the source level: ⚠️ heavy friction, see §5.1 Q1**) |
| Quota model | the budget system (three levels: key / team / user), over the limit returns **429** — directly aligned with requirement #3 | a prepaid quota model (deducted per token); the HTTP status code over the limit **needs [measured]** (**already verified at the source level: ❌ not 429, see §5.1 Q2**) |
| Accounting layer | spend lands in Postgres automatically, aggregated by key / user / team — **exactly the "aggregate cost per FDE / per customer project" shape** (§11.3) | built-in billing, the granularity is enough; the differentiating capabilities (tiered pricing, payments) target the case of selling keys to outsiders — **which this scenario has no use for** |
| key-level model allowlist | ✅ a `models` list hangs directly on the key | ✅ (a token is restricted to models) |
| Differentiating selling points | enterprise gateway (SSO, guardrails, MCP access) | commercialized operations (subscription plans, payments, dashboards) — not needed in this scenario |

## 5. The source-level verification verdicts on new-api (2026-09-16)

> A read-only source analysis of [`new-api`](new-api-api-analysis.md) commit `69a5002` (main, 2026-09-15); every conclusion carries a file:line so it can be re-checked. The full report is in [`new-api-api-analysis.md`](new-api-api-analysis.md).

### 5.1 The four questions at a glance

| Question | Verdict | Conclusion |
|---|---|---|
| Q1 the key lifecycle admin API | ⚠️ | token CRUD is complete (`/api/token/*`, PAT authentication), but it is not a first-class citizen: **a PAT cannot bootstrap itself** (issuing one needs a login session + a password-type Security Proof, so portal must hold an account password long-term); **the create endpoint returns neither id nor key** (you need the two-step search + `/{id}/key`, and fetching keys one by one also hits the IP rate limit); **everything is user-scoped** (no admin-side creation of someone else's token); the OpenAPI documentation lags the implementation (7 routes missing, 2 deprecated ones still online) |
| Q2 the over-quota status code | ❌ | **not 429**: token exhausted/expired → **401** + `Invalid token` (the same response as key revocation, so the agent misjudges it as a credential error); pre-consume shortfall → **403** `pre_consume_token_quota_failed`; insufficient user balance → **403** `insufficient_user_quota`. 429 belongs only to request-count rate limiting and upstream pass-through; **the quota path has no 429 and no configuration can change that** (`status_code_mapping` does not act on the pre-consume stage) |
| Q3 the credential acceptance channels | ❌ | **6 channel types hardcoded** (a bare `Authorization` value is accepted too, `x-api-key`, the query `?key=`, `x-goog-api-key`, `mj-api-secret`, the WebSocket subprotocol), and neither `setting/` nor environment variables **offer a switch to tighten this** — requirement #5 cannot be satisfied on the new-api side unless one builds an L7 filtering layer of one's own |
| Q4 the usage query API | ✅ | `GET /api/log/` (a time range + `request_id`, alignable entry by entry with `onUsage`) + `/api/log/stat` + `/api/data/`; note that the detail filter only recognizes `token_name` (which is not unique), so portal must enforce unique naming |

### 5.2 The verdicts on the verification checklist

| The three items that must be [measured] | Source-level verdict |
|---|---|
| ① is over-quota 429 | ❌ below the bar (already conclusive from the source, no [measured] needed) |
| ② scripting the admin API | ⚠️ feasible but with heavy friction (a 5~6 step orchestration + a password dependency + no stable contract) |
| ③ the v1.0 finalisation risk | ❌ **proven to be real**: 65 rc, 15 rc in the last 6 weeks; rc.1→HEAD **the authentication contract was rewritten** (session cookie → PAT); HEAD again 25 commits 4 days after rc.37 |

An incidental finding: **the trust-quota bypass** (`GetTrustQuota` is hardcoded; when the balance is sufficient the pre-consume is skipped and settlement can drive it negative) — when a large-quota token goes over the limit, the request in flight does not error and the overrun surfaces one request later.

### 5.3 The ruling

Per the fallback rule of §6-2, "any single item below the bar falls back to LiteLLM": ① and ③ are both below the bar, **new-api is eliminated** (see the elimination conclusion in §6-2). If a future v1.0.0 final release changes the quota status-code behaviour, re-evaluate using the re-check guide in the full report.

## 6. Recommendation

1. **LiteLLM by default**. The four hard requirements (#1/#2/#3/#4) hit out of the box with no rework; the admin API's stability is the friendliest thing for portal automation; the accounting layer connects naturally with the `usage_ledger` business frame. The Postgres dependency adds no new operations mode inside the backend stack.
2. ~~**new-api kept as the lightweight alternative**~~ → **eliminated after the 2026-09-16 source-level verification** (§5; report: [`new-api-api-analysis.md`](new-api-api-analysis.md), commit `69a5002`). The three [measured] items are already conclusive at the source level: **① over-quota returns 401/403 rather than 429** (the quota path has no 429 and no configuration can change that, so the agent-side `rate_limited` classification cannot fire); **③ the authentication contract was rewritten during the rc period** (session→PAT, 65 rc, the OpenAPI documentation lags the implementation) — two items are below the bar, which triggers this very fallback rule; and the additional finding that **the credential channels are 6 types hardcoded with no switch to tighten** (requirement #5 cannot be satisfied unless one builds an L7 filtering layer of one's own). new-api is downgraded to "not recommended"; if a future v1.0.0 final release changes the quota status-code behaviour, the re-evaluation can follow that report's re-check guide.
3. **remove one-api / one-hub from the selection list** (the basis is §3); they are no longer listed in the Q1 discussion. **Result of the candidate convergence: LiteLLM is the default and the only recommendation** (pending Q1: whether the company already has a gateway).

## 7. The relation to the open question Q1

- **this document is finalized only once Q1 (does the company already run a unified LLM gateway) has an answer**:
  - yes → integrate with the existing gateway directly; this document is archived only as the basis for "refuse a hand-rolled gateway, refuse unmaintained projects"; the tenant binding on the portal side (create/revoke keys, pull usage) is implemented against the existing gateway's admin API
  - no → select per §5 of this document (LiteLLM by default), start a gateway container on the `backend` network, and stay on mode C
- when the selection lands, these must be synced: `fde-platform.md` §11.3 (the selection conclusion), `topology.md` §2 (add the container name to the gateway row), the P3 milestone acceptance checklist (the dedicated verification item for requirement #5 of §1)

## Appendix: survey sources

- LiteLLM: [Virtual Keys](https://docs.litellm.ai/docs/proxy/virtual_keys) · [Budgets, Rate Limits](https://docs.litellm.ai/docs/proxy/users) · [official site](https://www.litellm.ai/)
- Comparison reference (page titles kept verbatim): [One API vs New API vs 自建（知乎，2026-06）](https://zhuanlan.zhihu.com/p/2045813049257350038) · [Open Source LLM Gateways Compared（2026-03）](https://blog.openziti.io/comparing-open-source-llm-gateways)
- Activity data: the GitHub REST API `GET /repos/{owner}/{repo}` and `/releases/latest`, query date 2026-09-16
