# Admin-console audit: coverage, queryability, atomicity (design draft)

> English (authoritative) · [简体中文](admin-audit.zh.md)

> Status: design draft v2 (2026-12-01, includes that day's user decision; see §10). **All slices have landed**: A (PR #989) / A2 (the 3 llm writes) / A3 (updateUser in one transaction + changes{from,to}) / A4 (PR #995: updateUser + deleteUser share the trailing-admin `pg_advisory_xact_lock` + the `last_admin` guard) / B (read side) / C (coverage gate + `0052` target index) / D (login-failure audit #992) — per-slice criteria in §9.
> Upstream: spec [`fde-platform.md`](fde-platform.md) §7.1 ("every local-admin login/operation is force-audited + alerted"),
> §14 (10-year retention, `:359`); principle [`principles.md`](principles.md) Principle 2 (auditing is only possible when authorization is centralized).
> Existing implementation: read side #964 (`GET /api/admin/audit` + `AdminAuditView.vue`), time range #946 ④.
> This document fills the three things **those two rounds did not cover**: which operations are still not written, whether what is written can be queried, and whether the ledger goes missing when a write fails.

---

## 1. Current state (verified live on 2026-12-01, not from memory)

### 1.1 What already exists (do not rebuild)

| Item | Where it lives |
|---|---|
| Table | `docs/data/schema.sql:473` (`audit_log`, append-only; index `:481` ts, `:482` (actor_id, ts)) |
| Write entry | `portal/src/auth.js:439` `audit()` (**best-effort, throws on failure, does not swallow**); each module has its own same-transaction writes (see §5) |
| Read side | `portal/src/http.js:1976` route → `handleAdminAudit` (from `:3017`): keyset `before`, `action` prefix, `actor` (uuid or login), `from`/`to`, `limit` (default 50 / max 200) |
| Page | `portal/frontend/src/views/AdminAuditView.vue` (mounted in the observe group of `AdminLayout.vue:102`) |
| Contract | `docs/api/portal.md` §4.25 (from `:4990`), `docs/data/model.md` §1.15 (`:372`) |

### 1.2 Measured against production (`station-db`, read-only SELECT, 2026-12-01)

Production `audit_log` has **55 distinct actions** in total, about 4 thousand rows. Shape of the distribution (excerpt):

- `auth.login_success` 1531 / `auth.forward_auth` 668 / `admin.fde_sessions_listed` 418 / `run.claim` 353 / `run.finish` 335
- `admin.user_created` 33 / `admin.user_updated` 25 / `admin.platform_prompts_updated` 77 / `llm.config_updated` 31
- **zero rows**: `admin.git_host_*`, `admin.llm_provider_*`, `admin.llm_model_*`, `admin.llm_budget_*`, `admin.macro_template_*`

That last line is the central evidence of this document: **these families are simply not written in the code** (not that they were never triggered).

### 1.3 Coverage matrix (write side, checked endpoint by endpoint against "changed platform / someone else's state")

| Endpoint / data-layer function | Current state | Evidence |
|---|---|---|
| `POST /api/admin/users` (create user) | ✅ `admin.user_created` / `admin.user_reactivated` | `admin.js` `writeUserCreatedAudit`; **#986 slice A3 landed**: `deferAudit` is kept, but `http.js` writes the audit **in the same client transaction, before `COMMIT`** and no longer swallows errors (§5 class 2) |
| `PATCH /api/admin/users/:id` | ✅ `admin.user_updated` with `details.changes{from,to}` (**#986 slice A3 landed**) | `admin.js` `updateUser` (row lock + strict audit **in one transaction**): `details = { changes: { <field>: { from, to } } }`, the old `fields` key is removed (one source per fact: the key set of `changes` is exactly "which fields changed") ⇒ you can answer "who flipped the switch from off to on" in full. `before` reads the row inside the `FOR UPDATE` lock (#986 slice A4: the email / email-verification-code cross-check also reads `current` inside the lock), `after` takes the value actually written to the database this time, the convention goes through `changes()` in `shared/audit-actions.js` |
| `DELETE /api/admin/users/:id` | ✅ `admin.user_deleted` / `admin.user_offboarding_started` | 8 / 19 rows in production |
| `reset-password` / `totp-reset` / `totp-enroll` | ✅ | 5 / 2 / 4 rows in production |
| `PUT /api/admin/runtime-settings/:key`, `fde-env-settings/:key` | ✅ same transaction | `runtime-settings.js:1521` `AUDIT_SQL`, `:1771` |
| `PUT /api/admin/upload/settings` | ✅ same transaction | `upload-settings.js:172`, `:392` |
| `PUT /api/admin/prompts/:slug` | ✅ same transaction (single CTE) | `platform-prompts.js:261` |
| `PUT /api/admin/mail/settings` | ✅ | `http.js:2380` |
| `POST /api/admin/mail/test` | ✅ | `admin.mail_test_sent` |
| Market: `POST/PUT items`, `publish/retire`, `secrets` | ✅ | `http.js:2618/2637/2669/2691` |
| `PUT/DELETE /api/admin/mcp/credentials/:s/:k` | ✅ | `mcp-credentials.js:144/162` |
| `PUT/DELETE /api/admin/fdes/:n/git-credential` | ✅ | `git-credential.js:269` |
| `PUT /api/admin/tls`, `tls/rollback` | ✅ | production `admin.tls_updated` 4 / `admin.tls_rolled_back` 3 |
| `POST /api/admin/fdes/:n/provision` | ✅ | `provisioner.js:523/1008/1056` |
| `POST /api/admin/fdes/:n/ports/block` | ✅ | `admin.js:305` `recordFdePortsBlockMovedAudit` |
| `PUT /api/admin/fdes/:n/llm` (model allowlist) | ✅ `llm.config_updated` | `llm.js:1991` |
| **`POST/PATCH/DELETE /api/admin/git-hosts`** | ❌ zero audit | `git-hosts.js:113/137/185` no audit at all; `http.js:2314-2340` neither |
| **`POST/PATCH/DELETE /api/admin/llm/providers`** | ❌ zero audit | `llm.js:417/440/466`; `http.js:2060-2090` |
| **`POST/PATCH/DELETE /api/admin/llm/models`** | ❌ zero audit | `llm.js:671/778/912`; `http.js:2084-2122` |
| **`POST /api/admin/llm/models/:id/block|unblock`** | ❌ zero audit | `http.js:2124-2131` (**this is exactly "who turned the switch on"**) |
| **`PUT /api/admin/fdes/:n/llm/budget`** | ❌ zero audit | `llm.js:1457` `setFdeBudget` no audit; `http.js:2821` |
| **`POST/PATCH/DELETE /api/admin/macro-templates`** | ❌ zero audit | `macros.js` has no `audit` anywhere; `http.js:1981-2000` |
| Reading someone else's private area: `fdes/:n/{sessions,files,dirs,ports}` | ✅ `admin.fde_*_listed` / `_read` | `admin.js:281/293` etc. |
| Reading someone else's private area: `GET /api/admin/llm/key-usage`, `GET /api/admin/mail/settings`, `GET /api/admin/mcp/credentials` | ❌ not audited | the comment at `admin.js:279` itself admits that "a review already found that existing admin GET routes do not apply auditing consistently" |
| **Login failure (wrong password / wrong TOTP / wrong email code / account disabled / rate limit exhausted)** | ✅ added (slice D, PR #992) | verified live at the time: `http.js:4742` on a wrong password only does `recordFailure` rate-limit counting, does not write the ledger; the whole repo has only `auth.login_malformed_hash` and `auth.login_success`, and in production `auth.*` there is **no** `login_failed` action |

**Root cause**: there is no single list of "which actions must be audited" and no mechanical gate ⇒ new endpoints rely on someone remembering to add it. The 6 families of missed endpoints above
are spread across 4 modules, written by different people at different times, with a consistent symptom: **the feature runs, the ledger is not written**.

**The fourth gap (login failure leaves no trace)**: every branch of a successful login writes `auth.login_success` (1531 rows in production), but **failures are never written**
— a wrong password only goes into rate-limit counting (`http.js:4742`), a wrong TOTP (`:5377`), a wrong email code (`:5151`), a pending-token expiry (`:5127`)
none of them land in the ledger. The consequence: the two things most worth seeing — "someone is brute-forcing an account" and "an admin keeps failing to log in" — have **not a single entry** in the ledger.
User decision (2026-12-01): **every admin login must be recorded, including login failure**.

**Why LiteLLM's own ledger cannot replace this (verified live, 2026-12-01)**: the `litellm` database does have `LiteLLM_AuditLog`
(columns `changed_by` / `before_value` / `updated_values`, exactly the shape we want), but **measured 0 rows in production**;
and even if it were filled it cannot answer this question: portal calls LiteLLM with **the same** `masterKey` (`llm.js:104`),
so `changed_by` will always be the same person ⇒ "which platform admin made the change" is **unavailable** on that side.
⇒ changes to LLM provider / model / budget must still be written into this site's `audit_log` (§9 slice A2).

**The second gap (there is a ledger but it cannot answer the question) — #986 slice A3 landed**: `admin.user_updated` used to record only field names, not the old and new values (`{fields:[…]}`).
The point of auditing is to answer "who changed X from A to B, and when"; recording only "X changed" leaves the most critical cell blank.
⇒ the current write side `updateUser` uniformly carries `details = { changes: { <field>: { from, to } } }` (the old `fields` key is removed, one source per fact:
the key set of `changes` is exactly "which fields changed"). `before` reads the current row read before the update (`updateUser` reads all auditable columns in one pass, not querying the database again just for auditing),
`after` takes the value actually written this time, going through the single convention `changes()` in `shared/audit-actions.js`. The value-surface discipline is unchanged:
**booleans / enums / short scalars (switches, `role`, `status`, `locale`, `email`, etc.) record the real value; passwords / secrets / tokens record only `{changed: true}`**.
This function currently has no auditable credential columns (`updateUser` cannot change a password) ⇒ `sensitive` is an empty array, but **the parameter slot is kept**: if credential-type fields are added later they must be put in.

### 1.4 Read-side gaps (verified live)

| # | Current state | Consequence |
|---|---|---|
| R1 | the `action` filter is **client-side** (`AdminAuditView.vue:11-13` comment + `visible` computed, only `startsWith` within the ≤50 rows already loaded) | to find "who changed a git host" you must page until you reach it; the backend already supports the `action=` prefix parameter yet no one sends it |
| R2 | action names are shown verbatim, e.g. `admin.user_created` | non-implementers cannot read them; and there is no bilingual Chinese/English |
| R3 | no `target` filter (the backend has none either) | cannot query "who has touched this user" — which is exactly the most common question audit answers |
| R4 | no `actor` input box (the backend supports it) | cannot query "what did this admin do today" |
| R5 | no export | handover / compliance evidence requires manual copying |
| R6 | `details` shown verbatim in `<pre>` | key-name meanings and value ranges are all guesswork |

---

## 2. Criterion: what should be audited (a rule, not a list)

The audit surface = **one of the three classes below**; missing any is a hole:

1. **An admin changed platform state** (configuration, switches, allowlists, budgets, templates, credentials, host registry) — "who turned on the switch".
2. **An admin or user changed someone else's state** (create/edit/delete account, reset password, reset TOTP, offboard, retry provisioning).
3. **Read someone else's private-area content** (session bodies, project files, port lists, folded snapshots).

**Explicitly not audited** (user decision 2026-12-01: "only record changes + reads of someone else's private-area content", see §10):

- **Aggregate list reads**: `GET /api/admin/users`, the `market/items` list, the `macro-runs` list — they do not contain someone else's private-area content,
  and one row per page open would drown out real events (production `admin.fde_sessions_listed` 418 rows already account for 10%, that is a ceiling not a starting point).
- **High-frequency automatic decisions**: `auth.forward_auth` (one row per request, the spec requires it, keep the original convention), the reconciler's latest-wins drop
  (`model.md:1205` has already decided not to write it).
- **Failure paths**: write only when "state really changed"; validation failure / 403 / 404 are not written (otherwise brute-forcing and mis-clicks would flush the ledger into noise,
  the convention matches the password one at `portal.md:749`). Exception: rejections that **are themselves a security signal**, such as `auth.csrf_denied` / `auth.login_malformed_hash`.

---

## 3. Action names are a contract: single source of truth `portal/shared/audit-actions.js`

**Problem**: the 55 action names are currently scattered across 14 files, with spelling left to self-discipline (the two word forms `admin.capability_publish` and `admin.capability_created`
coexist, `:2639` vs `:2620`).

**Approach**: create `portal/shared/audit-actions.js` (same positioning as `macro-kinds.js`: shared by frontend and backend, pinned by an anti-drift test),
one entry per action:

```js
{ action: 'admin.git_host_updated',
  namespace: 'admin',           // admin | auth | user | llm | run | container | network | internal | approval
  severity: 'normal',           // normal | high (high is currently used only for UI highlighting, does not trigger outbound, see §10)
  readAudit: 'required',        // required | not_required (the criterion in §2, written here for the coverage gate to read)
  labelKey: 'audit.action.admin.git_host_updated',   // i18n key; the frontend does not hardcode copy
  fields: ['provider', 'mode', 'admin_key_replaced'], // display order of details (only the key names are listed, values are still passed through verbatim)
}
```

- **The write side uses only constants from the registry** (`ACTIONS.ADMIN_GIT_HOST_UPDATED`), bare strings are forbidden; template concatenation
  (the existing `admin.capability_${action}`, `user.capability_${action}`) becomes a `family` expansion in the registry,
  and `auditAction(family, variant)` returns the real name.
- **The read side**: `labelKey` is handed to the frontend `t()`; unknown actions (historical rows / future additions) fall back to verbatim display, **does not throw, does not drop rows**.
- **Anti-drift**: `portal/test/audit-actions-registry.test.js` — scans the action arguments of `INSERT INTO audit_log` and `audit(` calls in `portal/src/**/*.js`,
  requiring all of them to be ∈ registry (template literals are judged by family prefix).

---

## 4. Read-side enhancements (slice B)

### 4.1 Backend `GET /api/admin/audit` (an increment on the §4.25 contract, does not change existing parameter semantics)

| Parameter | Semantics |
|---|---|
| `action` (existing) | prefix match. **Semantics unchanged**, but the frontend now sends it server-side |
| `target` (new) | exact match first; when `target=` is given a prefix, use `target LIKE 'x%'` (the same escaping convention as action: escape `%`/`_`) |
| `actor` (existing, frontend adds an input) | uuid or login, semantics unchanged |
| `from`/`to`/`before`/`limit` (existing) | unchanged |
| `format=csv` (new) | export the current filtered result (cap `AUDIT_EXPORT_MAX = 10000` rows; over the cap it is **truncated and signaled in the response header `X-Audit-Truncated: 1`**, not silent). The export itself writes one `admin.audit_exported` (`details = {filter, rows, truncated}`) |

`GET /api/admin/audit/actions` (new): returns **all** actions in the registry `[{action, labelKey, severity, fields}]`,
for the frontend to build the dropdown and column rendering. **Read-only, zero audit** (sent on every mount, same convention as `prompts/effective-agents-md`).

### 4.2 Frontend `AdminAuditView.vue`

- All filters move **server-side** (`action` dropdown + `actor` input + `target` input + from/to); changing any one ⇒ clear the cursor and re-fetch from the first page
  (the same path as the existing from/to, the ready-made pattern of `onRangeChange`); input fields get a 300ms debounce. **Within the debounce wait window the old request
  and the old cursor must also be invalidated immediately** (increment the sequence number by 1, clear `next_before`, clear the list and set loading), otherwise a late old response would overwrite new results and
  "load more" would stitch new filters + the old cursor together.
- Action column: `t(labelKey)`, keeping the original action name beside it (`title` or a secondary small label) — **both readability and greppability are required**.
- `details` column: rendered as a small key-value table per the registry `fields`; keys not in `fields` are still listed verbatim at the end (no information is dropped).
- Add an "Export CSV" button, going through `format=csv`. **The filename carries no filter summary** (correcting this draft to match the implementation): the implementation is
  `audit-<YYYYMMDD-HHmmss>.csv` (the time is taken in **UTC+8**, a local moment readable to the admin). Why it is decided this way: putting user-entered filter values in the filename opens a new
  **filename-injection surface** (`/` `\` `"` CR LF `..` all go into `Content-Disposition`, and it would need its own escaping scheme),
  while the filter information is visible both in the CSV content and in `admin.audit_exported`'s `details.filter`, so it need not be squeezed into the filename.
- All four existing conventions (keyset pagination / empty state and error state do not masquerade as each other / detail folding / error message verbatim) **are all kept**.

---

## 5. Atomicity: three write-side classes, three conventions (**pending decision ①**)

Current state (**#986 slice A3: create and update are already in one transaction; A4 four-round review: delete is also in one transaction now**): the configuration class (class 1) is already in one transaction; users' **create** (the create-user handler in `http.js` calls `writeUserCreatedAudit` on the same client and then `COMMIT`, A3 landed) and **update** (`admin.js` `updateUser` opens its own client: `BEGIN` → `SELECT … FOR UPDATE` row lock → UPDATE → strict audit `writeAuditOrThrow` → `COMMIT`, any step failing `ROLLBACK`s; **landed this round**) are already in one transaction; users' **delete** (`deleteUser`) business write (including `enqueueOffboarding`) was already within one client transaction; **A4 four-round review has moved both audits into the same transaction, before `COMMIT`** (the offboarding branch writes `admin.user_offboarding_started`, the non-offboarding branch writes `admin.user_disabled`, each branch using `writeAuditOrThrow` on its own) — an audit failure rolls the whole thing back with `ROLLBACK`, the user stays active (spelled out in the table below). The gateway class (class 3) is "post-write + retry + `log.error`".

| Class | Members | Convention |
|---|---|---|
| **Class 1 local single-row config (already in one transaction, keep)** | upload_settings / platform_prompts / runtime_settings | `BEGIN` → row lock → upsert → audit → `COMMIT`; audit row count ≠ 1 ⇒ `ROLLBACK` + 500. **The caller must not add another write** |
| **Class 2 local DB writes** | git_hosts / macro_templates / users create, update (see the next row for delete) | audit and business write go into **the same client transaction**. **Create** (**#986 A3 landed**): `admin.createUser`'s `deferAudit` is kept (creating a user spans multiple tables and needs `previousTokenRef`), the `http.js` create-user handler calls `writeUserCreatedAudit` on the same client (signature changed to `db` = pool or client, drop `.catch` so it no longer swallows errors) and then `COMMIT`; an audit failure triggers `ROLLBACK`. **Update** (**landed this round**): `updateUser` opens its own client, `BEGIN` → `SELECT … FOR UPDATE` (row lock, concurrent PATCHes serialize, `from` no longer goes stale) → UPDATE → `writeAuditOrThrow` (strict write, no swallowing) → `COMMIT`, any step failing `ROLLBACK`s and throws; `admin.user_last_admin_confirmed` is same-transaction and equally strict. |
| **Class 2′ delete user (business and audit in one transaction, A4 four-round review archived)** | `deleteUser` (`DELETE /api/admin/users/:id`) | business write and audit are **in the same** client transaction: `BEGIN` → `SELECT … FOR UPDATE` (row lock) + the trailing admin's `pg_advisory_xact_lock` → `enqueueOffboarding(client)` (the `fde_offboarding` row commits with this `COMMIT`) → disable / revoke sessions / revoke tokens / revoke grants → **write the audit within each branch using `writeAuditOrThrow` (the offboarding branch writes only `admin.user_offboarding_started`, the non-offboarding branch writes only `admin.user_disabled`) → `COMMIT`**. Any step failing (including the audit INSERT) triggers `ROLLBACK` and throws ⇒ the user is still active, no more "disabled while the ledger is missing" (the old way was `recordAdminAudit` after `COMMIT` swallowing errors, **changed this round**). Real-database proof in `audit-user-writes-real-db.test.js`: `ALTER TABLE audit_log ADD CONSTRAINT … CHECK (action <> 'admin.user_disabled')` makes the audit inevitably fail ⇒ `deleteUser` throws and `status` stays `active`. |
| **Class 3 remote gateway (cannot be same-transaction)** | llm providers / models / block-unblock / budget | remote succeeded → one local audit row. **On failure retry once; if it still fails, log `log.error('audit_write_failed', {action, target})` and still return success** (the remote has already taken effect, it cannot be rolled back). This is the **only** class allowed to have "taken effect while the ledger may be missing", and it must keep an error-level log, no more silent `.catch(() => {})` |

**Why class 3 is not fail-closed**: the gateway-side change has already taken effect; returning 500 would make the admin think it did not change and retry repeatedly (the provider-name unique constraint would collide).
Making "the ledger may be missing" **observable** (an error log + the §6 coverage gate + a periodic reconciliation against the zero-rows-in-production fact) is more honest than pretending atomicity.

**Why class 2 must be same-transaction (#986 slice A3 already fixed it)**: in the old implementation `admin.user_created` was written only **after** COMMIT, and `writeUserCreatedAudit`
itself had a `.catch(() => {})` — **account created while the ledger is missing**, exactly the disease #698 had already fixed on settings but that the user class missed at the time.
Now: the audit is moved before `COMMIT`, the swallowing removed ⇒ an audit INSERT failure rolls back the user INSERT together via `ROLLBACK`, the user does not exist.
Real-database proof in `portal/test/audit-user-writes-real-db.test.js` (using `ALTER TABLE audit_log ADD CONSTRAINT … CHECK` to make the audit inevitably fail).

**Why updating a user must also be same-transaction (fixed this round)**: the old `updateUser` was **not in a transaction at all** — SELECT, UPDATE, and the audit were each an independent `pool.query`,
with no `BEGIN`/`COMMIT` in between, and the audit went through `recordAdminAudit`'s `.catch(() => {})` ⇒ **change succeeded while the ledger is missing**; and under concurrent PATCH, if someone changed it between SELECT and UPDATE
the `from` in `changes` would go stale (even `from === to` would filter a real change into nothing recorded). This document and the marker in `http.js` once claimed "user create/
update/delete are also same-transaction now" — for **update** that was false at the time. Now: `updateUser` opens its own `client`, `BEGIN` → `SELECT … FOR UPDATE` (row-lock serialization) → UPDATE
→ `writeAuditOrThrow` (strict write, no swallowing) → `COMMIT`, on failure `ROLLBACK` and throw. Real-database proof: in `audit-user-writes-real-db.test.js` making
the audit INSERT of `admin.user_updated` inevitably fail ⇒ `updateUser` throws and `mail_otp_enabled` stays at its old value (on a real database "update" really does roll back with `ROLLBACK`).

**The last-active-admin invariant and the advisory lock's coverage (A4 four-round review status statement, not fixed by this ticket)**: `updateUser` (demote/disable) and
`deleteUser` (disable) share the same global transaction-level `pg_advisory_xact_lock` (`LAST_ADMIN_LOCK_KEY=74452313` in `admin.js`), serializing writes "that would make the
active admin set smaller", combined with the in-lock count `last_admin` guardrail, to guarantee "keep at least one active admin" is not zeroed out concurrently by these two admin-console paths.
**But this lock currently covers only these two paths**: `provisioner.js` (auto-provision/reconcile writes `users.status`/`role`), `git-credential.js`
(resetting a credential may disable/demote the target), `offboarding.js` (the offboarding flow sets the user non-active) — these three automatic paths can equally move a user out of the active admin
set, yet **do not yet take this lock** — across paths the set can still be zeroed out concurrently. This ticket only records the gap and does not wire these three into the lock; **onboarding is carried by issue #1001** (who has not
been onboarded yet: provisioner / git-credential / offboarding). Until then, the sentence "the whole platform upholds the last admin" does not hold.

---

## 6. Coverage gate (mechanically decidable, allowed)

`scripts/check-audit-coverage.mjs`, wired into `npm test`:

1. **Route coverage**: parse the `pathname`/`pathname.match` branches in `portal/src/http.js` under the `/api/admin` prefix for
   `POST|PUT|PATCH|DELETE`; each branch block must contain one of `audit(` / `record*Audit(` / `writeUserCreatedAudit(`
   or a line `// audit: none — <reason>`. A zero hit ⇒ fail and print the block's first line number.
2. **Action registration**: see the anti-drift test in §3 (the second check of the same script).
3. **Does not check text semantics**: this gate only checks "does this block call an audit function" and "is this name in the registry" — it does not guess whether an action name is well-chosen.

The consistency problem of `admin GET` in production (the last three lines of §1.3) is handled by the registry's `readAudit: 'required'` field + a third check of the same script:
a GET branch under `/api/admin` that the registry marks required but that does not write an audit ⇒ fail; marking `not_required` must state the reason in the registry
(field `why: string`).

**Gate boundary (fifth-round review suggestion, landed)**: when a block is marked `read-only` (or `not_required`) but its block span contains a **write-method-name signal** (such as
`recordFailure(`, a function call matched by a write verb) **but no genuine persistent-write signal** (`INSERT`/`UPDATE`/`DELETE`/`audit(`, etc.), the
gate **does not report failure; instead it emits a `⚠` warn and passes after human review** (exit code still 0). The reason: the admin console has several GET branches that call in-memory
`recordFailure(` (rate-limit counting) and other write-shaped methods that do not land in the database ⇒ they are not audit holes; a hard error would false-positive, while silence would miss a real hole, so the compromise is a
warn: it neither blocks green nor hides the suspicious block from human eyes.

---

## 7. Retention and indexes

- **Retention: permanent** (spec §14 / `model.md:1344`; the compliance rule "audit for at least 10 years" `fde-platform.md:359`).
  Production has 4 thousand rows, growing ~10 rows/day ⇒ **this ticket introduces no reaper** and no partitioning. Criterion: when cleanup is truly needed, first let
  `pg_total_relation_size('audit_log')` and the daily growth slope speak (do not pre-empt).
- **Indexes** (migration `0052-audit-indexes.sql`): `CREATE INDEX audit_log_action_ts_idx ON audit_log (action text_pattern_ops)`
  — only then does `action LIKE 'admin.%'` work (under the default collation a btree on `text` does not serve a prefix LIKE);
  `audit_log_target_ts_idx ON audit_log (target text_pattern_ops)` serves the §4.1 `target` filter. Both are **single-column**: they serve only prefix/equality filters, **sorting does not rely on this index** (the read side uses `ORDER BY a.id DESC`; a prefix range scan cannot produce a global id order, so there is no `ts DESC` second column).
- `details` gets no GIN index: no one queries by details in production, adding one is pure write amplification.

---

## 8. Explicitly not done list (and why)

| Explicitly not done | Why |
|---|---|
| **Outbound alerting** for audit rows (email/webhook/macro) | **User ruling 2026-12-01: explicitly not done**. The "+ alerting" of spec §7.1 is no longer cashed in as an outbound channel: first get the ledger complete and queryable (login success and failure are both on the ledger); paging people is discussed separately |
| **Tamper resistance** for audit rows (hash chain / append-only privileges / WORM) | Answering "who holds DB write privilege" comes first — anyone with write privilege can edit the ledger, and a hash chain cannot stop that person from rewriting the chain. Doing it for real first requires a privilege model to land; it belongs to a separate ticket |
| **Downsampling** the `forward_auth` rows | The spec explicitly requires a write on every decision; downsampling would break "who looked at which port, when" |
| **Desensitized replay** of audit rows (echoing the full old value) | The current convention is "record the shape, not the value" (passwords/keys/tickets); echoing the old value would flip that red line back |
| A second table named "admin console operation log" | One fact, one source (the implementer hard constraint in `principles.md`): `audit_log` is that table; what is missing is coverage, not a table |

---

## 9. 分期与判据

| 片 | 内容 | 判据（可跑） |
|---|---|---|
| **A（先做）** | `portal/shared/audit-actions.js` + 6 类漏掉的写侧补洞（§1.3 加粗行）+ `changes` 新旧值口径 + 类 2 改同事务 + 类 3 的 error 日志 | ① `node --test portal/test/audit-coverage-writes.test.js` 绿：每类一个用例，断言「调用 → `audit_log` 多恰好一行、action/target/details 键形状对」；② 防漂用例绿（§3）；③ 建用户失败注入：审计 INSERT 失败 ⇒ 用户不存在（同事务） |
| **A2** | §1.3 剩余两类：llm providers / models / `block|unblock` / `fdes/:n/llm/budget`（**类 3**：远端已生效 ⇒ best-effort + retry 1 + `log.error`，不静默）；`admin.user_updated` 的 `changes{from,to}`（口令/密钥类只记 `{changed:true}`）+ 建用户审计移进 `COMMIT` 前 | ① `portal/test/audit-llm-writes.test.js` 绿（9 个动作 + 凭据明文不入账 + 「审计失败不抛且重试一次」）；② `admin.user_updated` 的 `details.changes` 能读出「开关从 false 变 true」；③ 建用户时让审计 INSERT 失败 ⇒ 用户不存在 |
| **A3（已落地）** | 从 A2 拆出的用户类两块：`admin.user_updated` 的 `details` 从 `{fields}` 改 `{changes:{from,to}}`（无凭据列⇒`sensitive` 空但保留参数位；`audit-actions.js` 的 `fields` 同步 `['fields']`→`['changes']`）+ 建用户审计移进 `COMMIT` 前且 `writeUserCreatedAudit` 去吞错（签名 `pool`→`db`） | ① `admin.test.js`：`updateUser` 断言 `changes.mail_otp_enabled={from:false,to:true}`、未改字段不出现、`details` 无 `fields` 键；② 建用户审计 INSERT 失败 ⇒ 用户未落库（假池事务桩验 `ROLLBACK`）；③ 真库腿 `audit-user-writes-real-db.test.js`：`updateUser` 改 `mail_otp_enabled` ⇒ 真库 `changes` 是 `{from:false,to:true}`；建用户时 `ALTER TABLE audit_log ADD CONSTRAINT` 让审计必失败 ⇒ 用户行不存在（无 `TEST_DATABASE_URL` 整文件 skip） |
| **B（已落地）** | 读面 §4（`target` 筛、`actions` 端点、CSV 导出、前端改服务端筛 + label + fields） | ① `node --test portal/test/audit-view-964.test.js` 扩格（新增 T1..Tn 覆盖 target/export/actions）；② `npm run check:frontend` 绿；③ 真机：管理台改一次 runtime setting → 审计页按 `target` 与 `action` 各筛出这一条 |
| **C（已落地：覆盖闸 + 迁移 `0052-audit-indexes.sql` 的 `audit_log_target_ts_idx`）** | §6 覆盖闸 + §7 迁移与索引 | ① `node scripts/check-audit-coverage.mjs` 在当前树 exit 0；② 故意删掉一处 `audit(` ⇒ 它 exit≠0 并点名块行号（变异验证由主 agent 做）；③ `psql -f` 迁移在空库可执行 |
| **D（已落地，PR #992）** | §2 第四类缺口：登录失败审计。**实际收敲成 4 类 + 1 变体**：`invalid_credentials`（口令错 / 用户不存在 / 账号停用，**三者同形、审计里不许区分**——区分就是向未认证者泄漏「这个账号存在」）/ `totp_invalid` / `totp_replay` / `email_code_invalid` / `rate_limited`。**`pending_expired` 不记**：用户离开页面 >2 分钟的常态，不是凭据失败，记了只会淹掉真信号。防刷：同一 `login+IP` 10 分钟窗口内只记第 1 次、自上次入账再满 10 次、以及距上次 ≥ 60s；被合并的条数累计进 `suppressed_count`；表有界 5000。`details = {reason, suppressed_count}`（原草图的 `method?` 作废：失败侧无会话、无 method）。写账 best-effort，**审计写失败不许把 401 变 500** | `portal/test/login-audit.test.js`：四个 reason 各一条 / 连打 20 次 ⇒ **恰好 2 条**（第 1 次 + 第 11 次，第二条 `suppressed_count=9`）/ 成功清零 / 不同 IP 不互相去重 / 红线（details 不含口令码）/ 有界 / HTTP 级口令错 ⇒ 401 且多一行 |

**顺序理由**：A 让「谁打开了开关」有账；B 让账能查；C 防止下次又漏；D 补登录失败（用户 2026-12-01 点名）。
**原片 D（外发告警）已按用户裁决删除**，不再排期。

---

## 10. 决策记录（2026-12-01 用户裁决，已定）

1. **审计范围 = 变更 + 读他人私域内容**。用户原话：「只记录变更 + 读了他人私域内容」。
   ⇒ 聚合列表读**不记**（§2）；§5 类 3 的远端网关类仍要记（它是变更，不是「LLM 调用日志」），
   写失败按 best-effort + error 日志（fail-closed 会造出「报错与事实相反」，见 §5）。
2. **不做外发告警**（用户原话：「告警没必要吧」）。§8 已改；片 D 换成登录失败审计。
3. **登录成功与失败都要记**（用户原话：「记录一下 admin 啥时候登录的是有必要的，包括登录失败」）。
   现状：成功已记（1531 行），**失败一条都没有** ⇒ 新片 D（§9）。
