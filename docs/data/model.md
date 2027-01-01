# Data model specification (model.md)

> **Language:** English · [简体中文](model.zh.md)

> Status: **contract baseline (blocks P1)**
> Basis: [`../design/fde-platform.md`](../design/fde-platform.md) §8/§9/§10 (the spec, referred to below as "Spec §x"), [`../design/principles.md`](../design/principles.md) (principles), [`../design/runner-integration.md`](../design/runner-integration.md) (runner integration design: internal endpoints / leases / idempotency keys, referred to below as "runner-integration §x"), [`../env.md`](../env.md) (environment facts, referred to below as "env §x").
>
> **Write-side general principle (decision-maker 2026-09, issue #3 comment, D1'/D2')**: **only portal writes Postgres business data**; containers (agentd/worker) hold no DB credentials and do not connect to the DB directly; all run-side writes are persisted through portal's internal API (portal.md §9). Every table's "who writes" below follows this rule.
> Companion: the executable DDL lives in [`schema.sql`](schema.sql) (`psql -f` runs against an empty database, verified in practice); the API-layer field conventions align with [`../api/portal.md`](../api/portal.md) (referred to below as "portal.md §x").
>
> **This document only fills in contract details, it does not redesign**: Spec §9.1 gives table names + a field sketch, and this document together with schema.sql turns it into an executable model. When it conflicts with the spec, the spec prevails and an issue is filed.

---

## 0. Overview

Environment facts (env.md): the DB is a standalone `station-db` container, **postgres:16** (env §10), reachable only within the `backend` network (H-B: `control` has been removed), not published to the host (env §5), with data directory `/docker/fde-station/db/` (env §6).

DDL global conventions (also noted in the schema.sql header):

| Convention | Value | Rationale |
|---|---|---|
| Enum | `text` + `CHECK` (no ENUM type) | additive evolution needs no `ALTER TYPE`; isomorphic to the upstream additive principle in Spec §13.2-3 |
| Time | always `timestamptz` | multi-client / cross-timezone; dashboard aggregation in Spec §14 depends on it |
| Primary key | `uuid` + `gen_random_uuid()` (built into PG13+) | no coordination needed for multi-node / offline generation; **exception: `runs.id` has no default value, portal must explicitly generate the UUID and push it to the container** (Spec §9.3-3: runId uses a UUID, deriving it from cwd is forbidden) |
| Recyclable uniqueness | partial unique index (`WHERE state <> 'released'` etc.) | historical rows do not block reuse, active rows stay unique (port reuse, project rebuild) |

Table group overview (writer / reader see each table's entry; the "no mixing" boundary see §3):

| Group | Tables | Source |
|---|---|---|
| Accounts and auth | `users` / `login_sessions` / `login_pending` / `login_email_codes` (migration 0026, email verification codes) / `api_tokens` / `preview_grants` (preview credentials) | Spec §7 / portal.md §2.2/§2.3a/§2.7 / issue #449 |
| Mail channel config | `mail_settings` (migration 0026, single row) | issue #449 (SMTP parameters stored in the DB, maintained via the admin console) |
| Containers and projects | `containers` / `projects` | Spec §4 / §7.2 |
| Sessions and conversations | `chat_sessions` / `runs` / `messages` / `queued_inputs` (migration 0024) / `session_coach` (migration 0051) / `subagent_run_notifications` (migration `0073`) | Spec §9.1 / issue #370 / issue #974 (coach state in a separate optional table) / issue #1303 T10 (background subagent terminal-state outbox) |
| End-of-day light (git light) | `git_light_snapshots` (migration `0071`) | issue #1274, decision D9 plan B (the light's **facts**, measured inside the container; portal.md §9.12b) |
| Write idempotency | `idempotency_keys` | portal.md §1.4 (implemented this round; provided **only** by incremental migration 0001, the baseline does not include this table) |
| Port allocation and routing | `port_allocations` / `route_outbox` / `route_revisions` | Spec §8 / topology.md §5/§8 |
| Engine persistence | `transcript_rounds` / `transcript_recovery_rows` / `run_events` (~~snapshot table~~ retired via #640 by migration `0041`) | Spec §9.2/§9.3 |
| Tools and approvals | `tool_calls` / `tool_outputs` / `judge_decisions` / `approvals` / `artifacts` | Spec §9.1 / topology.md §9 |
| Usage and audit | `usage_ledger` / `audit_log` | Spec §11.4 / §14 |
| Task queue | `run_queue` (includes lease fields) | runner-integration §4.2/§6 (pull model, claim long-polling) |
| Network and IPAM | `fde_networks` | topology.md §3 (H-B D-10) |
| LLM config | `fde_llm_bindings` (the model catalog and upstream credentials belong to LiteLLM; the old `llm_providers` / `llm_models` were renamed to `_retired` in migration 0010, **and dropped by migration 0032** — these two tables no longer exist in the database, and the old catalog can only be recovered from a dump) | issue #117 phase 2 / #503 |
| Git host config | `git_hosts` / `fde_git_accounts` (migration 0011) | issue #118 (multiple Git hosts, choosing mint-on-behalf or per-FDE credentials based on host capability) |
| User offboarding | `fde_offboarding` (migration 0013) | Spec §7.3 / issue #110 |
| User-space materialization | `materialize_outbox` / `materialize_revisions` | user-space.md §7.1 (A7 finalized) |
| Event platform (macros) | `macro_templates` / `macro_assignments` / `macro_runs` (migration 0035) | issue #524 (W1 data layer) / 09-observability.md §7 / 07-surfaces-and-panel.md §2.3 |
| Application shelf (registry, docs, workflow, port claims) | `applications` / `application_docs` / `application_doc_revisions` / `application_transitions` / `application_releases` / `application_issues` / `application_port_claims` (migration `0081`) | issue #1244 slice 2 / application-shelf.md §2.2–§3.4 |
| Platform event inbox | `platform_events` (migration `0081`) | issue #1244 slice 2 / application-shelf.md §3.6 |
| Migration ledger | `schema_migrations` | deploy-contract.md §3 (A6 finalized) |

---

## 1. Table reference

### 1.1 `users` — users (the landing point of the dual-channel scheme in Spec §7.1)

| Key field | Semantics |
|---|---|
| `login` | Login name. **The database keeps the original case as typed** (display fidelity); uniqueness is **case-insensitive** (#1011): the carrier is the expression unique index `users_login_lower_ux` (built on `lower(login)`, incremental migration `0053`); `users_login_key` in the baseline `docs/data/schema.sql` (the verbatim-column unique constraint) is a **frozen artifact**, after being `DROP CONSTRAINT`d by 0053 it is **not written back** to the baseline.  All lookups by name go through the SQL side `lower(login) = lower($1)` (normalization has only one implementation in PG). **Charset** (issue #1295, migration `0072`): the CHECK constraint `users_login_charset_ck` allows only ASCII letters/digits plus `.` `_` `-` `@` `+`, starting with a letter or digit (`login` may be an email address) — the same rule as `admin.LOGIN_CHARSET_RE` on the app side; 0072 fails closed if any existing login violates it (raises and names the rows, never renames accounts). Restricting to ASCII also means PG's `lower()` and JS's `toLowerCase()` agree on every legal login (they differ on 4 non-ASCII uppercase letters, `İ` being the classic one) |
| `email` | Email. Also **stored verbatim**, uniqueness **case-insensitive**: the carrier is the expression unique index `users_email_lower_ux` (built on `lower(email)`, migration `0053`); the baseline's `users_email_key` is frozen and not written back. "Different people sharing the same email" is still **not allowed** (uniqueness is kept, it just becomes case-insensitive); a `NULL` `email` **may have many rows** (Postgres unique constraints / unique indexes ignore `NULL`, this is already the case, 0053 does not change it) |
| `role_id` | uuid → `roles (id)` (`NOT NULL`, migration `0064`, issue #1237 slice 1): a user holds **exactly one role**. It replaced the old `users.role` enum column —— migration `0064` backfills `role_id` (`'admin'` → the `admin` role row, everything else → the `fde` role row, the conservative direction so no historical dirty value ever becomes an admin), `SET NOT NULL`, then `DROP COLUMN role`. **Code no longer judges by a role name**: "administrator" is `roles.is_admin` (see §1.51 `roles`). **Locally assigned by the platform** (admin console / `bootstrap-admin`); OIDC only authenticates and does not sync from the claim (ruling 2026-11-30, Spec §7.1) |
| `fde_name` | FDE identifier = the `<name>` of the container name `fde-<name>`, and the first segment of the preview domain; `NULL` when no container exists. Unique across the whole table |
| `auth_source` / `oidc_sub` | `local` / `oidc`; OIDC JIT provisioning keys off `email` + `oidc_sub` (Spec §7.1). P1 is always `local` (portal.md §2.1) |
| `password_hash` / `totp_secret` | Local accounts: argon2id hash + **mandatory TOTP** (Spec §7.1); the TOTP seed is delivered only via bootstrap, not through the public API (portal.md §2.1) |
| `last_totp_step` | TOTP single-code replay prevention (portal.md §2.9.4): the time step of the most recent successful verification (`bigint`, `floor(unix_seconds/30)`); the same code within the same time window (step ≤ the recorded value) is rejected, and a successful verification advances it atomically |
| `status` / `disabled_at` | `active` / `disabled` / `awaiting_credential`. A per-FDE PAT host is temporarily `awaiting_credential` after onboarding; it returns to `active` once the corresponding Git credential is written successfully; offboarding disables it (Spec §7.3) |
| `mail_otp_enabled` | per-user "email verification code" toggle (migration `0028`, `NOT NULL DEFAULT false`). **Defaults to false**: turning on the global mail channel no longer automatically requires everyone to use email codes; an admin must turn it on user by user (portal.md §2.2). Only `PATCH /api/admin/users/:id` can change it (§12) |
| `file_upload_enabled` | per-user "file upload" toggle (migration `0029`, `NOT NULL DEFAULT false`, issue #472). **Defaults to false** with **zero backfill**: uploading is a capability that writes to the user's disk, under the same rule as TOTP / email verification codes, turned on explicitly by an admin in the admin console Edit → Security. Who can change it: only `PATCH /api/admin/users/:id` (`createUser` does not accept this input, onboarding is always false); **re-onboarding (reactivating a same-named disabled row) explicitly zeroes it** ⇒ it does not inherit the permissions of the previous term. Consumers: the 403 gate on the upload endpoint (slice B) and the user DTO delivery (portal.md §2.6); hiding in the UI is not the gate, the server is |
| `last_activity_at` | The time this user last **spoke in person** = the instant they hit send (migration `0031`, `timestamptz`, issue #497 plan A3). **Nullable with no default**: a freshly onboarded account and one that has never spoken are simply `NULL` (you cannot use `now()` as activity). **There are only two write points** (do not add a third): `sessions.js#postMessage` (the site's only send path; both direct sends and queued delivery go through it) and `queued-inputs.js#enqueueQueuedInput` (the instant one presses enter during a run is activity). What does **not** count as activity: the agent running (the run lifecycle and its terminal states), page reload / reopen, session rename and archiving, preview access, programmatic tokens (`api_tokens`), and **login itself** ⇒ it **is allowed to be older than `last_login_at`** (logged in but never said a word): two independent timelines, and you **must not** opportunistically write it on the login path. The one-time backfill only touches rows where `last_activity_at IS NULL` (take the `MAX(created_at)` of `role='user' AND synthetic=false` rows in `messages`, join `chat_sessions` to get `user_id`); after backfill, accounts with no user message stay `NULL`, not faked with `last_login_at`/`created_at`. **No index** (it is only a return column, not used for filtering/sorting, same convention as `last_login_at`). **Re-onboarding (reactivating a same-named `disabled` row) does not clear this column** — the **opposite** of the explicit zeroing of `file_upload_enabled` in the row above: permissions are zeroed because permissions do not inherit across terms, whereas this column is a **fact**, and a fact does not need to be erased (that history really happened). Consumers: the admin-console user DTO (`admin.js#safeUser` / `listUsers`, portal.md §12; the §2.6 DTO of `GET /api/me` and the two login endpoints **do not carry** this column) and the admin-console user list, column 8 (main row = last activity, sub-line small text = `Logged in …`, empty rendered as "never active" rather than "today") |
| `must_change_password` | boolean `NOT NULL DEFAULT false` (migration `0021`, issue #614): true ⇒ a restricted session (`RESTRICTED_SESSION_ALLOWLIST`) allows only a very few routes such as changing the password; after `POST /api/me/password` succeeds it is cleared back to false. **Creating a new user and an admin resetting a password set it to true**, forcing the person to change the password on first login; `bootstrap-admin` does not set it (takes the default false) |
| `totp_login_enabled` | boolean `NOT NULL DEFAULT true` (migration `0030`, issue #500): whether per-user login enables the TOTP second step. Kept **separate** from `totp_enabled` (= a secret is bound) — "bound" ≠ "used at login", turning off login **does not clear `totp_secret`** (re-enabling restores it) |
| `password_login_enabled` | boolean `NOT NULL DEFAULT true` (migration `0063`, issue #1214): whether the passphrase is one of this account's login authentication methods. One of the **three independently tickable, conjunctive** switches (`password_login_enabled` / `mail_otp_enabled` / `totp_login_enabled`, portal.md §2.2) —— every ticked item must pass. `false` = **passwordless login**: the passphrase is not asked for at all (precondition: at least one of the other two is ticked and workable right now). Existing accounts are not migrated: the default `true` keeps them byte-for-byte as before. Only `PATCH /api/admin/users/:id` can change it (§12); `reset-password` sets it back to `true` |
| `auth_policy_epoch` | bigint `NOT NULL DEFAULT 0` (migration `0063`, issue #1214): per-account **login-policy version number**, isomorphic to `auth_epoch` in shape but a different thing. It is bumped by 1 in the same transaction whenever the **effective factor set** changes (the member set differs, or the mailbox identity changes while `email_code` is effective on **either** side —— #1219 part 3a-2: before/after are each computed with the very same pure function `requiredFactors(...)` as the login side and compared by content; writing a same value back or touching only unrelated fields leaves the set unchanged ⇒ no bump), and by `resetUserPassword` (which also sets `password_login_enabled = true`). **TOTP enrollment / reset bump it too** (same-statement bare push inside the `enrollUserTotp` / `resetUserTotp` UPDATE), and they do so **unconditionally as a conservative bump** —— changing `totp_secret` may add/remove `totp` from the effective factor set, and that SQL does not look at this row's `totp_login_enabled`; without the bump a password-only pass-through login that had already computed the old `required` would still be able to mint a session. It does **not** bump `auth_epoch` and does **not** revoke issued sessions —— all it does is make an in-flight `login_pending` whose carried value (`login_pending.auth_policy_epoch`) no longer matches fail at its next step with `401 pending_expired`, so a mid-login switch change cannot be bypassed |
| `internet_access_enabled` | boolean `NOT NULL DEFAULT true` (migration `0060`, issue #1163): per-user "internet access" toggle. `true` = this user may reach the external network (= **today's behaviour**), `false` = intranet only — **enforcement is implemented**: the portal reconciler renders `rules.v4` and the host `deploy/firewall/` systemd unit applies it on this user's FDE subnet (provided the host has installed that unit; see `deploy/firewall/README.md`); flipping a user to restricted drops their existing outbound connections immediately. **Default `true` ⇒ zero behaviour change and zero backfill** (existing rows get `true` from the DEFAULT, migration `0060` writes no `UPDATE`). Who can change it: only `PATCH /api/admin/users/:id`; `createUser` does **not** accept this input (new accounts take the DEFAULT), and **re-onboarding (reactivating a same-named `disabled` row) explicitly sets it back to `true`** — permissions do not carry over across terms, the bit returns to its default (same reasoning as the explicit zeroing of `file_upload_enabled`, opposite direction because this default is `true`). Consumers: the admin-console user DTO (`admin.js#safeUser`, portal.md §2.6 / §12) and the host firewall rules the portal reconciler generates from this bit |
| `locale` | per-user account-level language preference (migration `0048` adds the `VARCHAR(8)` column; **since migration `0058` it is `NOT NULL DEFAULT 'zh-CN'`**, issue #828 P1): `0058` backfills the existing `NULL` rows to `'zh-CN'` and sets the column `NOT NULL` ⇒ **the "not set" / "follow the browser" state no longer exists in the DB**; only two values are accepted: `zh-CN` / `en`. **The value domain writes no DB CHECK** (layering same as `0036`/`0046`: were it written into a CHECK, the criterion "an illegal DB value ⇒ the read side normalizes to null" would never be reachable on a real machine); normalization is delegated to the write-side allowlist `db.js#normalizeUserLocale` (`en-US`/`en-GB`→`en`, `zh`/`zh-Hans`/`zh_CN`→`zh-CN`; `null` / empty string / non-string are **rejected** with `{ok:false}`). Priority (frontend and backend in the same order): account value > cookie > localStorage > browser language > `zh-CN` — since `0058` the account value is required, and the later rungs remain only as the UI-language cookie/localStorage fallback. Who can change it: the person via `PATCH /api/me/locale`, or an admin via `PATCH /api/admin/users/:id` (`createUser` does not accept this input; new users take the column DEFAULT `'zh-CN'`). **The server does not query the DB to decide the language** (the DB is the cross-device truth, the cookie is a per-request carrier; after login the frontend feeds the former into the latter). Consumers: the login response and the user DTO of `GET /api/me` carry `locale` (`'zh-CN'` \| `'en'`; the DTO passes the raw column value `row.locale ?? null` through without normalizing — the column has no DB CHECK, so a hand-written dirty value shows up verbatim; in P2 the frontend drops it into a cookie accordingly; portal.md §2.6) |
| `auth_epoch` | bigint `NOT NULL DEFAULT 0` (migrations `0055` + `0056`, issues #1082 / #1087): per-account **authentication version number**. **Every** password-changing path bumps it (`auth_epoch = auth_epoch + 1`) **inside the same transaction that swaps `password_hash`, and invalidates every unconsumed `login_pending` row of that account** — the three paths are `passwordReset.completePasswordReset` (§2.3c self-service reset), `admin.resetUserPassword` (§12 admin reset) and `admin.changeOwnPassword` (§2.6a self-service change); the shared helper is `auth.bumpAuthEpoch(client, userId)`. Before #1087 only the self-service reset bumped, so an attacker's half-finished login (pending already minted, second factor not done) could still exchange a session after an admin reset a compromised account. The epoch is captured **at the instant the credential is verified** — the password step reads it back from the same `authenticate` row, the two-factor steps carry it in `login_pending.auth_epoch` and get it back from `consumePendingToken` — and `createSession` writes the session row with a conditional `INSERT … SELECT … WHERE u.auth_epoch = $n` that also stores that value into `login_sessions.auth_epoch`. If a reset bumps the epoch anywhere in the window after the credential check (the three login awaits — verify / consume / createSession — are **not** one transaction, so the reset's `UPDATE login_pending SET used_at WHERE used_at IS NULL` misses an already-consumed pending and cannot touch a pending that does not exist yet), the INSERT matches 0 rows and `createSession` returns `null` ⇒ the login path answers 401 with **no session cookie**, instead of minting a session out of a stale credential proof. Reading a session is gated too (`findSessionUser` compares `s.auth_epoch = u.auth_epoch`): that is the defence against **write skew** — under READ COMMITTED the INSERT can take its snapshot before the reset commits (so it sees the old epoch and inserts) while the reset's `UPDATE login_sessions … WHERE revoked_at IS NULL` cannot see the uncommitted row, leaving a session that outlives the reset; the read-time comparison turns it into a 401. The read-time check does **not** replace the insert-time condition (the first gate handles the ordinary race, the second handles the skew). Chosen **over a row lock**, which would put a lock on the login hot path and serialize concurrent logins for one account. `0` = never reset (the DEFAULT for existing rows, so existing accounts are unaffected). |
| `supervisor_id` | uuid, nullable, **self-referencing FK `REFERENCES users (id) ON DELETE RESTRICT` with `CHECK (supervisor_id IS NULL OR supervisor_id <> id)`** (migration `0081`, application-shelf §3.2): the direct parent of this account (the supervisor-tree edge used by the supervisor tab and the approval routing). `NULL` = **no supervisor** — for the built-in admin that is a convention, **not** a stored "root" flag or a role, and the column has no default. Only the **direct** reports are ever computed (`WHERE supervisor_id = me`); there is no recursive closure (a multi-level tree is not traversed in SQL). `ON DELETE RESTRICT` is deliberate: deleting / offboarding an account first requires **explicitly re-parenting its reports** (the DB refuses a silent orphaning). Cycle detection beyond the self-loop (length ≥ 2) lives **application-side** — the DB only pins the cheap mechanically-decidable shape. Read path: `GET /api/me/reports`-style listing (slice 4+); **no consumer yet at slice 2** (the migration lands the column, the UI/workflow is a later slice). Backed by the partial index `users_supervisor_idx (supervisor_id) WHERE supervisor_id IS NOT NULL` (NULL rows stay out of the index). |
| `account_type` | text `NOT NULL DEFAULT 'human'` with `CHECK (account_type IN ('human', 'service'))` (migration `0081`, application-shelf §3.5): **what kind of principal** the row is — a person who logs in and can approve / hold a supervisor edge, or a service account (a runner / automation identity). The DEFAULT means **every existing row is `human` with zero backfill** (the migration writes no `UPDATE`). It carries only principal **category** (login eligibility, supervisor/approver eligibility, org pickers, audit role semantics); **container presence stays orthogonal** (`containers` / `fde_name` — a service account may still own an FDE container, a human may have none). **Immutable after creation** — decided at account-creation time, no conversion path, so the immutability rule is application-side (no DB trigger, no update route); **two values only**, a third category was explicitly rejected. Consumers arrive with the application-shelf slices (approver qualification, org selection); **nothing reads it at slice 2**. |

**State machine**: a normal account `active → disabled`; Git onboarding `active → awaiting_credential → active` (the PAT for the specified host must be written); offboarding can move from any state to `disabled`.
Producers: onboarding workflow / Git credential management / reconciliation tasks; consumers: login, forward-auth, container scheduling (only `active` may run).

### 1.2 `login_sessions` — login sessions

Cookie tokens are stored as a **hash** (`token_hash` is unique) and can be revoked individually (`revoked_at`) — offboarding's "invalidate login sessions" depends on this property (Spec §7.3; portal.md §2.5). 7-day rolling renewal: `expires_at` is refreshed on every active request.

| Key field | Semantics |
|---|---|
| `auth_epoch` | bigint `NOT NULL DEFAULT 0` (migration `0056`, issue #1087): the authentication version number **this session was minted under**, written by `createSession` in the same statement as the conditional insert. `findSessionUser` requires `s.auth_epoch = u.auth_epoch` on every request, so a session that slipped through a write-skipped password reset (its INSERT took a snapshot older than the reset's commit, so the reset's revocation UPDATE could not see it) is answered with a 401 instead of living on. Sessions minted by the legacy `createSession` branch (no `expectedAuthEpoch`) store the account's **current** value — writing a hard `0` there would lock out accounts that never reset anything. `admin.changeOwnPassword` re-signs the **current** session by moving its row to the new epoch inside the same transaction (that is how portal.md §2.6a keeps "current session survives a self-service password change") |

### 1.3 `api_tokens` — programmatic access tokens

For non-browser clients (scripts / agent / long-lived runner; portal.md §2.13). **Current state (after #736 landed)**: the database stores only the hex of `sha256(plaintext)` (same convention as the session's `token_hash`, `portal/src/auth.js`); the plaintext = `st_` + base64url(32 random bytes), and **appears only once, in the issuance response**. The authentication seam is `Authorization: Bearer <plaintext>`. `scopes` is `text[]` but **is always empty this iteration** (issuance supports only an empty array; giving a non-empty value ⇒ `400 scopes_unsupported`); the array column is reserved for the future, not a capability that has been implemented. **No expiration is set**: the table has no `expires_at` (no column is added this iteration), **relying on revocation** (`revoked_at`). **No `created_by` column**: "who issued it" is recorded only in the audit log (`auth.token_created`). `UNIQUE(user_id, name)` eases management by name — **it has since been replaced by a partial unique index that constrains only `kind='agent_api'`** (container tokens with a `NULL` name do not collide; see the credential-unification paragraph below and §1.3), so within `agent_api` **revocation does not delete the row**, and the name is not released either (re-issuing the same name ⇒ `409 token_name_taken`). `last_used_at` is written with a throttled conditional UPDATE only when "never used, or more than 5 minutes since the last use". ⚠️ **`id` is a `uuid` (default `gen_random_uuid()`)**, deviating from the global §3.4 convention "primary keys are uniformly string-prefixed" — the reason is that `api_tokens` was created before that convention (baseline `docs/data/schema.sql:128`); this ticket does not touch the PK. **Credential unification (issue #1324; migration `0074-api-tokens-kind.sql`, slices 0a #1339 + 0b #1340 — implemented)**: `kind` with CHECK `('container','agent_api')` and `container_id` (`kind='container'` ⇒ NOT NULL, `REFERENCES containers(id)` default `NO ACTION`; `agent_api` ⇒ NULL); `name` is **nullable** (container tokens have no name) and `UNIQUE(user_id, name)` is a **partial unique index for `kind='agent_api'`**; `scopes` kept unused (not dropped); no expiry; the Bearer seam routes by `kind` with a route whitelist (`container` → `/api/internal/*`, `agent_api` → `/api/agent/*`, owner must be non-admin), kind/route mismatch ⇒ `403 forbidden`, unknown/revoked/expired ⇒ `401 unauthorized` (container path keeps `401 token_revoked`); the admin list gains a `kind` filter and shows container tokens. The legacy `containers.runner_token_hash` / `token_generation` / `rotated_at` columns were **dropped by the contract migration `0079`** — `api_tokens` is now the single source of truth for container credentials and no legacy-column fallback remains; see portal.md §2.13 and `docs/design/agent-api.md` §4/§7.

### 1.4 `containers` — FDE containers (one row per FDE)

| Key field | Semantics |
|---|---|
| `fde_name` / `container_name` | Both unique; `container_name = fde-<name>` (the docker container name). That container name resolves via docker DNS only within its own `/29` network (for its own services); portal does **not** access it by container name / container IP — the platform channel is entirely outbound through Traefik (H-B, topology.md §2/§4; `control` has been removed) |
| `runner_token_hash` / `token_generation` / `rotated_at` (**dropped by migration `0079`**) + `revoked_at` | **Credential history → present**: through the expand phase these three legacy columns held the per-container token hash / generation / rotation timestamp (only the hash was ever stored; plaintext never entered the DB — principles §5). Since #1345 slice 0c (migration **0079**) they are **removed**: the container token lives only in `api_tokens` (kind=`container`, `container_id` → this container, `name=NULL`), and `authenticateContainer` reads it as the single source of truth (no legacy fallback; §1.4). `revoked_at` **remains** on `containers` as the container-instance revocation marker (a revoked container fails the gate regardless of token). The plaintext is generated at container creation, injected into env `ERIX_STATION_TOKEN`, and presented one-way to portal. **The container holds no other platform credential, and in particular no DB credential** (D1') |
| `status` | `creating / running / stopped / exited / removed` (state machine see §2.4) |
| `agent_version` | **the erix-agent version actually running** (a build artifact, recorded with each heartbeat, issue #404 closed). The old semantics were "version pin / canary record point"; in practice that only ever stores a static `.env` value that no one touches anymore, and **rebuilding does not correct it**, so it is deprecated; if canary is ever really wanted, a separate "desired version" column is needed, shown side by side with "actual" to reveal drift |
| `git_provider` | the Git host provider chosen at onboarding (`gitea` / `github` / `gitlab`); detailed host bindings see `fde_git_accounts` |
| `last_heartbeat` | agentd heartbeat (15s ⚠️, reported via the internal API and persisted by portal, runner-integration §4.2 U4); 3 consecutive misses (45s ⚠️) deem the container dead (treated as `exited`), and run-level handling goes through lease-expiry re-claim (runner-integration §6.4) |

### 1.5 `projects` — projects (repository directories inside a container)

| Key field | Semantics |
|---|---|
| `name` | that `CHECK` restricting `[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?` (no trailing `-`) **serves only this retired, read-only table**: since P5 the hostname does not include the project name (migration `0008`), and the directory name is no longer constrained by it — the only server-side hard boundary on the directory name is "`~/projects/` top-level directory + no path traversal" (`chat_sessions.cwd` has no CHECK; portal.md §4.2) |
| `slot` | the project port-block index, which sets the starting port `4000 + slot*8` (Spec §8.2). `user_id + slot` is unique among active rows |
| `deleted_at` | delete = soft delete + reclaim ports (same transaction, portal.md §3.6); after a soft delete, name/slot can be reused |

### 1.6 `chat_sessions` — chat sessions (a UI concept)

| Key field | Semantics |
|---|---|
| `status` | `active / archived`; archiving is forbidden while a run is in progress (portal.md §4.2 `409 run_in_progress`) |
| `last_seq` | **the session-level seq allocator**: both `messages.seq` and `run_events.seq` are allocated by it (in the same transaction, `UPDATE ... SET last_seq = last_seq + 1 ... RETURNING`), guaranteeing SSE's `Last-Event-ID` semantics (portal.md §5.1/§5.2). This is principle three "state lives at the center" landing in the realtime layer |
| `title` / `title_source` | conversation title (issue #88). `title_source` ∈ `auto`/`manual` (default `auto`, migration `0009-session-auto-title.sql`): passing title explicitly when creating a session or changing title via PATCH → `manual` (manual takes priority, automatic updates **only write `auto` rows**); generated on the worker side (2026-09-25 revision: on the agent side use the existing provider for a lightweight completion of ≤30 characters, reported with `run_finished`), and portal asynchronously evaluates and persists it after the run's terminal event (fallback chain: truncate the first user message → cwd basename), pushed to the frontend via the session SSE `session_updated` |
| `auto_title_seq` | a snapshot of `last_seq` at the last automatic title update (migration 0009; `NULL` = never auto-updated) — the cursor for the debounce criterion "at least N new user messages since the last update" (`ERIX_SESSION_AUTO_TITLE_MIN_NEW` tunes N, `ERIX_SESSION_AUTO_TITLE=0` turns the switch off) |
| `origin` | session origin marker (migration `0037`, `text NOT NULL DEFAULT 'human'`): an ordinary human session is `human`; a macro-derived session is written as `macro:<template-name>` (e.g. `macro:run-review`) ⇒ the panel and cleanup can distinguish human vs macro sessions accordingly, and macro sessions are grouped by their origin name |
| `kind` | **session discriminator** (migration `0070`, issue #1288, design `docs/design/subagent-sessions.md`; `text NOT NULL DEFAULT 'main'` + `CHECK (kind IN ('main','subagent'))`): `main` = a session a human talks to; `subagent` = one born from a single `delegate` tool call, so the child run's transcript / usage / lifecycle stop being a file inside the FDE's home directory. `DEFAULT 'main'` **is** the compatibility layer for existing rows and for every existing insert point — no backfill, and no NULL state to reason about |
| `parent_session_id` | the session that spawned this one (migration `0070`, `uuid REFERENCES chat_sessions (id)`; `NULL` on `main` rows). Index `chat_sessions_parent_session_idx` serves "list the children of this session"; since `main` rows keep the column `NULL`, the index costs them nothing (NULLs are not entries) |
| `parent_run_id` | the run whose `delegate` call created this session (migration `0070`, `uuid REFERENCES runs (id)`). The roster panel reads its `sessionId` from here — **one query per page, never one per entry** (`portal/src/delegation.js`). Constrained by `CHECK (kind = 'main' OR parent_session_id IS NOT NULL)`: a subagent session without a parent has no birth path, so a NULL there would be data corruption, not a legacy shape |
| `model` | **legacy (issue #1081): neither read nor written** — it no longer feeds any display or any execution, and it is no longer written by `POST /api/sessions` (the body field was removed). **This column was DROPPED by incremental migration `deploy/migrations/0057-runs-model.sql` (issue #1088)** — #1081 already made the session model read-time derived, so no code read or wrote it, and the dev DB measured it uniformly NULL. ⚠ **Data-safety guardrail (issue #1088 review round 2):** that measurement only proves *one* database, so the migration does **not** drop the column unconditionally — it first counts non-NULL values (`SELECT COUNT(*) … WHERE model IS NOT NULL`, guarded by an `information_schema.columns` existence check so replay after the DROP is a no-op) and **aborts with `data_exception`** if any remain: older instances / other deployments may really carry history. **A stalled deployment beats silently lost data** — a human exports/confirms those values, clears the column, then re-runs the migration; the model is a run-level attribute, not a session-level one. ⚠ The frozen baseline `schema.sql` **still lists** this `model` column: it is a frozen runtime-verified artifact, so the DROP lives only in the incremental migration — **the actual database is authoritative; take the migration as truth, not the baseline text.** The session's model is now **derived at read time** from the owner's active FDE binding (`fde_llm_bindings.main_model_name`, predicate verbatim identical to the heartbeat in `portal/src/llm.js#getFdeLlmHeartbeatModels`); `null` when there is no active binding. The derived value answers “which model the **next** run will use”, **not** “which model the currently running run is using”: `runs` only gained a `model` column via migration 0057 (issue #1088), and even that column is a **claim-time snapshot**, not a runner-reported live value (the runner still does not report back, and `run_start` is not in the SSE allowlist ⇒ the value reaches the UI via `GET /api/runs/:id`, never as a live event; see §1.7 `runs.model`). A run locks its model once at RUN_START (`runner/worker.js` `resolveRunModel`, fed into the engine config), a binding change takes effect for the next run within one heartbeat (default 15 s, `ERIX_HEARTBEAT_MS`), and changing a binding while a run is active is refused (`409 active_run_conflict`, needs `force=true`). ⚠ The comment on this column inside `docs/data/schema.sql` still carries the old wording ("session-level model override; NULL = platform default") — **this document is authoritative, do not read that comment as the contract**: `schema.sql` is a **runtime-verified artifact** (`portal/src/migrate.js` hashes it and compares against `schema_migrations.checksum`, refusing to start on mismatch) and has been frozen since P1; changing a single byte of it (comments included) makes every existing deployment refuse to start |

`active_run_id` (portal.md §4.1) is **not stored as a column**, derived from the in-progress run covered by the `runs_one_active_per_session` partial unique index — to avoid two sources of truth (isomorphic to principle five: a single source of truth). The session DTO's `model` follows the same rule since issue #1081: it is a **read-time derived** column (`bound_model_name` in the portal's SQL), never a snapshot taken from the retired `model` column.

### 1.7 `runs` — the lifecycle of one `runToolLoop`

| Key field | Semantics |
|---|---|
| `id` | **a UUID generated by portal**, dispatched to the container with the task; deriving it from cwd is forbidden (Spec §9.3-3: multi-user would collide) |
| `status` | state machine see §2.1 |
| `termination` | passed through from the `runToolLoop` return value when the run ends: an **object** `{reason, detail?}` jsonb (`persistence_failed` additionally carries `{operation, phase, sideEffect}`, see the note below). <!-- DRIFT:termination-reason:begin -->current 0.18.0 `reason ∈ {end_turn, no_tool, stall, max_rounds_cap, judge_done, continuation_exhausted, final_guard_unverified, aborted, failed, persistence_failed}`<!-- DRIFT:termination-reason:end --> (basis: the 9 values in the `erix-agent/src/loop/orchestrator.js:511` typedef + the `persistence_failed` that the same file `:973-977` actually produces but did not write into the typedef; `final_guard_unverified` means finalGuard's revision retries were exhausted and it fail-closed). **Historical data may still hold the old `reflection_stop` — it is no longer an engine value, only residue in old rows, and must not be listed as an enum truth**; `NULL` while running |
| `usage` / `cost` | `usage` is `{input_tokens, output_tokens}` jsonb (aggregated at run_end); `cost` ⚠️ awaiting the decision-maker's confirmation (Q1/Q4, nullable in P1, see §5) |
| `run_state` | the engine run-state snapshot (an optional capability of 0.14.0 `saveRunState` / `loadRunState`; DDL: `deploy/migrations/0003-run-state.sql`, **the baseline is already frozen so it is not written into schema.sql**); top-level `state` is stripped on a merged write. The terminal state is written by `markRunState` into a separate `run_state_status` (migration `0014-run-state-status.sql`), not into the snapshot; `loadRunStateStatus` first reads the new status column, and if missing it compatibly reads the legacy snapshot `state` (no backfill), throwing on a corrupt state. `runs.status`'s terminal state is still converged by U2, and this column is the engine-side breakpoint/resume fact (invariant 3). The session-scoped counterpart columns are `chat_sessions.engine_run_state` and `engine_run_state_status` | (retired in **issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — the four methods `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted in the same batch, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; the `runs.run_state` column itself remains and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)
| `error` | on failure it is `{code, message, retryable}`; run-level error codes see portal.md §6.4 (`rate_limited` / `checkpoint_failed` / `container_exited` / …) |
| `cancel_requested_at` | stop marker: written by portal, polled by runner (`AbortController` cannot cross processes, Spec §10.3). **Since issue #370 a steer also writes it** (the `kind='steer'` branch of `POST …/queued-inputs`), but **it only writes the timestamp and does not touch `status`** — `status='cancelling'` is the switch for "the worker immediately SIGKILLs the tool that is running", whereas a steer wants "let this round finish, then stop". Whether "this abort is a steer or the user pressed stop" is seen not here but in `queued_inputs.interrupted_run_id` | 
| `trigger_kind` | **who started this run** (migration 0024, issue #370): `user_send` (default, hand-sent by the user)\| `queued_steer` \| `queued_follow_up` \| `subagent` \| `synthetic` (runs.trigger_kind gains `subagent` in migration `0070`, issue #1288: a subagent child run is neither hand-sent nor a follow-up — without its own value it is invisible in exactly the audit the column exists to serve, "why did one conversation burn N units of budget"). The old constraint was created inline by `0024` (auto-named), so `0070` looks it up through `pg_constraint`/`pg_get_constraintdef`, drops it by the name it found and recreates it as `runs_trigger_kind_check`; the tail guard re-checks `DEFAULT 'user_send'` the same way `0024` does. The reason it exists is very concrete: every follow-up is **a new run**, each carrying its own `maxRounds` (default 16, reflection auto-enabled at ≥16) + the fixed overhead of judge/wrapup/finalGuard — without separating them you never know "why one conversation burned 4 units of budget", and you cannot decide whether to merge deliveries. Existing rows DEFAULT `user_send` (no backfill; they really were all hand-sent). The default value is a contract, and the migration tail has a guard (it refuses to start if drifted) |
| `model` | **issue #1088**: the **claim-time snapshot** of the owner's active FDE binding main-model name (`fde_llm_bindings.main_model_name`), written by `internal.js#tryClaim` using the same derived fragment as the session read side (`llm.js#fdeActiveBindingModelNameSql`, predicate verbatim identical to the heartbeat). DDL: `deploy/migrations/0057-runs-model.sql` (`ADD COLUMN IF NOT EXISTS model text`, **the baseline `schema.sql` is frozen so it is not written there**; the actual DB is authoritative — the migration). ⚠ **Honesty**: this answers “which model **this** run used (as of claim)”, **not** the runner's reported truth — the runner does not report back, so the value **is not guaranteed to be within a hard bound** of what the runner actually used: with a healthy heartbeat chain the gap is about one heartbeat (`ERIX_HEARTBEAT_MS`, default 15 s), but **when heartbeats fail agentd does not refresh its cached `state.llmModels`** (only logs), so the gap grows; during startup a heartbeat timeout even fails open to the placeholder config's model name. Treat the column as "the binding name portal could see at claim time", not as a guarantee of what the runner really used. No active binding / a dirty binding (a side slot present without its name, exactly the heartbeat's throw branch) ⇒ written **NULL** (never an empty string). `attempt > 1` re-claim overwrites with the latest binding name (the column = the model of the most recent claim). Historical rows (pre-0057) stay NULL — **not backfilled, no pretending to know**. Complements the §1.6 session-derived value: the derivation answers “which model the **next** run will use”, this column answers “which model **this** run used”. Serialized on `GET /api/runs/:id` as `run.model` (`?? null`) |

**Note on the termination convention (issue #212, 2026-10-09)**

* **Truth chain**: the engine's actual values → the code's single constant `portal/frontend/src/lib/terminationReasons.ts` (`TERMINATION_REASONS`) → the enumeration tables in this doc §1.7 and `docs/api/portal.md` §4.1/§5.3. That the three agree item by item is asserted by `portal/test/termination-contract.test.js` (including directly reading the `erix-agent` package source to cross-check the typedef and the `persistence_failed` literal).
* **Why `persistence_failed` carries the heaviest semantics**: it means **the transcript ledger / run-state write failed** (`markRunState`, etc.); **the run snapshot was retired on 2026-11-17 alongside #640 and is no longer its cause** (`orchestrator.js:973-977` defines the value, `:986-990` attaches `operation`/`phase`/`sideEffect` onto termination) — the DB is not the complete truth of this run, **crash recovery may re-execute tool side effects**, so it must be distinguished from `failed` and shown as a red alert on the workbench (the frontend's red set `RUN_FAIL_REASONS`). `final_guard_unverified` = the final draft was not verified by the final guard; the user must see it, also listed in red. ⚠ Since issue #236, the "UI turns red" additionally has a **derived set** `RUN_TERMINATION_SYSERR_REASONS` = `RUN_FAIL_REASONS` **minus `aborted`** (the user pressing "stop" is not a fault ⇒ a neutral separator); the `RUN_FAIL_REASONS` body itself is unchanged (it still decides "retry the last one" and "pull history after the terminal state"). (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)
* **`termination.errorCode` (new in erix-agent 0.18.0, upstream #176)**: only terminal outcomes with `reason === 'failed'` additionally carry the additive field `errorCode` — the engine passes through, verbatim, the classification code already on the error (`KitError.code`: `timeout` / `rate_limited` / `auth` / `server` / `checkpoint_failed` / …), and when the error has no classification code the engine falls back to `unknown`; **the value domain is defined by the engine**, the host does not interpret semantics and does not maintain a second enumeration. station "passes the engine termination through verbatim" (`runner/lib/termination.js`), so with zero runtime changes it is already delivered, and the jsonb of this column may contain an `errorCode` key; the shape of terminal outcomes for other reasons is unchanged. Basis: `erix-agent/src/loop/termination.js:43-49` `terminationErrorCodeForError` + `:52-57` `withErrorCode` (only recognizes `failed`), called inside `fail()` at `src/loop/orchestrator.js:981-984`.
* **The comments on this column inside `docs/data/schema.sql` are not a truth source**: that comment is a historical snapshot left when the baseline was frozen (it still says v0.3.5 and the no-longer-existing `reflection_stop`). The reason is in `portal/src/migrate.js`: `:138` computes sha256 over the **entire `schema.sql` file text (including comments)**, and `:154-172` yields `refusing to start` when it does not match the baseline checksum in `schema_migrations` in the database, and this check happens **before** the incremental migration loop (`:185`) — "adding one migration to UPDATE the checksum" cannot save it. Therefore this repo never changes `schema.sql` (comments included); convention changes are written only in this doc and `docs/api/portal.md`, and DDL only goes through `deploy/migrations/*.sql`.

**Container-side run data directory (the archive layer of file truth, issue #64 R1 companion / conversation-state.md §5 P1)**: the DB is the state truth (invariant 3); the files inside the container that must be managed separately include **run artifacts** (v0.1.x wrote "worktree artifacts": after the D8 revision the capture target = the project directory (worker cwd), captured at the terminal state as an artifact bundle into the `artifacts` table + the portal persistent volume, §1.13) and the notes in the run data directory (**from #392 slice B onward they are session-scoped**: `<home>/sessions/<sessionId>/notes`, visible across every run of that session; the session transcript is still stored in the DB per the conversation-state.md design). The latter's lifecycle has two layers (`runner/lib/run-data.js`): the active layer `<home>/runs/<runId>/` is kept across attempts; while the active worker lives, agentd refreshes the top-level mtime of the run directory on every heartbeat, so that deep notes writes do not fail to update the parent directory; abnormal residue with no confirmed terminal state is swept by agentd **at startup** based on that top-level mtime and `ERIX_RUN_DATA_TTL_HOURS` (default 24h, counted from the most recent heartbeat, `0` disables it). **After the terminal state is confirmed it is not physically deleted**, but archived whole (a same-disk rename) to `<home>/runs-archive/<runId>/` with the archive directory's mtime refreshed; the agentd startup sweep physically deletes the whole directory tree only when that mtime exceeds `ERIX_ARCHIVE_TTL_HOURS` (default 168h=7 days, `0` disables sweeping). This 168h is the retention threshold for the run directory (`runs/` → `runs-archive/`), **already decoupled** from the retention of notes: after notes were raised to session scope in #392 slice B they no longer move with the run archive, and are **not** covered by the two sweeps above either — they live and die with the session, and reclamation belongs to the **session lifecycle** (deleting a session in portal deletes the directory along with it, see `runner/lib/run-data.js:60-62`). To retain the run directory itself longer, raise `ERIX_ARCHIVE_TTL_HOURS`; set it to `0` to disable the archive sweep. The sweep runs only when agentd starts, and expired directories are kept until the next start; unarchived abnormal residue uses a separate 24h default threshold.

**Degradation path (run-scoped notes, only when there is no `session_id` or the session directory pre-creation fails)**: at a normal terminal state, notes' `onRunComplete()` marks the active record as done; the actual files live at `<home>/runs-archive/<runId>/notes/run/<runId>/<key>.json`. Station does not separately call `store.purge()`, because the archive sweep deletes the entire run directory, including records, tombstones, and empty scope directories. Abnormal residue of runs not in a terminal state is coarsely deleted by the above TTL as a whole run-scope file tree, without running the upstream list/revoke orphan loop or retaining revoked tombstones; this is file-layer final reclamation, not equivalent to semantic revocation. A failed terminal-state archive also stays in `runs/`, and after a warn is recorded it falls back on the residue sweep. Currently, when `session_id` is available and pre-creation succeeds, agentd sends down `<home>/sessions/<sessionId>/notes` (**session scope**); otherwise it falls back to `<home>/runs/<runId>/notes` (run scope) and warns; when an old agentd lacks `notes_dir`, the worker compatibly falls back to `<cwd>/.notes`, and neither that path nor the historically left-over cwd-local `.notes` is managed by the run-directory sweep, nor are they auto-migrated. v0.1.x also wrote here "the worktree is reclaimed with the run as before (a D8 execution-isolation artifact, not the truth layer)" — after the D8 revision the run's working directory **is the project directory (a user asset, not reclaimed with the run)**, and there is no worktree left to reclaim (⇒ [`../design/fde-platform.md`](../design/fde-platform.md) appendix A.1); artifact capture happens before the run directory is archived, and archiving does not block artifact reclamation.

### 1.8 `messages` — layer ①: the conversation people read

See the boundary notes in §3. Key points: `role` is only `user / assistant`; `synthetic` defaults to `false`, and a synthetic message injected by judge/wrapup sets it to `true`, **which the UI must mark prominently** (Spec §9.2 red line); `seq` shares the `chat_sessions.last_seq` allocator with `run_events`, plus `UNIQUE(session_id, seq)`; `run_id` links to the run that produced it (a user message = the run it triggered).

> **Semantics of the `content` column (P3 PR②b B2, conversation-state.md §6)**: this table has been downgraded to **pure anchor rows** — at both write points (the POST user row / the terminal assistant row) `content` is always written as the empty string (the column stays `text NOT NULL`, the baseline `schema.sql` is frozen and must not change), and the single source of the body text is `transcript_rounds.record` (UI text is derived by the official display projection). Therefore `content` **is meaningful only for two kinds of rows**: host-injected rows with `synthetic = true` (judge/wrapup, which have no matching round in the transcript, so their body text can only land in this column) and **legacy old rows** predating migration 0015/B2 (read only by the legacy fallback in `portal/src/session-text.js`). The "Content" column of the table above still describes the **semantic belonging in the human-readable layer** (which stretch of conversation this row stands for), not the physical storage location of the body text.

> ⚠ **A fact added by the 261113 live check that is still unproven**: in this dev database's `messages`
> table, `content` is the empty string in **297 of the 391 rows**, and **all 94 non-empty rows fall inside 2026-09-21…09-25**,
> every row written after 10-08 is **the empty string without exception** — consistent with what this paragraph states (the body text lives in `transcript_rounds.record`).
> But **rows with `synthetic = true` number 0 in this dev database**, so the half-claim that "the body text of a host-injected row can only land in this column"
> **has not been proven to hold by any real-machine data to this day**. Before changing a write point or the UI, do not treat it as a verified premise: either add a test case
> that covers an injected row, or produce one judge/wrapup injected row on a real machine and only then draw the conclusion.

> **Semantics of the `cancelled_at` column (migration `0050`, issue #346) — the "delete marker" of a user message**: a `timestamptz` that is **nullable**,
> `NULL` = a normal message; non-empty = the run this input belongs to **was stopped before it ever started** (not one character was executed), and the value is the moment the marker was stamped.
>
> * **Why a marker rather than deleting the row**: a row of this table is the user-bubble anchor of the conversation-stream DTO, and since #502 `content` is always the empty string
>   (the body text lives only in the `transcript_rounds` ledger, see the paragraph above) ⇒ deleting the row = that sentence vanishes out of thin air in the UI = eating a user asset.
>   The defect itself: that input had already been written to both `messages` and the ledger inside the POST transaction (`sessions.js#appendUserInputTurn`,
>   dedupKey `<sessionId>:input:<messageId>`), so even though the run never started, it is still there when the next run assembles its context
>   ⇒ the model redoes it as an "unfinished to-do" (real-machine specimen: `sleep 240` was re-run, burning one whole run for nothing).
> * **There is exactly one write point**: step 1 of `sessions.js#stopSession`, "`queued` and the lease has not been claimed ⇒ go straight to `finished`
>   (`aborted` + `detail='cancelled_before_start'")` — that CAS, in the **same transaction**, with the predicate
>   `run_id = <that run> AND role = 'user' AND cancelled_at IS NULL`. The `running → cancelling` one belongs to #278,
>   **does not stamp it** (an input already half executed is not "not executed"). Carrying `cancelled_at IS NULL` ⇒ idempotent: clicking stop repeatedly does not
>   refresh the timestamp to a newer value.
> * **Two read paths, two visibilities** (the whole reason this column exists): on the engine side, `transcript-store.js#readRoundRows` takes the marked
>   `:input:` rounds and **filters them out** ⇒ in the model's context this request never happened (`load()` and `loadRawRows()` share this single entry point;
>   `loadByDedupKey()` **does not filter**, otherwise resending the same `messageId` would stop being idempotent); the UI side (the conversation-stream DTO) does not filter either,
>   it only carries `cancelled: true` on the user message ⇒ people can still see what they said (the front end renders it as strikethrough + "cancelled (not executed)").
> * **No backfill of existing rows** (existing rows stay `NULL` ⇒ historical behaviour is unchanged to the letter) and **no DB CHECK** ("what counts as cancelled" is policy,
>   it belongs to that one write path; with a CHECK you could not build the "stop the same run twice" idempotency specimen on a real machine — same layering as 0048/0049).
>   This column is **not written back into the baseline `schema.sql`**: `migrate.js` records a sha256 of the baseline, and changing one byte = every existing database
>   reports `baseline checksum mismatch; refusing to start`.

### 1.9 `port_allocations` — port allocation (the DB is the truth, Spec §8.1)

| Key field | Semantics |
|---|---|
| `fde_id` | → `users.id`, an **FDE user** (forward-auth resolves `user_id` by looking up `preview_grants` with the preview-credential hash and then compares it against this column, portal.md §2.7; it does not resolve `cookie.sub`, the old reading is void) |
| `scope` / `run_id` | `scope` has three values, `CHECK (scope IN ('project','run','fde'))` (the third value `fde` was appended by migration `0018`: FDE host-level port occupancy, `run_id` always NULL). The conditional constraint `CHECK ((scope='run') = (run_id IS NOT NULL))` is **kept verbatim**: a `run`-level row must carry `run_id`, and on `project` / `fde` level rows `run_id` must be empty (self-consistent with `run_id` always being NULL on `fde` rows). ⚠️ Q5 early on recorded "P1 first does only project level, the field is kept as a placeholder" (principles §4 Q5 leaned toward (b)); the `fde` value has since landed via 0018 |
| `port` | the dev port inside the container; the baseline's `CHECK (port BETWEEN 4000 AND 4999)` **has been replaced by migration 0019 with a state-branched check**: live rows `BETWEEN 22000 AND 29999` (a global number pool, #246), while `state='released'` rows are relaxed to `BETWEEN 4000 AND 29999` so historical numbers are preserved; the original fixed container port roles 3001 code-server / 3000 runner internal API have both been cancelled (Spec §12.3, issue #71 / issue #3 comment, decision-maker 2026-09) — the container platform channel listens on nothing and does not enter this table |
| `hostname` / `url` | generated by portal **from the same source as the Traefik route** (Spec §8.1); the front end only displays / navigates to `url` and never concatenates it (portal.md §8-4) |
| `exposure` | `private` (default) / `org-visible` / `public` (Spec §6.5; a non-admin requesting `public` is rejected, portal.md §4.7) |
| `last_accessed_at` | `timestamptz` nullable (**added by migration `0081`**, application-shelf §10.3): the last moment a **preview HTTP request was admitted by forwardAuth** for this allocation — `NULL` = never visited through the platform entry point. It covers **only traffic that came through Traefik** (in-container direct connections are not counted), so it is a preview-usage signal, **not** a network audit. The write side throttles itself (≥ 60 s between writes per allocation) so a busy preview cannot turn every request into an `UPDATE`. No default, no backfill (existing rows stay `NULL`); nothing consumes it at slice 2 — the intended consumers are idle-claim reports on `application_port_claims` (application-shelf §10.3, a later slice). |
| `state` | state machine see §2.2 |

**Uniqueness design (the core of this table)**:

- `port_allocations_live_port_key`: a partial unique index `(fde_id, port) WHERE state <> 'released'` — inside one FDE container, one port at one moment has at most one un-released allocation; **concurrent requests rely on it plus the transaction as the backstop** (Spec §8.1), and a port can be reused after release. **This is the end-state shape** (application-shelf §10.1): a port is unique **per FDE**, because ports live inside the FDE's own network namespace and are never published to the host (invariant 1 / decision D4).
- ~~`port_allocations_live_global_port_key`~~ (**added by migration 0019** for #246, **dropped by migration `0081`**): it was a partial unique index `(port) WHERE state <> 'released'` making a port unique **across all FDEs**. application-shelf §10.1 makes the "unique per FDE" reading the end state ("the old global unique port index … superseded and removed"), so `0081` runs `DROP INDEX IF EXISTS port_allocations_live_global_port_key`. **Consequence to keep in mind**: after the drop a cross-FDE number collision is **no longer** a `23505` — routing safety still holds because the hostname stays globally unique (`port_allocations_live_hostname_key`), and the allocator's block-based assignment (`portalloc.js`, `preview_port_block_taken` translation) is the application-side rule owner (slice 8). The baseline's `port_allocations_live_port_key` is **kept verbatim** (it is the 0018 idempotency conflict target); `0081`'s guard asserts both facts in both directions (global one gone, per-FDE one still present).
- `port_allocations_id_fde_port_uq` (**added by migration `0081`**): `UNIQUE (id, fde_id, port)` — `id` is already unique, so this index exists **only** as the target of `application_port_claims`' composite FK (see §1.59); it adds no new constraint on this table's own rows.
- `port_allocations_live_hostname_key`: an active hostname is globally unique — forward-auth looks it up by exact hostname (portal.md §2.7 step 1), "not in the routing table = unreachable" (principle two).
- `port_allocations_reaper_idx`: backs the reaper reclaiming entries whose `released_at` has expired (Spec §8.2). ⚠️ Since `0081` the reaper's future hard delete has a **precondition**: `application_port_claims.port_allocation_id` (plus the composite FK) references these rows, so a released row that is still claimed **cannot be deleted** (`23505`) — see §4.

### 1.10 `transcript_rounds` — layer ②: canonical messages

See §3. `UNIQUE(run_id, round)`. **The `record` jsonb stores the upstream RoundRecord in full and verbatim, and it is the complete truth** — the store's `load()` returns it as is (the input to resume / fold); `messages` / `folded` / `folded_payload` are **derived / acceleration columns**, used for SQL queries and the UI (decision-maker 2026-09, aligned with D2'; the upstream RoundRecord shape is in runner-integration §9.1). fold only affects the view, **the archive stays complete and is not deleted** (Spec §9.2); after folding, the original round is `UPDATE`d (`folded=true` + `folded_payload`) and no new row is inserted (runner-integration §9.3). The writer = the portal internal endpoint (`PUT .../transcript/rounds/:round`, idempotent by round plus the `dedupKey` double safeguard); on the runner side it is an HTTP adapter caller, which does not connect to the DB directly.

**`append_seq` and ordering within the same round (migration 0016, erix-agent 0.16.0)**: one `(transcript_key, round)` can have multiple rows (CLI line-number reuse + the engine's `:resume` catch-up run persisting again; session rows have `run_id IS NULL` and are therefore not bound by `UNIQUE(run_id, round)`). `append_seq bigint` (default `nextval`) is the **persistent append sequence**: for new rows the sequence guarantees a strictly append-ordered sequence. Existing rows were backfilled deterministically by `created_at, id` (an approximate restoration of historical rows). The `load()` contract requires returning same-round records in append order (the engine does not sort a second time), so `getSessionTranscript` / legacy `getTranscript` use `ORDER BY round ASC, append_seq ASC` — one must not depend on `created_at`, on the execution plan, or on primary-key scan order (a real machine already has same-round rows whose `created_at` is exactly identical).

**`dedup_key` namespace families (host pre-written rows).** Besides the engine's own `:engine:` / `:msg:` / `:round:` keys, the host also pre-writes rows; the engine `resume-manager` attribution rule is "a key not matching `:engine:`/`:msg:`/`:round:` = a host row". The host-row family currently has two members:
- `<sessionId>:input:<messageId>` — the user-input pre-written row (`sessions.js#appendUserInputTurn`, the precedent, see §1.8). ⚠️ Since the erix-agent 0.44 pre-write switch (issue #1347, method C) the default `appendUserInputTurn` runs with `mode:'pending'`: the pre-write lands as a `transcript_events` `input-pending` row (`event_key = input-pending:<messageId>`), **not** a `:input:` round row; the engine materializes it into the `messages` channel (`ext_id = messageId`) before opening the round, and the host `load()` projects the un-materialized pending onto the tail. A `:input:` round row is only written when `mode:'row'` is passed explicitly; the display layer also synthesizes pseudo-rows in this namespace for the just-sent-but-not-yet-materialized window.
- `<sessionId>:host:subagent-snapshot:<runId>` — the **T12 in-flight child-run snapshot** (written by `internal.js#tryClaim` at the claim moment, when `attempts===1` and `trigger_kind` is user-initiated, via `transcript-store.js#appendHostNoticeTurn`). Isomorphic to `:input:` (one `user` message, `content` all text, `meta.source='subagent-snapshot'`), with `run_id=NULL` and `round` reusing the existing `MAX(round)`; `meta.source` makes the display side mark it `synthetic` ⇒ invisible in the UI (no `messages` anchor, not in the DTO). Criteria in subagent-sessions §17. New host-row namespaces always go through `appendHostNoticeTurn`, reusing the same idempotency/conflict/size gates.

### 1.11 Snapshot table (run snapshot, the landing point of crash-resume) **[retired: migration `0041`, issue #640]**

> The table's original name is **not written out again** in the historical passages below (rule: a live document does not keep this name) — the CREATE TABLE DDL is in
> `deploy/migrations/0006-session-transcript.sql`, the pruning of existing rows in `0034-prune-stale-run-checkpoints.sql`,
> and the drop in `0041-retire-run-checkpoints.sql`; it has been present since the 0001 baseline, so that CREATE TABLE statement in the frozen artifact stays as is.

> ⚠ **This table no longer exists** (2026-11-17, issue #640). erix-agent 0.33.0 (upstream #838 S2, this site #530)
> retired run snapshot entirely ⇒ the engine no longer calls `saveRunSnapshot` / `loadLatestRunSnapshot`, and recovery relies only on the ledger
> (the round records of `transcript_rounds` + the `tool-executed` evidence in `transcript_recovery_rows`). This site accordingly deleted the
> store methods, the agentd forwarding, and the four internal endpoints, and dropped the table with `0041-retire-run-checkpoints.sql`
> (before the drop the real DB held 17 rows / 565,248 B, `max(updated_at)` = 2026-11-11, zero writes; the FK was on the child side, with zero view/trigger dependencies).
> **The whole section below is kept as a historical reading**: revision CAS / `checkpoint_stale` in old ledgers, old event payloads, and old runner logs
> / `checkpoint_failed` must all stay identifiable. **New code must not be written against this section** (write it against the ledger of §1.9/§1.10).

**One row per transcript key** (run mode keys by run, session mode keys by session): `saveRunSnapshot` / `loadLatestRunSnapshot` in erix-agent 0.14.0 were **latest-only overwrite read/write**. Write semantics = `INSERT ... ON CONFLICT ... WHERE <table>.revision < EXCLUDED.revision` (single-row overwrite + **revision CAS**; retrying the same revision is safe; portal.md §9.8 already marks it retired). This optional snapshot capability provides crash-resume when the pair is implemented; a write failure still throws `checkpoint_failed` after the HTTP adapter retry (runner-integration §9.2). The original "local file first + asynchronous DB replication" decorator proposal was **not adopted** per the decision-maker's ruling (D2' pure DB; the cost is in runner-integration §9.4).

**Monotonicity (revision CAS, issue #8)**: `revision bigint NOT NULL DEFAULT 0` is the **monotonic version number** per transcript key. Each worker instance increments from 0; on the portal side `DO UPDATE ... WHERE <table>.revision < EXCLUDED.revision` — **an overwrite carrying an older revision is rejected (0 rows updated → `409 checkpoint_stale`)**, which solves 'a late-arriving old snapshot overwriting the newer one'. On resume the worker reads the current `revision` back via U9 and continues counting from `revision+1`, so a new worker starting from 0 is not wrongly rejected by the CAS. `seq` remains **caller-local metadata, never stored in the DB** (its value may numerically equal the revision but carries no authority; runner-integration §9.5).

> **⚠ The whole passage was voided on 2026-11-17 (#640 / migration `0041`)**: the `run_checkpoints` table **has been dropped**, the U8/U9 endpoints **have been dropped**,
> so the wording below about 'unreadable for terminal runs / usable only for unfinished runs' only makes sense for **historical databases**; current code has no such read surface.
> Recovery relies on the ledger only. The original text is kept to explain the trade-off `0034` made back then.

**Time boundary (since migration `0034`, PR #509): the run-keyed snapshot of a terminal run can no longer be read ⇒ it is usable only for 'unfinished runs'**.
`getLatestCheckpoint` (`portal/src/internal.js`, endpoint U9 `GET .../runs/:id/checkpoint/latest`) **for a run that is already terminal**
**returns empty** (internally `null` ⇒ HTTP `204`) — **it returns empty, it does not error**: the auth layer still allows terminal runs to read (only non-terminal runs are checked for
`X-Claim-Token`); it is just that **that row is no longer in the table** — predicate (a) of `0034` (`transcript_key IS NULL` and that run's
`status IN ('finished','failed')`) clears exactly this class (dev measurement hit 14 rows / 304,496 B). **Time precision**: the migration only handles the existing rows at the moment it
runs, and nothing in production automatically re-runs `0034` ⇒ for a run that turns terminal **after that moment**, its run-keyed row is merely 'still lying there until the next pruning migration
migration arrives' — so 'this row is still readable today' cannot be treated as a contract: **a terminal run's run-keyed snapshot is no longer a durable read surface**, and
callers must read it only for **unfinished runs** (`queued` / `running` / `cancelling`). Why this is acceptable: the snapshot's sole purpose is
**relaying a run that did not finish** (the upstream contract pins it as latest-only autosave + optional capability; the meaning of its absence is 'no crash relay obtained',
the next run rebuilds its context from the `transcript_rounds` ledger as usual ⇒ no body text is lost), and a run that is already terminal ⇒ no attempt will ever read it ⇒
that row is pure dead weight (the evidence is in the header comment of `deploy/migrations/0034-prune-stale-run-checkpoints.sql`).

> **⚠ This entire entry was voided on 2026-11-17 (issue #640, migration `0041`)**: erix-agent **0.33.0** retired run snapshot
> completely (the engine makes zero calls to `saveRunSnapshot` / `loadLatestRunSnapshot` / `loadLatestCheckpoint`), so
> **the entire `run_checkpoints` table was dropped** — the distinction above between 'run-keyed rows / the session-scoped path'
> and the claims that 'the current runner goes through the session endpoint' **no longer hold**: both scoping paths are gone together.
> the only durable read surface now is the **ledger** (`transcript_rounds` / `run_events` / `transcript_recovery_rows`);
> snapshots no longer take part in persistence or recovery. For the upstream wording see §2 of `docs/host-upgrade-guide-0.33.0.md` in `erix-agent`.

### 1.12 `run_events` — layer ③: the streaming event log

See §3. Append-only; `seq` is assigned by the portal at write time from `chat_sessions.last_seq` (monotonically increasing within a session, portal.md §5.1); **`client_event_id` is the client-side idempotency key** (the worker generates `run_id:attempt:monotonic counter`, where attempt is the start count of this run and the counter increases monotonically within that attempt), and `UNIQUE(run_id, client_event_id)` + `ON CONFLICT DO NOTHING` support the at-least-once dedup of agentd's batch reporting (runner-integration §7.3); `session_id` is a redundant column that supports SSE replay per session (`Last-Event-ID`); `UNIQUE(session_id, seq)`; the `type` list is in portal.md §5.3, and upstream additive new types are passed through unchanged (so the DB layer puts no CHECK enum on `type`).

> **Only the durable tier is persisted (issue #502)**: the engine tags every event type with a tier (in `erix-agent`:
> `eventTierOf` / `EVENT_TIER_STREAM`), and the three stream-tier types `assistant_delta` / `reasoning_delta` /
> `tool_call_delta` are **neither INSERTed nor given a `seq`** in the U3 write loop — they are only forwarded to the browser. The authority is the engine's table;
> this site no longer hand-copies the type list (upstream additive new fragment types inherit the same fate automatically).
> **The size readings below are the pre-`0033` historical baseline** (read live on the dev real DB on 2026-11-13, with neither the pruning nor VACUUM run yet):
> of `run_events`' 884,163 rows, **877,155 rows were these three types** (99.2 %), table body 472 MB; ≈ 560 B per row on average, and
> `assistant_delta`'s `payload.text` averaged **2.09 characters** (`SELECT avg(length(payload->>'text'))
> WHERE type='assistant_delta'` read live; the 3.82 in the body of issue #502 is an older reading of the same SQL and did not reproduce this time —
> the live reading is authoritative) — i.e. 'one transaction + five index updates' bought two characters. **Do not treat them as the current magnitude.**
> **Measured after the migration (2026-11-14: after `0033` finished + `VACUUM (FULL, ANALYZE) run_events`)**: `run_events` **7,008 rows**, `pg_total_relation_size`
> **5,578,752 B (5.3 MB)**, **802 B per row** (all five indexes kept), whole-DB `pg_database_size`
> **48,389,143 B (46.1 MB)**, and the fragment rows have stayed at **0** ever since.
> ⇒ bytes per row actually **grew** (802 vs 560), which is expected: the rows deleted were exactly the **shortest** ones, and the durable rows that remain were always larger
> ⇒ **do not** use 'bytes per row' as evidence that 'the fix did not take effect' — **row count and table body are what matter**.
> The fragment **content** has only two destinations (the landing points of form M, **zero new types, zero new indexes**):
> ① an **in-process accumulator** (`portal/src/run-partial-buffer.js`, per-process ⇒ lost on restart, not shared across replicas) that serves
>    disconnect replay only, and it **stores only the current round** (the slot swaps as soon as `round_start` arrives; the body resets per round and `reasoning` accumulates separately);
> ② at terminal state, if this run **has no assistant anchor**, that un-finalized body text is **merged into the existing `run_end` payload**:
>    `payload.partial_text` + `payload.partial_round` + `payload.partial_truncated` (**the third key was added by #513**,
>    taking the truncation flag of the buffer's **body slot itself**, not the observation flag shared by both paths; in the **same INSERT** as the synthetic `run_end`,
>    `internal.js#runEndPartialKeys`, one helper shared by the six terminal points). **No new event row** was added, and there is no
>    DB-side constraint of 'at most one partial-body row per run' either — that constraint was already provided by the **existing**
>    `run_events_run_end_key (run_id) WHERE type='run_end'` (at most one `run_end` per run), so
>    form M therefore **adds no index and drops no index**; the once-planned partial unique index `run_events_run_partial_key`
>    was abandoned together with the row type it served.
> ⇒ The durable source of 'what this run said' is only two places: `round_end.payload.final_text` of completed rounds
>    + `run_end.payload.partial_text` of the half-round that was stopped; the history projection (portal.md §4.4a-1) reads only these two to assemble the body,
>    and when both are empty it emits a **placeholder synthetic item** (`placeholder: true`, the only landing point of #278's no-blank red line).
> **B/C's indexes and keys are all kept**: the `(run_id, client_event_id)` idempotency key still bears load for the durable tier (at-least-once
> redelivery is still pushed back as before), and the five indexes serve the rows that are still persisted — fragments not being persisted does not mean the indexes can give way to fragments.
> The cleanup of existing rows was completed in batches by migration `0033` (`FOR UPDATE SKIP LOCKED` + `SET LOCAL lock_timeout/statement_timeout`,
> **pure pruning: zero CREATE/DROP/ALTER in the statement region**).
> **Deployment order is a hard constraint**: `0033` changed the observation of 'leftover stream-tier fragments' from `RAISE WARNING` to **`RAISE EXCEPTION`**
> ⇒ **the code must ship first, then the migration**; if the order is reversed (an older portal still writing fragments into the DB) the migration fails rather than passing while unwell
> — a failure is replayable, not a dead end, but it will block stack startup.

**`run_end` uniqueness and origin (A4 final)**: `type='run_end'` is the last event within a run, **synthesized** by the portal inside the U2 terminal transaction (the worker no longer sends `run_end` through U3, runner-integration §7.6), and its `client_event_id` is the deterministic value `run_id:final:run_end`. The schema additionally has the partial unique index `UNIQUE (run_id) WHERE type='run_end'` (`run_events_run_end_key`), which guarantees that **even if client_event_id differs, each run has at most one `run_end`**; U2 terminal retries dedupe with `ON CONFLICT (run_id, client_event_id) DO NOTHING` (idempotent for the same payload).

> **Display-oriented history read path (issue #89)**: `GET /api/sessions/:id/events/history` (portal.md §4.4a) returns the whitelisted display events (tool cards / judge / round / compaction, etc.) in ascending seq order, so that after a refresh the front end rebuilds the display layer through the **same rendering path** as live SSE; runtime-semantics events (`run_end`/`usage`/`checkpoint`, etc.) are not sent down — history replay does not drive the runtime state machine.

> **Event ordering and attempt semantics (issue #8)**: `seq` is only a **replay cursor** (session-global, assigned in arrival order, strictly increasing; **since #502 gaps are allowed**, see below), **not** the logical order within a run; the logical order is encoded by `client_event_id`'s `(attempt, counter)`. The attempt component means that a new worker's counter resetting to zero after re-claim cannot collide with an old attempt's `client_event_id`. Out-of-order **arrival** does not affect correctness (per-event idempotence + self-containment); strict increase holds only for the `seq` cursor. See runner-integration §7.3/§7.5 for details.
>
> **After #502 'no holes' no longer holds; gaps are legal** (two sources: ① the stream tier does not assign `seq`; ② the write loop dropped
> the 'first `SELECT` to check for duplicates, then INSERT' pre-check, so a duplicate delivery burns a few `seq` values and is then dropped by `ON CONFLICT DO NOTHING`).
> `chat_sessions.last_seq` stays monotonic as before, `UNIQUE(session_id, seq)` still backs it, and **clients must not treat a gap as a reconnect trigger**
> (this #25 ruling was already in place before, and now it is an even harder fact).

### 1.13 `tool_calls` / `judge_decisions` / `approvals` / `artifacts`

- `tool_calls`: `call_id` maps to the event stream's `tool_call_id` (portal.md §5.3), `UNIQUE(run_id, call_id)`; **`call_id` is the external ID (canonical, see §1.19), `tool_calls.id` is an internal-only primary key (uuid), never exposed**; `result_digest` stores only a digest (the full result can be large); `approved` is tri-state (`NULL` = approval not involved). **Rows are upserted idempotently by portal at U3 event reporting** (`type='tool_use'` events `INSERT ... ON CONFLICT (run_id, call_id) DO NOTHING`, later `tool_result`/`tool_call_delta` events update derived fields, portal.md §9.10) — so the row necessarily exists by the time U10 creates an approval ticket.
  - **The `duration_ms` column (after #303)**: the column is still backfilled by U3's `tool_result` UPDATE (the write side is unchanged), but **since #303 (the old key `duration` retired after erix-agent 0.34.0) it is no longer read into the chat-stream DTO's `toolCalls[].durationMs`** — the latter now comes solely from the engine projection's `erix.durationMs` (the old "projection missing ⇒ fall back to the host `tool_calls.duration_ms`" branch was deleted, see portal.md §5.3). That fallback had been this column's **only** read point in the view layer; after #303 removed it, no product-code path consumes this column for display (the write side remains: U3 still backfills, together with the `tool_result` events in `run_events`, as a duration archive for history/audit).
  - **Cross-instance risk (#303)**: what was removed is compatibility for **reading old data** — **after instances holding data older than this release upgrade**, those old conversations (where the engine back then wrote no `erix.*`, only the top-level `duration` or the host `tool_calls.duration_ms`) will render tool durations as "unknown" (the frontend today simply shows nothing when `dur` is empty — **not an error**). ⚠ This covers only the **DTO face**: **event replay is a separate path** — the `tool_result` payload in `run_events` still carries the `duration_ms` of the time; the history API extracts payloads per a whitelist (`portal/src/http.js` includes `tool_result`) and returns them through `truncateHistoryPayload` (numeric fields are unaffected by string truncation), the frontend feeds history pages into the same dispatch and backfills **only when it finds the matching card** ⇒ do not state it as "old conversations always show unknown". The precise statement: when **both** the history `tool_result`s **currently loaded and linkable to a card** **and** the DTO projection **lack a finite duration**, that card **shows no duration** (the frontend does not render the word "unknown" — the cell is simply not rendered, see `StreamPanel.vue`; history paging defaults to 500 / caps at 2000, pages not loaded naturally supply nothing).
  - **Verifying the existing data (one re-runnable statement; do not treat numbers measured on one machine as conclusions)**: tool result blocks are **not at the top level of `record`**, they live on
    the blocks with `type = 'tool_result'` inside `record -> 'messages'[*] -> 'content'[*]`; the duration key is the
    `erix.durationMs` inside the block, and the old key is the top-level `duration` of the same block. Querying the top-level key by that path yields an always-0 **false negative** (hit this in practice).
    The five counts each answer one question (`tool_results` is the denominator; if it is 0 the question itself is mis-pathed and none of the other four numbers can be trusted):
    - `tool_results` —— the denominator.
    - `legacy_duration_key` —— number of blocks still carrying the legacy top-level key `duration` (redundant residue; does not imply changed behavior).
    - `legacy_only_no_engine` —— number of blocks with **only** the old key and no `erix.durationMs`: this is the one
      set that could change behavior once the runner's fallback is removed.
    - `no_engine_duration` —— number of blocks where **the projection cannot get a duration** (no `erix` object, or `erix.durationMs` is not a number that **can become a finite JS number**)
      ⇒ these cells already show "unknown" on the DTO face anyway; removing the fallback does not change their display.
    - `no_erix_object` —— number of blocks that lack even an `erix` **object**. ⚠ Do not read this merely as "old shapes from before engine 0.20.0":
      blocks where `erix` is an array, JSON `null`, or a scalar land here too — **shape and vintage do not map one-to-one**.
      ⚠ this CTE **does not filter by type**, so every `FILTER` must carry its own `b->>'type' = 'tool_result'`;
      omit it and you count `text` / `tool_use` blocks, getting a number **larger than the denominator** **with no error**.
    - The size relationships are **guaranteed by construction**: `erix_is_obj` false ⇒ `has_engine_dur` necessarily false ⇒ `no_erix_object ⊆ no_engine_duration`.
      Do not change the predicate back to "apply `?` directly to `b->'erix'`" — on an **array**, `?` means "member present", so a shape like `erix: ["durationMs"]`
      would be misjudged as "has a duration", and the relationship no longer holds.
      It is always `≤ no_engine_duration`; if the two are close, the existing data is dominated by old records.
    ```sql
    WITH blocks AS (
      SELECT t.run_id, b,
             -- Compute "does it have an engine duration" as a boolean first, and only honor erix's keys **when erix really is an object**:
             -- On an array, `?` means "member present", so a shape like `erix: ["durationMs"]` would count as having a duration.
             -- Both booleans must be COALESCEd: `jsonb_typeof(NULL) = 'object'` yields NULL, not false,
             -- and `NOT NULL` is still NULL ⇒ FILTER simply does not count it (the second layer of the same three-valued-logic trap).
             COALESCE(jsonb_typeof(b->'erix') = 'object', false)  AS erix_is_obj,
             -- "Has an engine duration" is computed by **what the projection can display**, not by key presence: `display-projection.js` only accepts
             -- finite numbers (`typeof === 'number' && Number.isFinite`). Blocks where the key exists but the value is a string or null
             -- already show "unknown" on the DTO face ⇒ counting by key presence would **underestimate** the blocks truly lacking a duration.
             (COALESCE(jsonb_typeof(b->'erix') = 'object', false)
               -- "Can the projection display it" is stricter still than "JSON type is number": jsonb can store 1e999 as numeric (the type still reads
               -- number), yet decoded to JS it is Infinity, rejected by display-projection's Number.isFinite ⇒ so compare one more order of magnitude.
               -- Use CASE rather than `A AND B`: AND does not guarantee short-circuiting; if the evaluation order changes, values like `'true'::numeric` error on the spot.
               -- The threshold takes the order 1e308, **far above any real duration**: the engine writes a wall-clock delta clamped by `Math.max(0, …)`,
               -- even a hundred years is only 3e12 ms ⇒ this gate only tightens on pathologically large numbers; it is **not** meant to replicate the last-bit boundary of Number.isFinite
               -- (the few roundable values near 1.7976931348623157e308 never occur in real data).
               AND COALESCE(CASE WHEN jsonb_typeof(b->'erix' -> 'durationMs') = 'number'
                                  THEN ABS((b->'erix' ->> 'durationMs')::numeric) < '1e308'::numeric
                                  ELSE false END, false))          AS has_engine_dur
      FROM transcript_rounds t
      CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(t.record->'messages') = 'array'
               THEN t.record->'messages' ELSE '[]'::jsonb END) m
      CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(m->'content') = 'array'
               THEN m->'content' ELSE '[]'::jsonb END) b
    )
    SELECT count(*) FILTER (WHERE b->>'type' = 'tool_result')                  AS tool_results,
           count(*) FILTER (WHERE b->>'type' = 'tool_result' AND b ? 'duration') AS legacy_duration_key,
           count(*) FILTER (WHERE b->>'type' = 'tool_result' AND b ? 'duration'
                                  AND NOT has_engine_dur)                      AS legacy_only_no_engine,
           count(*) FILTER (WHERE b->>'type' = 'tool_result'
                                  AND NOT has_engine_dur)                      AS no_engine_duration,
           count(*) FILTER (WHERE b->>'type' = 'tool_result'
                                  AND NOT erix_is_obj)                         AS no_erix_object
    FROM blocks;
    ```
    ⚠ **Three-valued logic is this statement's biggest trap**: `b->'erix'` is SQL `NULL` when the block has no `erix` key,
    so `NOT (NULL ? 'durationMs')` is still `NULL` and `FILTER` simply does not count it ⇒ **it misses exactly the oldest shape**
    (old blocks that lack `erix` entirely). Write the predicate as `NOT COALESCE(..., false)`, and only read keys when `erix` is an object;
    when you miss it the count is **off by an order of magnitude with no error** — so check the denominator first, then whether the two counts satisfy the containment relation above.
    ⚠ Do not treat `run_id` as the DTO's admission gate: `getSession` **fetches transcript rows by `transcript_key`** (
    the `WHERE transcript_key = $1` statement in `portal/src/sessions.js`); the view layer attributes rounds **that meet the attribution conditions** —
    the session has only one run and the round is not yet attributed — to that run (the `soleRunId` branch in `portal/src/session-view.js`)
    ⇒ **blocks with `run_id IS NULL` can also enter the DTO**. So "many blocks" does not mean "users will see a change", but
    what the `run_id`-joined filter over `runs` returns is **not the full blast radius** either.
    To judge the impact of **the host fallback removed this time**: its key is "the host `tool_calls` row's `run_id` + NUL + `call_id`",
    while the lookup uses **the runId on the DTO** (the run after the attribution above) ⇒ "this cell once showed a number" = "the block's
    `tool_call_id` finds a row of the same name in **that run**'s `tool_calls`, and that row's `duration_ms` is non-null".
    ⚠ Do not write "blocks with `run_id IS NULL` were never servable": after attribution they can still be hit; the boundary is **whether the call_id matches**,
    not the transcript row's own `run_id`.
    - The row count of `tool_calls.duration_ms IS NULL` is only **an observation**: since #303 the DTO no longer reads this column,
      the conclusion "it should be NULL" must be drawn via the `(run_id, call_id)` join above, not from this whole-table count alone.
- `judge_decisions`: persistence of judge events (`kind / action / decision`), same source as the `judge`-type events in `run_events`.
- `approvals`: **at most one approval ticket per tool call** (`UNIQUE(run_id, tool_call_id)`, where `tool_call_id` is the external `call_id`); a `CHECK` keeps `pending/expired` consistent with `decided_at IS NULL`; after a decision the runner's polling continues/terminates (portal.md §4.8). State machine in §2.3. ⚠️ The timeout semantics are settled (#10: `pending → expired`, tagged by portal, topology.md §4-L6); whether `tool_call_id` will be re-judged as a UUID awaits confirmation in #10.
- `artifacts`: registry of files produced by a run (since issue #64 R1, a **terminal artifact bundle registry**: `kind='worktree_bundle'` (**a legacy name**: after the D8 revision the bundle's content comes from the **project directory (worker cwd)** rather than the run worktree, but the value itself is a contract and is not renamed for that ⇒ see `ARTIFACT_KIND` in `portal/src/artifacts.js`), one row per run, `UNIQUE(run_id, kind)` (migration 0005), duplicate uploads get 409 without overwriting). `path` = a path on the portal's persistent volume (`ERIX_ARTIFACTS_ROOT/<runId>.tar.gz`; the original "path inside the container" registration idea was superseded by v1 bundle semantics), `size`/`sha` (sha256) describe the bundle itself, and `manifest` (jsonb, migration 0005) = the in-package manifest generated by agentd (file paths/sizes/sha256/`truncated` truncation markers), which portal extracts from `manifest.json` inside the tar and stores. Bundle contents: `diff.patch` (git diff HEAD) + snapshots of new files + `manifest.json`, capped at 20MB (`ERIX_ARTIFACT_MAX_BYTES`).

### 1.14 `usage_ledger` — usage ledger

Accounting rules are in §5 (⚠️ Q1/Q4). Structurally: `source` distinguishes `erix` (the engine's `onUsage`, one row per run, `UNIQUE(run_id, source)`) from `gateway` (pulled via gateway virtual keys, aggregated by `key_alias + day`, with `run_id` NULL because key granularity cannot reach a run) — spec §11.4 "both sets of numbers must be recorded".

### 1.15 `audit_log` — audit (append-only)

`actor_id` is nullable (system actions / unauthenticated forward-auth decisions); forward-auth **writes on every decision, pass or fail** (portal.md §2.7) — "who looked at which port, when" (principle two). Every local-admin login/operation forces audit + alert (spec §7.1).

### 1.16 `run_queue` — task queue (with leases)

Dispatch = **pull**: agentd long-polls `POST /api/internal/claim` (hold ≤30s ⚠️) plus portal-side NOTIFY/event wakeups; the push optimization is deferred to P2 (recommended inclination, ⚠️ awaits the decision-maker's confirmation, runner-integration §15-3). Claim / lease renewal / reclamation are all executed by portal through the internal API (D1': containers do not connect to the DB directly).

| Key field | Semantics |
|---|---|
| `container_id` | **the target container instance for dispatch at enqueue time** (a historical routing snapshot, for audit/reconciliation). **Claim eligibility no longer filters on it** (the container instance id changes after a rebuild) |
| `owner_container_id` | the container instance **currently holding the lease** (written at claim, cleared on release / reaper reclamation). Fencing uses `owner_container_id` + `claim_token` |
| `claim_token` | credential for this claim; run-level write requests carry `X-Claim-Token` and heartbeat U4 carries it per run; after a re-claim the old token is invalid (`lease_lost`) — **double-write protection** (runner-integration §4.2/§6.4) |
| `lease_until` | when the lease expires (lease 90s ⚠️, renewed with heartbeats); expiry allows re-claim (the claim SQL is in the schema.sql §8 comments) |
| `attempts` | number of (re-)starts already initiated (**+1 only when the claim succeeds**; returning to pending via the reaper or via U12 release does **not** increment, A1 settled); the crash-loop cap is `max_attempts` |
| `max_attempts` | crash-loop cap (default 3, `CHECK max_attempts >= 1`); `attempts >= max_attempts` and another crash → the run goes `failed` (`max_attempts_exceeded`) |

**Claim eligibility (issue #8; tightened by A2)**: based on the **stable FDE identity** (`user_id`, derived through run → session → user), **not on the container instance id** — after a container rebuild the new container (same user) can naturally claim queue rows that were dispatched at enqueue time to the old container; `owner_container_id` records the current holder while `container_id` keeps the enqueue-time target as an audit snapshot. **Claiming also requires `runs.status IN ('queued','running')`** — `cancelling` (the user already stopped it) and terminal states (`finished`/`failed`) never enter the claim result (A2). `run_id UNIQUE` (a run is enqueued at most once); a CHECK forces `claimed` rows to carry `claimed_at / lease_until / owner_container_id / claim_token`, plus `CHECK (attempts <= max_attempts)`; state machines in §2.4/§2.8.

### 1.17 `fde_networks` — FDE network registry (the IPAM truth, H-B D-10)

| Key field | Semantics |
|---|---|
| `fde_id` | → `users.id`, primary key: **one row per FDE** (one network per FDE) |
| `network_name` / `subnet` | both unique. `network_name = fde-<name>` (the docker network name); `subnet` is `10.200.<n>.0/29` (default pool) or `10.201.<n>.0/28` (large-FDE segment) |
| `prefix_len` | `29` or `28` (constrained by a CHECK); `/29` gives 5 container slots, `/28` gives 13 (`.0` network / `.1` gateway / last address broadcast, topology.md §3) |
| `gateway` | the network's `.1` (the host-side bridge endpoint; Traefik runs on the host network and reaches containers through it) |
| `pool` | `default` (`10.200.0.0/16`) or `large` (`10.201.0.0/16`); both segments are **reserved exclusively for FDE networks** (topology.md §2/§3). **Pool range ≠ allow-list range**: allow-list/source rules are derived precisely from each `subnet` (topology.md §5.1) |
| `state` | state machine in §2.6 |
| `revision` | a reserved network-aggregate version number (there are currently no network-aggregate outbox rows; if network-related derived publishing is introduced later, pair it using `route_revisions`' head pattern); **must not be conflated with `route_revisions.revision`** |

**Reuse semantics**: `subnet` is **globally unique** (not a partial index) — after offboarding `state → released` and the block becomes reusable, but before reuse portal must first **vacate that row** (`DELETE` the released record, or repoint its `subnet` to a new block; historical ownership is carried by `network.allocate` / `network.release` in `audit_log`) and only then assign it to a new `fde_id`. An existing network's subnet cannot be changed ⇒ scaling up = rebuild the network (data lives in the bind mount; containers are cattle).

### 1.18 `route_outbox` — route publishing outbox (issue #9)

| Key field | Semantics |
|---|---|
| `aggregate` / `aggregate_id` | aggregate type and instance id (e.g. `port_allocation` / `port_allocations.id`, `llm_binding` / `fde_llm_bindings.fde_id`) |
| `op` | `upsert` / `delete`; `delete` uses a **tombstone** (revision incremented + op=delete, the row is not physically deleted) |
| `revision` | monotonically increasing version within the aggregate; `UNIQUE(aggregate, aggregate_id, revision)` guarantees at most one row per aggregate per version (retries/duplicate deliveries are safe); **monotonicity is guaranteed by `route_revisions` (the per-aggregate version head)**, and the reconciler only publishes rows whose revision = the current head |
| `payload` | a snapshot of all facts needed to generate this route (hostname/url/backend IP etc.), frozen alongside the revision |
| `state` | state machine in §2.5 |
| `attempts` / `last_error` | publish-retry counter and the most recent failure reason |
| `claimed_at` / `lease_until` / `worker_id` | the `processing` lease fields: claim time / expiry time (lease 60s ⚠️) / worker identity; if not finished by expiry the reaper reclaims the row as `pending` (attempts+1, §2.5) |

**Semantics**: within a DB transaction portal writes the desired state (`port_allocations` / `fde_llm_bindings`) plus one row in this table, and **in the same transaction** increments `route_revisions.revision` via `SELECT ... FOR UPDATE`; **the Traefik file provider is asynchronous, idempotently derived state** (a PG transaction cannot encompass a file write). `delete` uses a tombstone; at startup routes are fully rebuilt from the DB (idempotent); the reconciler consumes the outbox with debounce/batch merging and atomically replaces the file after validating a temp file (topology.md §8). `route_revisions` is the "per-aggregate version head" (`PRIMARY KEY(aggregate, aggregate_id)`); `route_outbox.(aggregate, aggregate_id, revision)` relates to it in the same key space (not a foreign key: the outbox is append-only history, the head stores only the current maximum version).

### 1.19 `tool_outputs` — separate storage of full tool results (topology.md §9)

| Key field | Semantics |
|---|---|
| `run_id` / `tool_call_id` | the owning run and tool call; `tool_call_id` is the **external `call_id`** (aligned with `tool_calls.call_id`), with the composite foreign key `(run_id, tool_call_id) REFERENCES tool_calls (run_id, call_id)`; `UNIQUE(run_id, tool_call_id)` |
| `bytes` / `sha256` | byte count and sha256 (threshold decisions, quota, digest verification/deduplication) |
| `body` | the full tool result; **stored separately only past the threshold** — the event carries only `result_digest` + a reference (`tool_outputs.id`), so as not to blow up `run_events` |

> **The `tool_call_id` canonical rule (consistent across `tool_outputs` / `approvals`)**: external ID = `tool_calls.call_id` (the `tool_call_id` of the event stream's `tool_use`/`tool_result`/`tool_call_delta`, a string such as `tc_301`); `tool_calls.id` is the **internal primary key (uuid), never exposed and never entering API payloads**. Both tables relate through the composite foreign key `(run_id, tool_call_id) REFERENCES tool_calls (run_id, call_id)` (`tool_calls` has `UNIQUE(run_id, call_id)`).
> ⚠️ **The approval contract (issue #10)**: the timeout semantics are settled (`pending → expired`, tagged by portal, topology.md §4-L6); whether `tool_call_id` will be re-judged as a UUID still awaits confirmation in #10 — if it is, both `approvals` and `tool_outputs` are updated in step.

### 1.20 `fde_llm_bindings` — FDE ↔ LiteLLM virtual key bindings (spec §11.3, migration 0010)

| Key fields | Semantics |
|---|---|
| `fde_id` | → `users.id`, primary key: one row per FDE |
| `gateway` / `gateway_user_id` | Fixed to `litellm`; the LiteLLM user id lets later key rotations for the same FDE reuse the same user |
| `key_id` / `key_alias` | The LiteLLM key id and the business alias `fde-<fde_name>`, used for usage-reconciliation mapping |
| `state` / `generation` | State machine: see §2.7; `generation` is the virtual key generation (rotation +1, the old key is deleted in LiteLLM) |
| `revoked_at` / `rotated_at` | Revocation / rotation timestamps |
| `provider_id` | LiteLLM credential name (kept for old column-name compatibility; no foreign key to a local table) |
| `api_key` | Plaintext of the LiteLLM per-FDE virtual key, injected by portal into Traefik; upstream credentials exist only in the LiteLLM credential. `NULL` = not configured |
| `main_model_id` / `embedding_model_id` / `vision_model_id` | LiteLLM `model_info.id` strings (`text`, no foreign key); `main` must be an unblocked model that supports `tool_calling` and is a **conversational** model (`type` is `text` or `vision` — the latter is a conversational model that can see images, fix-261211-05); validated at the application layer |
| `main_model_name` / `embedding_model_name` / `vision_model_name` | The corresponding LiteLLM `model_name` (the alias used in data-plane request bodies); stored separately from `model_info.id` because the two are not the same identifier |
| `budget_usd` / `budget_period` | The per-FDE "periodic LLM budget (USD / period)" (migration `0047`, issue #719; refactored from the old `daily_budget_usd` into two columns: amount + period). `budget_usd` = `numeric(12,6)`, **nullable, no default**: `NULL` = that FDE has no limit (≠ 0; 0 would be treated by LiteLLM as "not a cent may be spent" and reject everything); it is pushed down to the key's `max_budget`, and is restored from this column when the key is re-minted (invariant 3, the DB is the truth / the key is disposable). `budget_period` = `text` enum `CHECK (budget_period IN ('1d','1mo'))` (`1d` resets at local midnight every day, `1mo` resets on day 1 of each month; passed through verbatim to LiteLLM `budget_duration`, portal never computes the period itself). **Paired NULL CHECK** (constraint name `fde_llm_bindings_budget_pair_null_check`): `CHECK ((budget_usd IS NULL) = (budget_period IS NULL))`, amount and period live and die together, ruling out the half-baked "amount without period" |

**Credential boundary (issue #117 phase 2)**: the upstream API key and `api_base` are managed by the LiteLLM credential; Station stores only the LiteLLM virtual key and never copies the upstream plaintext into its own DB. The virtual key is used by portal only for Traefik dynamic configuration (file mode 600); containers do not hold it; the admin API echoes a mask, and logs/audit/error messages contain no key. `llm_providers` and `llm_models` were renamed in migration 0010 to `llm_providers_retired` / `llm_models_retired` and kept for rollback and manual cross-checks; **these two retired tables were dropped by migration `0032` (issue #503)**, see the next paragraph for the ruling.

**Dropped retired tables (migration `0032`, issue #503)**: the three tables `llm_models_retired` / `llm_providers_retired` (created in 0002 as `llm_models` / `llm_providers`, renamed and kept in 0010) and `transcript_rounds_shape4_bak_20261027` (the manual backup fixture of the 2026-10-27 shape4 data fix, **not in any migration**, see `docs/ops/transcript-ledger-inspection.md` §7) have been dropped by `0032-drop-retired-tables.sql`. The drop was made only after both criteria held: **zero code references** (`grep -rn "llm_providers_retired\|llm_models_retired\|shape4_bak" portal runner scripts` hits only the two assertions in `portal/test/migrations.test.js` that test the **text of the 0010 file**) + **zero DB access** (the `last_idx_scan` that PG itself records stopped on the day of the 0010 rename); the latter is a **per-database** statistic, so other deployments must run it themselves before dropping (the SQL is in the migration's header comment). ⚠ **This is a one-way door**: after the drop, the path "replay that `RENAME` in 0010 to get the old catalog back" is gone, and the old provider rows / model-catalog rows / the `record_before` originals of that shape4 run **can only be restored from a dump** ⇒ before dropping you must `pg_dump` these three tables and file them in the deployment record. No impact on the read side: the truth of the model catalog lives in LiteLLM, and this table stores only `model_info.id` / `model_name` / the virtual key (no foreign keys).

**Enum literals left behind by the retired tables (the schema axis of `check:doc-impl` still shakes them out, #777 A5 registered explicitly)**: the two dropped tables above left two `CHECK`s in the migration surface, **no longer present in the database, but the literals are still the live ruling**:

| Retired `CHECK` | Values | The same ruling in the current implementation |
|---|---|---|
| `llm_providers.api_format` (`0002-llm-config.sql:23`, `NOT NULL DEFAULT 'openai'`) | **exactly one value** `openai` | The same-named hardcoding is still there: `toProvider()` in `portal/src/llm.js` writes each credential's `api_format` as the literal `'openai'` (the upstream format no longer enters the database, so it can only be a constant) — ruling: see portal.md §4.9-1 |
| `llm_models.type` (`0002-llm-config.sql:35`) | `text` / `embedding` / `vision` / `rerank` / `audio-tts` / `audio-stt` / `image-gen` (seven values) | **All seven values are still in use verbatim**: `LLM_MODEL_TYPES` in `portal/src/llm.js` is exactly these seven items, and `typeToMode()` maps them to LiteLLM's `chat` / `embedding` / `rerank` / `audio_speech` / `audio_transcription` / `image_generation` (the reverse mapping is in `modelType` (`portal/src/llm.js:119-128`, by explicit `type` → mode fallback → default `text`), e.g. `mode === 'image_generation' → image-gen`) — **the tables are dropped, the classification ruling is not**, it is now "the capability-type tag portal puts on a model", not a database constraint |

> These two rows reconcile **historical fact + current implementation**, they are not a call to "restore the old tables": `llm_providers` / `llm_models` will never appear in the database again (**two lines of evidence**: the migration chain `0010-litellm-bindings.sql:26-27` renames them to `*_retired`, and `0032-drop-retired-tables.sql:52,55` then `DROP`s them; **catalog queried live** `select tablename from pg_tables where tablename like 'llm%'` ⇒ **0 rows**, with only the three `macro_*` tables left in the same query), and `api_format` and `type` are **not** columns of `fde_llm_bindings` either (this table has only `provider_id` and the three `*_model_id` / `*_model_name`, see the §1.20 field table above). The old catalog rows themselves can only be restored from a dump (the one-way door in the previous paragraph).

**Change guard while runs are active**: if `PUT /api/admin/fdes/:name/llm` changes the credential or any model slot (a change to that slot rotates the LiteLLM key allowlist) while a run is active (queued/running/cancelling), it returns `409 active_run_conflict`; it goes through only when the admin explicitly passes `force: true`. The same binding is an idempotent retry, it does not mint a key or write an outbox row twice. The upstream API key cannot be submitted through the FDE binding API; it must be updated at the LiteLLM credential management entry.

### 1.21 `preview_grants` — Preview grant credentials (portal.md §2.7/§2.8)

forwardAuth looks up this table by "the hash of the preview token", resolves `user_id`, and then makes the exposure decision (**it does not resolve `cookie.sub`; the old ruling is void**); only portal's own session login state queries `login_sessions` (§1.2), which is unrelated to this table. Two kinds of credential: `kind='ticket'` (one-time preview ticket) and `kind='session'` (host-only preview cookie).

| Key fields | Semantics |
|---|---|
| `token_hash` | Unique; `sha256(token)`, plaintext is not stored (same ruling as `login_sessions.token_hash`) |
| `user_id` / `allocation_id` | The credential's **subject (the identity granted access)** and the target allocation (`allocation_id → port_allocations.id`); `user_id` is the identity the exposure decision is made on (≠ the issuer, see `issuer_id`) |
| `issuer_id` | The ticket's **issuer** (a logged-in user, `→ users.id`); a session is system-derived and **nullable** (portal.md §2.7/§2.8 B4). An ordinary FDE self-signing = issuer = subject = owner; an admin signing for someone else's private = subject = admin, issuer = admin |
| `parent_ticket_id` | ticket→session link (`→ preview_grants.id` self-reference, **nullable**): the session row points at the ticket it was derived from; ticket rows are `NULL`. The safe-replay branch queries the derived session by `parent_ticket_id=$ticket_id` (portal.md §2.7 step 6) |
| `kind` | `ticket` (one-time) / `session` (host-only preview cookie, rolling renewal) |
| `state` | `active / used / revoked / expired` (state machine: see §2.4); `used` exists only for tickets (`CHECK (kind='session') = (used_at IS NULL)`) |
| `expires_at` | TTL deadline: ticket **60s** ⚠️, session **15min** ⚠️ rolling (portal.md §2.8) |
| `used_at` | Set atomically in the same transaction as the ticket's first successful check (single use, replay → `403 preview_ticket_used`) |
| `revoked_at` | Explicit revocation / allocation `released` / user `disabled` (portal.md §2.8/§2.9.3) / **logout of the issuing session (#429, reclaimed along the `login_session_id` lineage, §2.4)** |
| `last_seen_at` | The session's most recent successful check (refreshed by rolling renewal) |
| `login_session_id` | **Credential lineage (#429, migration 0025)**: the login session that issued the credential (`→ login_sessions.id`, `ON DELETE SET NULL`, nullable and not backfilled); written when a ticket row is issued, and inherited from the ticket's value when a session row is exchanged. Logout revocation hits along this column (portal.md §2.4); the column is missing a value (pre-existing rows) = logout cannot save it, it relies on the TTL expiring naturally |

**Coupling with allocation release**: an allocation is soft-deleted (`state → released`); in the release transaction the portal application layer sets that allocation's `active` credentials to `revoked` **in the same transaction**; as a double safeguard forwardAuth re-queries the allocation `state` on every request (portal.md §2.8). The foreign key is a plain reference (no cascade): before an allocation is physically deleted (the reaper hard-deletes expired `released` rows, §4), the rows of this table referencing it must be cleared first (the grant reaper deletes expired/revoked/consumed rows first, or deletes explicitly by `allocation_id`). `expired` is lazily tagged by the reaper on a schedule; the forwardAuth validity check queries both `state` and `expires_at > now()` (the window before tagging is still rejected, double safeguard).

### 1.22 `materialize_revisions` / `materialize_outbox` — User-space materialization outbox (A7 finalized)

Isomorphic to `route_outbox`/`route_revisions` but **a separate table** (`route_outbox` is not reused, to avoid contending with the routing reconciler over the same row/same lease/same key space). The aggregation key = **FDE** (`fde_id` = `users.id`), see user-space.md §7.1 and schema.sql §9 for details.

| Key fields | Semantics |
|---|---|
| `materialize_revisions.fde_id` | Primary key: one version head per FDE |
| `materialize_revisions.revision` | The materialization version head of that FDE, monotonically increasing |
| `materialize_outbox.fde_id` / `revision` | The aggregation key and version; `UNIQUE(fde_id, revision)` (at most one row per FDE per version) |
| `materialize_outbox.op` | `upsert` / `delete`; `delete` uses a tombstone (revision incremented + op=delete, the row is not physically deleted) |
| `materialize_outbox.state` | `pending / processing / published / failed` (state machine same as `route_outbox`, §2.5 isomorphic semantics) |
| `materialize_outbox.attempts` / `lease_until` / `worker_id` | Materialization lease and retry: claiming `pending→processing` writes `claimed_at/lease_until/worker_id`; on success `published`; on failure `attempts+1` returns the row to `pending` for backoff retry; when exhausted `failed` + alert; crash recovery is handled by the reaper reclaiming expired `processing` rows |

**Consumption semantics (snapshot isolation + serialized per FDE + latest-wins)**: the materializer claims only rows with `revision = materialize_revisions.revision` (the head) (`FOR UPDATE SKIP LOCKED`); rendering takes **the current DB desired state re-read** as its sole input (a pure function, it does not depend on payload deltas), so per FDE only one head is claimed at a time → concurrent materialization for the same FDE is naturally serialized; late-arriving old events / old tombstones with `revision < head` are dropped outright (latest-wins). Deleted files (project deleted → that project's `ports.json`/`.erix/AGENTS.md`/`.gitignore` etc.) are cleaned up on disk by the materializer at consumption time (user-space.md §7.1).

### 1.23 `schema_migrations` — Migration ledger (A6 finalized)

`version text PK` / `checksum text NOT NULL` / `applied_at timestamptz NOT NULL DEFAULT now()` (deploy-contract.md §3). This file (schema.sql) is the baseline, recorded as `version='0000_baseline'`; the baseline's checksum is written by the migration runner with the real sha256 after it applies the baseline (a file cannot contain its own hash, see schema.sql §10 for the sentinel value). Writer = the migration runner (`station_platform`); reader = portal readiness (`station_portal` reads only this table, deciding "migrated to head" — compared against the actual migration head: the baseline + all versions in `deploy/migrations/*.sql`).

### 1.24 `login_pending` — Pending token of the first step of two-step login (portal.md §2.2)

After the password check succeeds it issues **only** a short-lived `pending_token` (120s by default, consumed once) and **issues no cookie**; only after `/api/auth/login/totp` verifies the TOTP successfully does it create `login_sessions` and deliver the session cookie.

| Key fields | Semantics |
|---|---|
| `token_hash` | `sha256(pending_token)`, unique; **only the hash is stored, not the raw token** (same ruling as `login_sessions.token_hash`) |
| `user_id` | Bound to the user (`→ users.id`); the token cannot be used across users |
| `expires_at` | Short-lived TTL (120s by default); consuming after expiry fails → `401 pending_expired` |
| `used_at` | Single-consumption marker: atomic `UPDATE ... SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL AND expires_at > now()`, 0 rows affected = expired / already used / does not exist |
| `auth_epoch` | bigint `NOT NULL DEFAULT 0` (migration `0056`, issue #1087): carries the authentication version number **captured at the password step** down to step two, so `consumePendingToken` returns it and the session is minted against **that** value — the login path must **not** re-read `users.auth_epoch` before creating the session (a re-read would pick up a reset that landed after the password check and let a session be minted out of a stale proof). Password changes also void every unconsumed pending row of that account (`UPDATE login_pending SET used_at = … WHERE user_id = … AND used_at IS NULL`, same transaction as the bump), which is what stops an attacker's half-finished login after an admin reset |
| `verified_factors` | text `NOT NULL DEFAULT ''` (migration `0063`, issue #1214): the factors **already passed** under this pending token, comma-separated (`password`, `email_code`, `totp`), empty string = none. Step two merges into it atomically via `recordVerifiedFactor` (`auth.js`), the dedup itself living inside the SQL (`(',' || verified_factors || ',') LIKE '%,' || $2 || ',%'`) so concurrent steps cannot lose an entry. The caller then recomputes the required set from today's facts and calls `consumePendingToken` only once **every** factor is present (conjunctive model, portal.md §2.3) |
| `auth_policy_epoch` | bigint `NOT NULL DEFAULT 0` (migration `0063`, issue #1214): the value of `users.auth_policy_epoch` captured when the pending was minted. If the two differ at step two (the admin changed a login authentication switch in the meantime) the pending is refused with `401 pending_expired` and the person goes through step one again |
| `created_ip` / `created_ua` | Origin of issuance (audit/troubleshooting) |

Writer = portal (login step one); consumer = portal (login step two, single atomic consumption).

### 1.25 `idempotency_keys` — Idempotency-key ledger for write operations (portal.md §1.4)

> **Source: the incremental migration [`deploy/migrations/0001-idempotency-keys.sql`](../../deploy/migrations/0001-idempotency-keys.sql) (the only source)**.
> The baseline `docs/data/schema.sql` has been frozen since P1 and **does not contain this table** (changing the baseline would break the checksum of `0000_baseline`, see deploy-contract §3.3).
> That is: a new database does not get this table from the baseline, it must apply the migration (`cli.js migrate` / `MIGRATE_ON_START=1`).

Optional `Idempotency-Key` deduplication for POST write endpoints: a repeated submission with the same `(user_id, endpoint, key)` returns **the first result** and produces no duplicate side effect (the only current user is `POST /api/sessions/:id/messages`, preventing a network resend from creating two user messages).

| Key fields | Semantics |
|---|---|
| `PRIMARY KEY (user_id, endpoint, key)` | Idempotency key space: isolated by user + **the concrete endpoint (including path parameters)** + the client key (the same key does not cross sessions) |
| `request_hash` | `sha256` of the canonicalized request body (`content` + `attachments[{kind,path,name}]`); hit but mismatched → `409 idempotency_key_reuse` (side effects are not executed twice) |
| `state` | `'in_progress'` placeholder row → completion row `'done'` (default). **Placeholder first, then execute**: among concurrent requests with the same key only one can take the placeholder; an `in_progress` older than 5 minutes (`IDEMPOTENCY_IN_PROGRESS_STALE_MINUTES`) is treated as residue from a crashed holder and can be UPDATE-d back by a later request (otherwise that key is pinned forever by one crash) |
| `claim_token` | **owner fencing** identifier: `crypto.randomUUID()` is written when the placeholder is taken or seized back (a seize-back rewrites it). The ledger transition to `done`, the back-fill, and the release all carry the `AND claim_token = $` condition, so a late write by an old holder that has been seized back always affects 0 rows (the old holder's `record` hits 0 rows → `409 idempotency_conflict`, and its business transaction rolls back). A `done` row keeps the value of the last placeholder take |
| `status_code` / `response` | The status code and response body of the first response, returned verbatim on replay (`POST .../messages` = `202`); **the placeholder row is NULL** (the result has not been produced yet, replay only reads `done` rows, so a placeholder state is never replayed). Write timing: **in the same transaction** as the business write (the fn calls `record(client, …)` inside its own transaction, portal.md §1.4), so there is no window of "ledger row present but business write absent" |
| `created_at` | Dual purpose: ① TTL basis — the hit check carries `created_at > now() - interval '24 hours'`; ② the basis for the `in_progress` staleness check. Expired rows are physically `DELETE`d by the portal reaper at low frequency (≈1h) (`idempotency.js` `purgeExpired`); `idempotency_keys_created_idx` serves that scan |

Concurrent requests with the same key (first come, first served): a later request during the placeholder window (< 5 minutes) → `409 idempotency_conflict` (`retryable: true`, the fn is **not executed**); if execution throws → the placeholder row is deleted to release the key; a resend after the first execution completed → replays the first result. **Accounting and the business write share one transaction** (`record()` inside the fn's transaction) → at most one side effect per key; callers not wired to `record` fall back to the "back-fill after the business commit" path (a residue window remains, portal.md §1.4). Writer = portal (HTTP-layer wrapper, `portal/src/idempotency.js`); reader = likewise only this table for the hit check (no other consumer, it does not take part in SSE/state machines).

### 1.26 `git_hosts` — Git host registry (issue #118)

The source is [`deploy/migrations/0011-git-hosts.sql`](../../deploy/migrations/0011-git-hosts.sql); the baseline is frozen and is not written back into `schema.sql`.

| Key fields | Semantics |
|---|---|
| `provider` | Supports `gitea` / `github` / `gitlab`; the CHECK keeps `azure`, but the current portal API explicitly refuses to create an Azure host |
| `base_url` | API root of the Git service; only `http(s)` URLs without URL credentials, query, or fragment are accepted |
| `admin_key` | Optional admin credential. Used only for Gitea/GitLab to create accounts on behalf of users and mint tokens; the API echoes a mask only and it never enters logs/audit. `CHECK ((mode='minted') = (admin_key IS NOT NULL))` guarantees key and mode agree |
| `mode` | Computed automatically by the application from provider capability and the admin key: minting supported and a key present → `minted`; otherwise `per_fde_pat` |
| `enabled` | Once a host is disabled it cannot be used for new FDE provisioning; existing bindings are kept |

### 1.27 `fde_git_accounts` — Binding of an FDE to a remote Git account (issue #118)

Each FDE binds at most one registered host; the references of this table are checked before a host is deleted. `token_ref` is the remote token ID (for revocation), not the token content; `remote_login` records only the remote username. While `per_fde_pat` waits for an admin to set credentials both may be empty; the PAT content is written only into the FDE user space's `.git-credentials` and never lands in the database. After credentials matching the host are set, the user's state recovers from `awaiting_credential` to `active`.

### 1.28 `fde_offboarding` — FDE offboarding tasks (issue #110)

Created incrementally by `deploy/migrations/0013-offboarding.sql`; there is no foreign key to `users`. The user row and the offboarding record are kept permanently, for long-term auditing.

| Key fields | Semantics |
|---|---|
| `fde_id` / `fde_name` | The stable ID and the name snapshot of the user being offboarded; the workspace sweep uses only names from completed tasks and validates them against the real path |
| `state` / `steps` | `pending → running → done` or `failed`; JSONB stores the state of each idempotent step, an admin retry resets only the failed steps |
| `attempt` / `last_error` | Each claim increments the attempt count; the most recent failure reason serves troubleshooting in the admin console |
| `workspace_purge_after` | Stays `NULL` when `ERIX_WORKSPACE_RETENTION_DAYS=0` (the default); only an explicit positive number sets an expiry time. The due sweep deletes only the workspace directory; the user, the Git bindings, this task and all other DB rows are kept permanently |

### 1.29 `queued_inputs` — What is said while the run is going (issue #370, migration 0024)

While a task is running the user keeps talking as usual; what they say goes in here first, **not into `messages`, not into `transcript_rounds`**.

| Key fields | Semantics |
|---|---|
| `kind` | `steer` (**steering**: the current round runs to completion and stops, then this utterance continues) \| `follow_up` (**queuing**: sent in order after the current task ends normally). Exactly these two values, nailed down by a CHECK |
| `status` | `pending → delivering → delivered`; `pending → recalled` (the user takes the whole queue back); `discarded` (a reserved slot, the current implementation never discards). **`delivering` is not decoration**: claiming and creating the run span two commits (`postMessage` opens its own transaction and locks `chat_sessions`, calling it inside that transaction would self-lock), so in between there must be a visible state "already claimed", otherwise concurrent terminal-state dequeuing would deliver the same row twice. That `delivering → delivered` push of `queue_update` carries an extra `delivered_run_id` (portal.md §5.3, kind 17) — that is the **only push path** by which the frontend learns "there is a run it did not send itself" (normally it learns of an active run only from the POST response or the session detail, and queue delivery goes through neither)|
| `position` | `bigserial` — the truth of FIFO. Not `now()`: enqueues within the same millisecond must still have a definite order, and it must not depend on the clock |
| `interrupted_run_id` | Only for `steer`: the run it **interrupted** at the moment it was enqueued. **The sole criterion for "is this abort a steering action, or did the user press stop"** — hence the run state machine has zero changes (no new status, no new termination reason), and the decision falls entirely on the queue side |
| `run_id` | The run it triggered after successful delivery |
| `claimed_at` | The moment it enters `delivering`. **Once expired (`CLAIM_STALE_MS` = 60s, converted server-side with `make_interval`) it can be re-claimed** — the criterion is written into both the pick of the dequeue scan and the claiming CAS, two statements (both places must use the same criterion, otherwise "it can be selected but never claimed"). Why this criterion exists: claiming and creating the run span two commits, so one crash in between leaves that row stuck in `delivering` — neither delivered, nor taken back (`recall` only touches `pending`), and it still counts against the 20-row cap, with no clue at all in the UI. **The criterion lives in SQL, and the fake pool of the unit tests implements its own JS copy of the same criterion ⇒ behavior tests cannot reach it**, hence a separate source-level assertion (`queued-inputs-wiring.test.js`; the mutation "pick reverted to recognizing only pending" was measured to go red, prior case: the dead-fiber wire of #331)|

**Why it lands in the DB instead of copying pi's in-memory queue** (`pi-agent-core` `Agent.steeringQueue`): pi's queue disappears with the process (its own comment: "dead wrapper (no state) means the queue is gone"), whereas this site's invariant 3 "the DB is the state truth" + containers are disposable ⇒ what users type in must not vanish with the process or the page. Measured symptoms: closing the page = that utterance evaporates; a container restart = the whole queued line is gone.

**Red line**: enqueuing **writes only this table**. Writing `messages` ahead of time would break #77 P3 PR②b B2's "`messages` = pure anchor rows"; calling `appendUserInputTurn` ahead of time is worse — **an utterance not yet spoken** enters the model context and gets rendered by the read side as already sent. Only at delivery does it go through `postMessage`, the single send path (#261B).

**Delivery decision** (`drainQueuedInputs`, driven by the **five** production points of a run's terminal state; missing one jams the queue): the queue head is `steer` ⇒ deliver unconditionally; the queue head is `follow_up` and the terminal state is normal (`end_turn` / `no_tool` / `judge_done`) ⇒ deliver; `follow_up` + `aborted` and **there exists `kind='steer' AND interrupted_run_id = this run`** ⇒ deliver (the user's intent is exactly to keep talking); everything else (the user pressed stop / `failed` / `persistence_failed` / `max_rounds_cap`…) ⇒ **do not deliver, leave it in the queue** — do not burn a queued utterance on a broken run. A container-liveness gate is added on top: the container is not running ⇒ do not deliver and **do not drop**, the snapshot carries `blocked='container_not_running'` so the UI can state clearly "why it has not been sent yet".

### 1.30 `login_email_codes` — second login factor "email verification code" (issue #449, migration 0026)

> **Source: the incremental migration [`deploy/migrations/0026-login-email-codes.sql`](../../deploy/migrations/0026-login-email-codes.sql) (the single source)**.
> The baseline `docs/data/schema.sql` is frozen and **does not contain this table** (changing the baseline breaks the `0000_baseline` checksum, see deploy-contract §3.3).

TOTP is opt-in (an empty `users.totp_secret` skips the second factor), and no account on the live fleet has enrolled TOTP ⇒ login effectively has only the password layer. This table adds the second layer for accounts with "TOTP not enrolled": once the password passes, issue one 6-digit email verification code (portal.md §2.3a), and only create `login_sessions` after it verifies. **One row per code**; under the same `pending_token`, the "latest unconsumed row" is the currently valid code. **One code serves exactly one pending at any moment**: repeated password steps within the window (#737) mint no new code and send no new mail — instead the old code's `code_hash` is copied verbatim onto the newly created pending (= insert a new row + immediately `consumed_at` the old row to void it); `expires_at` and `attempts` **travel with the code, never refreshed or extended by the pending** (repeated logins must not extend the code's life indefinitely, and the attempt budget must not double because of reuse).

| Key field | Semantics |
|---|---|
| `pending_token_hash` | `sha256(pending_token)`, the same value as `login_pending.token_hash` (**no FK**: `login_pending` rows get consumed/expired as the session is established, while the code rows must stay as audit evidence) |
| `code_hash` | hex of `sha256(6-digit numeric code)` — **only the hash is stored, never the plaintext**; audit records only the first 12 digits (`code_hash_prefix`) |
| `created_at` / `expires_at` | the issue time and the TTL (default 600s, `EMAIL_CODE_TTL_SECONDS`). Both verification and successful consumption carry the `expires_at > now` predicate. **A row is inserted only "after the mail was sent successfully"** (send failure ⇒ zero rows, and failed retries are not bound by the resend cooldown) |
| `attempts` / `max_attempts` | per-code verification-failure count and cap (default 5, `EMAIL_CODE_MAX_ATTEMPTS`). **A wrong code only increments attempts; it never burns the `pending_token`**; when `attempts + 1 >= max_attempts`, the very same statement writes `consumed_at` to void the code |
| `resend_count` | cumulative resend count for the same `pending_token` (cap defaults to 3, `EMAIL_CODE_MAX_RESENDS`); the cooldown defaults to 60s (`EMAIL_CODE_RESEND_COOLDOWN_SECONDS`) and is computed from the "most recent row's `created_at`" |
| `consumed_at` | single-use consumption marker: written in three places — **successful verification** (atomic `UPDATE … RETURNING id`), **voiding the old code on resend**, and **attempts exhausted**. `NULL` = may still be valid |
| `created_ip` / `created_ua` | issuing origin (audit/troubleshooting), same convention as `login_pending` |

Index: `login_email_codes_pending_idx (pending_token_hash, created_at DESC)` — there are only two read paths (fetch the latest unconsumed row / fetch the latest row to compute the cooldown), both located by pending.

Writer = portal (issues the code at the first login step, resends per §2.3b); reader/consumer = portal (the second login step). **There is no second consumer** (it takes no part in SSE and affects no state machine).

### 1.31 `mail_settings` — mail channel configuration (issue #449, migration 0026, single-row table)

> Same as above: comes from the incremental migration `0026-login-email-codes.sql`; the baseline is frozen and is never written back to `schema.sql`.

**Why it lands in the DB instead of env**: the SMTP host/credentials/sender are things ops changes routinely (changing env means rebuilding the container), and a password in env spreads through compose files and the process environment. Read side `portal/src/mail-provider.js`: read one row + a 60s cache; **a read failure degrades to "not enabled" + warn** (login fail-opens to password-only; the whole site must never be locked out).

| Key field | Semantics |
|---|---|
| `id` | always `1` (`CHECK (id = 1)`): a constraint turns "only one row may exist" into a DB fact, not application self-discipline |
| `transport` | `'disabled'` (default) \| `'smtp'`; anything other than `smtp` never sends mail |
| `smtp_host` / `smtp_port` / `smtp_secure` | relay address and port; `secure=true` = implicit TLS (the 465 shape), otherwise STARTTLS |
| `smtp_user` / `smtp_password` | **both nullable** (an internal relay often allows by source IP and needs no authentication). The password is a **plaintext column**: the target is an internal email relay and the password is not high-value, the same convention as `git_hosts.admin_key` (migration 0011); **the API / audit / logs never return the plaintext password**. If it ever moves to public SMTP, add an encrypted column (a separate migration) |
| `smtp_from` | sender. When `transport='smtp'`, a CHECK forces it non-empty together with `smtp_host` (a half-config must not land in the DB) |
| `connection_timeout_ms` / `greeting_timeout_ms` / `socket_timeout_ms` | three timeouts (defaults 10000 / 10000 / 20000), mapped directly to nodemailer's options of the same names |
| `updated_at` / `updated_by` | last-modified time and admin id (**no FK**: deleting a user must not be blocked by the settings row; audit relies on `updated_at` + logs) |

Writer = the admin API (`GET/PUT /api/admin/mail/settings` + `POST /api/admin/mail/test`, delivered: `portal/src/mail-settings.js`, contract `docs/api/portal.md` §4.12; after landing in the DB it calls `mailerProvider.invalidate()` so the 60s cache drops immediately); reader = the portal login mail-send path (`mail-provider.js`, 60s TTL). Ops kill switch: `MAIL_TRANSPORT=disabled` (env) — when true, **this table is not read at all** and nothing is ever sent.

### 1.32 `tls_certificates` — admin-console certificate audit/history (issue #456, migration 0027)

> Same as above: comes from the incremental migration `0027-tls-certificates.sql`; the baseline is frozen and is never written back to `schema.sql`.

⚠ **This table is not the source of truth**: the currently effective certificate is **the file on disk** (`<TRAEFIK_DYNAMIC_DIR_HOST>/certs/tls.{crt,key}`); Traefik only recognizes the file. This table only answers "who installed what, when", for history and troubleshooting; when it disagrees with disk, **disk wins** (`GET /api/admin/tls` is a DTO assembled by reading disk).

**Why the private key is not here**: the private key lands only on disk (mode 600, owner = the Traefik process uid); it never enters the DB / logs / audit / responses (#456 red line). Therefore this table has **no PEM column at all** (the 0027 case in the unit test `portal/test/migrations.test.js` pins it column by column).

| Key field | Semantics |
|---|---|
| `subject_cn` / `sans` / `issuer_cn` | the leaf certificate's subject CN, the DNS names in the SAN (`text[]`), and the issuer CN. The CN is nullable (modern certificates may have only SANs) |
| `not_before` / `not_after` | validity window (read from the certificate, not the upload time) |
| `fingerprint_sha256` | **uppercase, colon-separated**, same shape as Node's `X509Certificate.fingerprint256` / `getPeerCertificate().fingerprint256` ⇒ "certificate on disk == real handshake == ledger" can be compared character by character |
| `kind` | `'upload'` (upload/update) \| `'rollback'` (roll back to `certs/prev/`). A CHECK pins the two states; a third source must not sneak in |
| `uploaded_by` | the admin who acted (`ON DELETE SET NULL`: deleting a user must keep the history rows, and must not trip the FK) |
| `uploaded_at` | time recorded into the ledger; the index `tls_certificates_uploaded_at_idx (uploaded_at DESC)` serves "what was installed most recently" |

Writer = the admin API (`PUT /api/admin/tls` → `kind='upload'`; `POST /api/admin/tls/rollback` → `kind='rollback'`, `portal/src/tls-cert.js#recordCertificateRow`); readers = currently **ops/history queries only** (the product-side GET reads disk, not this table).

---

### 1.33 `macro_templates` / `macro_assignments` / `macro_runs` — the event platform's three tables (issue #524, migration 0035)

> Same as above: comes from the incremental migration `0035-macro-platform.sql`; the baseline is frozen and is never written back to `schema.sql`.
> **Data-layer status quo**: `portal/src/macros.js` is the write entry for the three macro tables; there is no timer and no scheduler ("proactive execution when the time comes" is W2, still not done). ⚠ The early note "no panel routes / the `notifications` landing surface is W3" **is stale**: the `notifications` table **has been created** by migration `0037`, and `portal/src/http.js` already serves the notification read API (`GET /api/notifications`, `/api/notifications/unread-count`, `/api/notifications/:id/read`, routed through `macroRoutes.notifications*`). ⚠ That only amounts to "the notifications table + the read-side API have landed"; it **does not mean notification scheduling/dispatch is fully implemented** (proactive generation and push are still among the undone parts).

**Why three tables instead of one**: templates are reusable by many people, subscriptions must be re-targetable (change the person / the scope), and execution records must be auditable forever —
the three have entirely different lifecycles and writers (admins change templates / users change subscriptions / the scheduler only appends to the ledger).
The reason it lands in the DB instead of process memory is the same as invariant 3 (the DB is the state truth) + invariant 4 (containers are cattle):
the scheduler process can die or be replaced at any time; as long as these three tables exist, it can resume claiming and bookkeeping after a restart.

| Table | Semantics | Idempotency key / key constraints |
|---|---|---|
| `macro_templates` | **what to do**: `kind` (four kinds: `run-notify` / `run-silence-alert` / `run-review` / `scheduled-task`) + `name` + `params` (jsonb: the four parameter sets are disjoint; scattering them into columns would make every column meaningful for only one kind) + `audience` (`all` / `admin`) + `scope` (`session` / `user`) + `enabled` + `created_by` (nullable: built-in templates have no creator) + `deleted_at` (soft delete) | `CHECK` pins `kind` / `audience` / `scope`; `name` must not be blank |
| `macro_assignments` | **for whom, in which scope, until when**: `template_id` + `user_id` + `session_id` (only given when `scope='session'`) + `cwd` (restricts the project directory; v0.1.x wrote "restricts the worktree"; after the D8 revision cwd = `~/projects/<name>`. NULL = unrestricted) + `until` (expiry time) + `enabled` + `last_evaluated_at` (W2's "how long since it was last looked at" criterion) | `UNIQUE NULLS NOT DISTINCT (template_id, user_id, session_id, cwd)` (PG15+). **This one is the only defense against duplicate subscriptions**: under default UNIQUE semantics NULLs are never equal ⇒ `scope='user'` (both columns NULL) could be subscribed unlimited times by the same person. `template_id` → `ON DELETE CASCADE` |
| `macro_runs` | **whether it ran, and how it turned out** (the execution ledger, append-only): `anchor` (the identifier of the event that triggered it) + `bucket` (dedup bucket) + **`criterion` (which criterion summoned it: `terminal` / `silent` / `tick` / `mechanical` / `semantic`; never rewritten once written)** + **`status` (lifecycle: `pending` → `running` → `done`/`failed`, or `skipped` / `superseded`; it advances)** + `verdict`/`verdict_raw` (normalized reading vs the model's raw words; stored separately so things can be recomputed after the normalization changes) + `reason` / `remediation_text` + `skipped_reason` (all nine gates enumerated, including `review_unavailable`, see §2.4) + `started_at`/`finished_at` + `child_session_id`/`child_run_id` (the session and run derived when a macro actually runs, `ON DELETE SET NULL`: when the session is reaped the ledger must stay) + `depth`/`parent_macro_run_id` (blocks infinite self-derivation) + `snapshot_id`/`worktree_path` (scene references, **deliberately no FK**: snapshots are reclaimable and SET NULL would sever the audit chain. **Since #690 neither column is written**, only historical data remains; review reads the live directory instead ⇒ [`../design/event-platform/08-watch-and-review.md`](../design/event-platform/08-watch-and-review.md) §5.1) | `UNIQUE (assignment_id, anchor, criterion, bucket)` = the idempotency key, which `macros.js#claimMacroRun`'s `ON CONFLICT DO NOTHING` depends on directly. **All four columns never change once written; `status` is not in the key** (see "the two axes must stay two columns" below). `assignment_id` → `REFERENCES macro_assignments(id)` **with no ON DELETE**: unsubscribing must not erase history (a subscription with a ledger can only be disabled) |

**Three conventions (the three hard semantics of `portal/src/macros.js`; read them before changing the code)**:

**The two axes must stay two columns (a design change from issue #524; do not merge them back)**: `criterion` answers "who summoned this trigger",
`status` answers "where this run got to". Originally one column `state` carried both meanings ⇒ the idempotency key carried it, so after one ledger row
`pending → running → done` **the key slot freed up**, and the same trigger could be claimed again ⇒ idempotency breaks.
Now: the five criterion values (`terminal` a run enters a terminal state / `silent` silent alert / `tick` scheduled polling /
`mechanical` M9 mechanically decidable / `semantic` M9 needing a model verdict) never change once written and enter the idempotency key;
the six lifecycle values advance and stay out of the key. The migration's guard catches three regressions: `criterion`'s CHECK missing M9's two routes,
a `state` column still left in the DB, and `status` mixed into the idempotency key — all three have been verified against a real database to "always blow up on the counterexample".

1. **Claiming is `INSERT … ON CONFLICT DO NOTHING RETURNING id`**; nothing inserted returns `null` (an idempotent hit).
   Written as "SELECT first, then INSERT", concurrency would have two schedulers each insert a row and the same event run twice — the unique index becomes decoration.
   "subscription missing / disabled / expired" also returns `null` (eligibility is decided by the `WHERE EXISTS` in the very same statement),
   do not use claiming as an existence probe.
2. **Template deletion has three branches** (piece 07 §2.3; the decision and the deletion run **in the same transaction** + the template row locked `FOR UPDATE`):
   zero references ⇒ physical delete; only subscriptions, no execution records ⇒ physical delete + subscriptions cascade-deleted;
   there are `macro_runs` **or** `notifications` ⇒ soft delete only (write `deleted_at`).
   "whether a physical delete is allowed" is decided by the reference count, not by the requester. The `notifications` table **has been created** by migration `0037` (the early "created only in W3" note is void) ⇒
   the decision simply checks that table normally by reference count; keep "check the table if it exists, skip if it does not" (probe `information_schema`, column names not hard-coded) as defense against old databases / 0037 not yet applied.
3. **`until` expiry ⇒ `enabled = false`**, always compared as an **instant** (`timestamptz` × JS `Date`,
   truncating to the local day is not allowed). W1 **runs no timer**: expiry converges opportunistically on both the read and the write side (`applyExpiredAssignments`
   is called by `assignTemplate` / `listAssignments` / `claimMacroRun`), so "the `enabled` you read"
   and "can it really still run" can never give two different answers. W2's tick merely turns it into a proactive one.

**Index design (why the ledger table stores no `template_id`)**: filtering the execution ledger by template goes through
a JOIN of `macro_assignments(template_id)` + `macro_runs(assignment_id, started_at DESC)`,
**not** a redundant copy of `template_id` on `macro_runs`. Reason: the execution ledger is an append-only audit table; copying a mutable derived value
into immutable history rows stores the same fact in two places; on rebinding/rebuilding a template the old values become false ledger entries, and you would need another guard to chase them down.
The cost is one extra equality JOIN each time (`assignment_id` is already an FK with an index), which is plenty at W1 scale.
There are also `macro_runs(started_at DESC)` (the global timeline) and `(criterion, started_at DESC)` ("has this criterion
run at all" — the idempotency-key index is prefixed by `assignment_id` and cannot serve this filter), a partial index
`(started_at) WHERE status IN ('pending','running')` (the scheduler scans the unclosed ledger rows every tick),
`(child_run_id) WHERE NOT NULL` (the run detail page reverse-looks up "triggered by which macro run") — every filter lands on an indexed column (piece 09 §7).

Writer = only `portal/src/macros.js` (W1); readers = the W2 scheduler and the W3 panel (not yet wired).
Cases: `portal/test/macros.test.js` (the idempotency key, the three soft-delete branches, `until` expiry, the four enum CHECKs).


### 1.34 `system_metrics` — time-series main table for host resource metrics (issue #650, migration 0044)

> Same as above: comes from the incremental migration `0044-system-metrics.sql`; the baseline `docs/data/schema.sql` is frozen, zero bytes touched.
> What it cures is "the admin console has no host-resource read surface at all": CPU / memory / disk / container counts could only be seen by a person SSHing onto the box with `htop` + `docker ps`,
> the symptom was "the FDE got slow" while **the platform itself did not know whether the host was nearly full**. For the API shape see `docs/api/portal.md` §4.20,
> for the ops actions (how to dial it down, how to add disk) see `docs/ops/system-metrics.md`.

**Table purpose**: one row every `SYSTEM_METRICS_INTERVAL_SECONDS` seconds (default 30), the **historical truth** of host metrics.
The most important of the design decisions is "store raw points only, bucket at query time" — no two-tier "raw + hourly rollup" table (that would need two write paths
plus a downsampling job); a primary-key range scan over 30d × 30s = 86,400 rows is millisecond-scale, and bucketing happens server-side, so the browser never gets the raw points.

| Column group | Semantics |
|---|---|
| `sampled_at` `timestamptz` **PRIMARY KEY** | **the natural key**: the sampling instant of this tick (the application-side `Date`, same tick as `written_at`). Write side `ON CONFLICT (sampled_at) DO NOTHING` ⇒ replay is a no-op. **This is an explicit deviation from the global convention, see the next section** |
| `cpu_usage_pct numeric(5,2)` / `cpu_cores smallint` / `load1`/`load5`/`load15 numeric(8,3)` | CPU usage is computed as **the delta of two `/proc/stat` reads** (not a cumulative value); `numeric(5,2)` holds 0.00–999.99, so multi-core load beyond half-open will not overflow. `load*` passes `/proc/loadavg` straight through (the unit is "average number of runnable tasks", which relates to core count ⇒ do not divide by cores; the convention lives in `parseLoadavg`) |
| `mem_*_bytes bigint` / `swap_used_bytes` | `MemTotal` / `MemTotal-MemAvailable` / `MemAvailable` / `Cached` (+ SwapUsed). `mem_used_bytes` is the same source as `mem.usedPct` in the API; when `MemAvailable` is missing, **`MemFree` is never used as a stand-in** (`numOrNull` ⇒ `null`; "don't know" is not treated as 0) |
| `uptime_seconds bigint` | the first field of `/proc/uptime` — the sole source of "the host has been up for N days" on the page (also a cross-check on "are the rows in the DB stale") |
| `containers_total` / `_running` / `_station`, `fde_total` / `fde_running` | the container-counting convention is hard-coded in `countContainers()`: total = everything on the host; `station` = `Labels['station.managed']='true'`; `fde` = **only** `Labels['station.managed']='true'` counts (name prefixes do not count — a false positive fixed in the 261118 real-machine acceptance: another project's containers on the host named like `*-db` were once counted as FDE by the prefix rule ⇒ the panel over-reported the count. An FDE that lost its label shows up in the reconciliation as `onlyDb`, and that is the signal to see). Only `/containers/json`, already on the Docker allowlist, is read — **`stats` (1.02s each) and `/system/df` (15s) are not touched by this ticket** |
| `drift_count integer` | the size of the symmetric difference between "the DB says N containers ↔ Docker actually has M" (`containerDrift()`). Only the **count** is stored: who exactly (`onlyDb`/`onlyDocker`) is given only in `latest`; the history curves do not need names |
| `written_at timestamptz NOT NULL` | written application-side (AGENTS §3.4: the DDL writes no `DEFAULT now()`), same tick as `sampled_at`; the two drifting far apart is evidence the write was slow |

**`sampled_at` as primary key = an explicit deviation from AGENTS §3.4's "primary keys are always single-layer `VARCHAR(32)` strings" (⚠️ awaiting the decision-maker's confirmation, flagged in issue #650)**

The site-wide convention is "primary keys are always single-layer `VARCHAR(32)` strings (`newId()`)". These two tables **deliberately do not obey it**, because:

1. **A time-series table's natural key is the sampling instant** — it is naturally unique (one tick, one instant), naturally ordered (a range scan is a primary-key scan),
   and naturally idempotent (`ON CONFLICT (sampled_at) DO NOTHING` works directly, with no prior check of "did this tick already get written").
   Adding a surrogate key buys not a single extra benefit; it only degrades the idempotency key into "`id` unique + the sampling instant by convention".
2. **`newId()` here is just 32 bytes of dead weight per row**: a 30-day baseline of 86,400 rows ⇒ about 2.7 MB of pure index dead weight (plus
   a secondary `sampled_at` index to be truly equivalent). And every read of this table is "fetch by time range";
   a `VARCHAR(32)` primary key serves not a single character of that read pattern.
3. **The cost is bounded and reversible**: no foreign key points at these two tables (only disks → the main table's `ON DELETE CASCADE`),
   no cross-table JOIN depends on the primary-key shape; if it ever really switches to `VARCHAR(32)`, that is one additive migration (add column + backfill + swap key),
   requiring no change to any read-surface semantics.

> An agreed deviation must be written into this document before the migration (not the other way around). ⚠ This entry awaits the decision-maker's confirmation; to return to the convention,
> the opening is issue #650, not a self-edit in this document.

**Retention and bloat convention**: retained for `SYSTEM_METRICS_RETENTION_DAYS = 30` days by default (legal range 1–365; out-of-range falls back to the default + warn).
Purging **does not open its own loop**; it hangs on the reaper's existing **hourly** cleanup slot (`internal.js`, one transaction per hour);
the `DELETE` in `purgeSystemMetrics()` additionally carries `AND sampled_at < (SELECT MAX(sampled_at) ...)`
— **keeping the newest tick** (when the sampler has been stopped for a long time before restarting, "now() - 30d" may already be later than the only batch of old rows in the DB, and deleting all of it would leave
the history chart completely blank); the cost is one index scan on the primary key, millisecond-scale. Disk rows are not purged separately — they follow via `ON DELETE CASCADE`.

Bloat scale (written down here to make the next calculation easy): each tick = 1 main-table row + N disk-table rows (default N=1). At the 30s tick
a day = 2,880 main-table rows, 30 days = 86,400 rows; each row has 18 narrow columns, so the scale is "tens of MB for one table", not GB —
which is why it needs neither partitioning nor a rollup tier. **The tick interval is the only knob for write cost** (`5s` is the smallest usable granularity,
below it write amplification starts to bite; above `300s` the curves are already too coarse to read).

Writer = only `portal/src/system-metrics.js` (`writeSample`, writing both tables in one transaction); readers =
`querySeries()` in the same file (server-side bucketing + a 5s in-process cache) and `toApiLatest()` (the in-memory tick).
Cases: `portal/test/system-metrics.test.js`; "a fresh database runs through + replay is idempotent" lives in `portal/test/migrate-fresh-db.test.js`.


### 1.35 `system_metrics_disks` — per-disk rows within the same tick (issue #650, migration 0044)

**Table purpose**: one row = **one physical disk (one filesystem) and its readings within one tick**. `sampled_at` is a FK →
`system_metrics (sampled_at)` with **`ON DELETE CASCADE`** (retention cleanup deletes only the main table, disk rows follow along ⇒
there is only one `DELETE` statement, so the half-done state of "main table purged, disk table still piling up" cannot occur).

**The primary key is `(sampled_at, device)`, not `(sampled_at, path)`** — this is the very semantics this table exists for:
when several paths are bind-mounted onto the same filesystem, the `statfs` results are **identical** (they are the same disk to begin with),
keying by path would put "three identical 937G rows" on the panel, and would turn the N in "N filesystems monitored" into a lie. So the
write side deduplicates by device (`diskRows()`): `/proc/mounts` → keep only **real block devices** (`REAL_BLOCK_DEVICE_PREFIXES`,
and exclude pseudo-devices such as `/dev/loop*`, `/dev/ram*`, `/dev/zram*`) → for several paths on one device, take the **shortest path**
(shortest = closest to the mount root; the row a human reads on the panel should be the mount point, not some nested bind).

| Column | Semantics |
|---|---|
| `device text` | the **source device** from `/proc/mounts` — under a bind mount it reports the **host** device (measured in practice), so it can serve as the identity of "the same disk". The mount table **first goes through `isRealBlockDevice()`**: keep only the five families `/dev/sd*`, `/dev/nvme*`, `/dev/vd*`, `/dev/mapper/*`, `/dev/md*`, and block `/dev/loop*`/`ram*`/`zram*` once more. If no prefix matches (typical: `/` inside a container is overlay, whose source is not `/dev/`) ⇒ `device='unknown'`, `fs='unknown'`, **this row is still emitted** (it just cannot say who it is) |
| `path text` | **the path that `statfs` is called on** inside the container (from `SYSTEM_METRICS_DISK_PATHS`; for one device the shortest is taken, ties broken lexicographically ⇒ deterministic). It is a display reference, **not a key** — changing an env path does not change a row of history |
| `fs text` | `ext4` / `overlay` / `xfs` …, passed through verbatim from the fstype of the mounts table |
| `total_bytes` / `used_bytes` / `avail_bytes bigint` | `statfs` in the `df` convention: `total = blocks*bsize`, `used = total - bfree*bsize`, `avail = bavail*bsize` (**using `bavail` as free to compute used** would count the tens of G reserved for root as "nobody is using them", landing a span away from `df -h`); if any of the four source fields is missing ⇒ the whole row is not written (the three `NOT NULL` columns cannot store "unknown"), and that path falls into `diskUnreadable`; usedPct is computed on the fly at the API layer, the table stores no percentage |

**Boundary (written into the data layer, not only into the panel)**: a disk not mounted into the portal container **does not automatically show up here** — the container cannot see
the host's mount table; the only paths it can `statfs` are those listed in `SYSTEM_METRICS_DISK_PATHS` that really exist inside the container.
A configured path that cannot be read does not vanish silently: it surfaces in `latest.diskUnreadable[]` (with `reason`), it simply **is not persisted**
(a disk row with no readable byte counts would only become a fake floor-hugging line on the history chart).

The writer is the same place as §1.34 (`disksInsertSql()`'s multi-row `INSERT … ON CONFLICT (sampled_at, device) DO NOTHING`,
sharing the same write transaction as that main-table row). **The read side is no longer empty since #814**: `seriesDisksSql()` (`portal/src/system-metrics.js`)
was added, doing a "bucket × device" bucketed query on this table (`GROUP BY 1, 2` + `min(path)`); after `queryDiskSeries()` groups it by device it is
served as `series.disks[]` in `docs/api/portal.md` §4.20 ⇒ this table went from "written but never read" to **having a historical read surface** (the window and the bucket width are
exactly the same pair of parameters as the main-series query of §1.34; the two charts share one time axis).

### 1.36 `fde_onboarding` — FDE onboarding orchestration state (issue #111, migration 0012)

**Purpose**: the step-by-step progress of one FDE onboarding run persisted to the DB (one row per FDE, the primary key is `fde_id`).
The orchestration is interruptible and resumable; after a process restart it keeps advancing according to this table.

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `fde_id` | `uuid` | `PRIMARY KEY`, `REFERENCES users(id) ON DELETE CASCADE` | one row per FDE, living and dying with `users` |
| `state` | `text` | `NOT NULL DEFAULT 'pending'`, `CHECK (state IN ('pending','running','awaiting_credential','done','failed'))` | the orchestration state machine (see below) |
| `steps` | `jsonb` | `NOT NULL DEFAULT '{}'` | a snapshot of each step's progress |
| `last_error` | `text` | nullable | the reason of the most recent failure |
| `attempt` | `int` | `NOT NULL DEFAULT 0` | retry count |
| `created_at` / `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | creation / update time |

**Value domain / state machine**: the five-value `state` enum is pinned by a `CHECK` (`pending` / `running` / `awaiting_credential` / `done` / `failed`); the typical progression is `pending → running → done`, failure ⇒ `failed`, and when a human has to write the PAT it goes through `awaiting_credential` — the transitions are enforced by the application layer.

**Who writes, who reads**: write = `portal/src/onboarding.js` (orchestration advancement); read = `portal/src/admin.js` (admin-console onboarding progress).

### 1.37 `port_observations` — container port occupancy observations (issue #246, migration 0022)

**Purpose**: observation rows reported by the agentd heartbeat about "which process in the container is listening on which port", used to reconcile port allocation against route drift.

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `id` | `uuid` | `PRIMARY KEY DEFAULT gen_random_uuid()` | observation row id |
| `fde_id` | `uuid` | `NOT NULL REFERENCES users(id)` | = `containers.user_id`, kept redundantly so it can be queried directly by FDE |
| `container_id` | `uuid` | `NOT NULL REFERENCES containers(id) ON DELETE CASCADE` | which container the observation came from (after a rebuild it is cascade-cleared together with the old heartbeats) |
| `port` | `int` | `NOT NULL CHECK (port BETWEEN 1 AND 65535)` | the listening port |
| `pid` | `int` | nullable | process id |
| `cwd` | `text` | nullable | the process working directory (relative form under `~/projects/<name>`; processes outside the container keep the absolute path) |
| `cmd` | `text` | nullable | cmdline digest (truncated), to tell "which dev server" it is |
| `branch` | `text` | nullable | the branch pointed at by `.git/HEAD` at `cwd` (best effort; detached / non-repository is NULL) |
| `proc_started_at` | `timestamptz` | nullable | when the process started (converted from `/proc/<pid>/stat`) |
| `observed_at` | `timestamptz` | `NOT NULL DEFAULT now()` | the last moment it was sampled (the freshness window is decided on the read side) |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | row creation time |
| `listen_addr` | `text` | nullable (**added by migration `0081`**, application-shelf §3.4/§10.2) | the literal socket address read from `/proc` — deliberately `text`, **not** `inet`, because the observation table stores raw facts and `inet` would reject or rewrite shapes it sees in the wild (IPv6 zone ids being the obvious one). Normalisation and the loopback verdict belong to the reader |
| `is_loopback` | `boolean` | nullable (**added by migration `0081`**) | the sampler's verdict (`127.0.0.0/8` / `::1` → `true`), reported alongside the raw address. Both columns are **nullable on purpose**: `NULL` = not sampled / incomplete observation, and the scanner's **kill-safety gate** requires a complete observation before it may kill anything — an incomplete row may only raise an alarm |

**Value domain / state machine**: `port ∈ [1, 65535]`; no state machine (an observation stream; freshness is judged by the read side from `observed_at`). Since `0081` the pair `listen_addr` / `is_loopback` splits "listening on loopback" from "listening outward" (application-shelf §10.2), with `NULL` meaning "we do not know" rather than "not loopback".

**Who writes, who reads**: write = `portal/src/portalloc.js` / `portal/src/materializer.js` (the heartbeat lands observations); read = `portal/src/routesdrift.js` (route-drift reconciliation). The two new columns are **not yet produced or consumed** at slice 2 — the scanner-side reporting and the outward-facing verdict land with the later application-shelf slice that wires them (§10.2).

### 1.38 `preview_miss_stats` — per-day counts of preview misses (issue #366, migration 0023)

**Purpose**: records the file types in the preview that were "clicked but should not have been previewed", aggregated by `(kind, ext, day)`, answering "which kinds of files are being clicked".

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `kind` | `text` | `NOT NULL CHECK (kind IN ('binary', 'too_large'))` | `binary` = 415 `unsupported_file_type`; `too_large` = 413 `file_too_large` |
| `ext` | `text` | `NOT NULL` | normalized lowercase extension (no dot; no extension / unrecognizable is `''`) |
| `day` | `date` | `NOT NULL` | aggregated per day (normalized by `current_date` on the write side) |
| `hits` | `bigint` | `NOT NULL DEFAULT 0` | hit count for that day |
| `last_user_id` | `uuid` | `REFERENCES users(id) ON DELETE SET NULL` | who clicked last that day (account deletion does not block the counting) |
| `created_at` / `last_seen_at` | `timestamptz` | `NOT NULL DEFAULT now()` | row creation / most recently seen time |

Primary key: `PRIMARY KEY (kind, ext, day)`.

**Value domain / state machine**: `kind` is two-valued, `binary` / `too_large`; `ext` allows `''`. No state machine.

**Who writes, who reads**: write = `portal/src/previewmiss.js` (a click increments `hits` for its `(kind, ext, day)`); read = the admin console summing over a window.

### 1.39 `upload_settings` — file upload size limit (single-row table) (issue #485, migration 0036)

**Purpose**: the DB source of truth for the site-wide "per-file limit (bytes)"; a single-row table (`id` is always 1).

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `id` | `int` | `PRIMARY KEY DEFAULT 1 CHECK (id = 1)` | single-row-table sentinel |
| `max_file_bytes` | `bigint` | `NOT NULL CHECK (max_file_bytes > 0)` | per-file limit (bytes); the product range 1 MiB–1 GiB is validated on the write side |
| `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | time of the change |
| `updated_by` | `uuid` | nullable | who made the change |

**Value domain / state machine**: `max_file_bytes > 0` is a DB fact; the product range `[1 MiB, 1 GiB]` is left to the write side. No state machine.

**Who writes, who reads**: write = `portal/src/upload-settings.js` (changed from the admin console); read = `portal/src/http.js` / `portal/src/config.js` (upload validation reads the limit).

### 1.40 `notifications` — macro-event notifications (bell) (issue #526, migration 0037)

**Purpose**: the persisted record of macro events' "who should be notified, and whether they read it"; both the panel bell and the template soft-delete decision read it.

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `id` | `VARCHAR(32)` | `PRIMARY KEY` | site-internal short id, generated on the application side (see `notifications.js`) |
| `user_id` | `uuid` | `NOT NULL REFERENCES users(id)` | the recipient |
| `macro_run_id` | `uuid` | `REFERENCES macro_runs(id) ON DELETE SET NULL` | the associated macro run |
| `severity` | `text` | `NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'error'))` | severity level |
| `title` | `text` | `NOT NULL CHECK (btrim(title) <> '')` | the title (whitespace-only is not allowed). **The finished sentence stored in the DB = the fallback surface**: a new row also carries the two columns below, an old row has only this one ⇒ the read side displays it verbatim as before |
| `title_key` | `text` | nullable (migration `0049`, issue #850) | the title's **i18n key** (example: `notifications.macroExpired`), not a finished sentence — the writer is often **the scheduler** (no person, no request, no language). `NULL` = "this row has no key, please keep using `title`". The value domain (keys must be registered in the frontend locales) is **policy**, caught by the read side's `te()` fallback; no DB CHECK is written for it (same layering as `0048`) |
| `title_params` | `jsonb` | nullable (migration `0049`, issue #850) | the parameters that fill the placeholders inside `title_key` (example: `{"name":"Daily inspection"}`). Only meaningful when a key exists; no parameters (e.g. `notifications.reviewUnavailable`) ⇒ `NULL` |
| `body` | `text` | `NOT NULL DEFAULT ''` | the body text |
| `read_at` | `timestamptz` | nullable | `NULL` = unread; the read time is written on the application side |
| `created_at` | `timestamptz` | `NOT NULL` | generation time (written on the application side, no default) |

Indexes: `(user_id, created_at DESC)` (the main pagination path) + a partial `(user_id) WHERE read_at IS NULL` (the unread count).

**Value domain / state machine**: `severity ∈ {info, error}`; `read_at` `NULL` = unread / non-`NULL` = read (two states). ⚠ The table and the read-side API have landed, which does **not** mean notification scheduling / dispatch is fully implemented.

**Who writes, who reads**: write = the macro-event generating side (`notifications.js` / `macroRoutes`); read = `portal/src/http.js` (`GET /api/notifications`, `/api/notifications/unread-count`, `/api/notifications/:id/read`).

**The language of the title (#850)**: `title_key`/`title_params` are **rendered on the read side in the reader's current language** (`portal/frontend/src/components/MacroBell.vue`,
and if a key is not registered it falls back to `title`); the two columns **may appear optionally** in the API response (when absent the key is simply not carried, no `null` shell) ⇒ existing behavior stays verbatim unchanged. Contract addendum ⇒ `docs/api/portal.md` §4.23.

### 1.41 `capability_items` — capability marketplace entries (skill / ~~mcp~~) (issue #595, migration 0039)

**Purpose**: the capability marketplace catalog's main table, one row = one skill / mcp capability.

> **Status of `kind='mcp'` (issue #1237 slice 5, migration `0065-retire-legacy-mcp.sql`): retired.** The legacy MCP channel is gone —
> `0065` runs `DELETE FROM capability_items WHERE kind = 'mcp'`, which cascades to `capability_params`, `capability_param_values`,
> `capability_files` and `fde_capability_installs` (irreversible; roll back from backup only). The `CHECK (kind IN ('skill','mcp'))`
> in the baseline DDL is **untouched** (frozen artifact), but the API only ever writes `skill`: `kind:'mcp'` is `409 capability_kind_unsupported`
> on create and `400 validation_failed` on update (portal.md §4.18). **The skill market (`kind='skill'`) is the only consumer left.**
> The MCP definition now lives in the platform tables (§1.52).

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `id` | `uuid` | `PRIMARY KEY DEFAULT gen_random_uuid()` | the entry id |
| `kind` | `text` | `NOT NULL DEFAULT 'skill' CHECK (kind IN ('skill','mcp'))` | the capability category |
| `slug` | `text` | `NOT NULL UNIQUE` | the catalog name, `^[a-z0-9][a-z0-9-]{0,63}$` (validation lives in `market.js`) |
| `name` | `text` | `NOT NULL` | the display name |
| `summary` | `text` | `NOT NULL` | one sentence (the list card) |
| `when_to_use` | `text` | `NOT NULL` | "when to use", the L3 routing signal |
| `description_md` | `text` | `NOT NULL DEFAULT ''` | the detail-page body |
| `version` | `text` | `NOT NULL` | the version |
| `author` | `text` | nullable | the author |
| `tags` | `text[]` | `NOT NULL DEFAULT '{}'` | tags |
| `license` | `text` | nullable | the license |
| `state` | `text` | `NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','published','retired'))` | the lifecycle |
| `manifest` | `jsonb` | `NOT NULL` | the manifest `{skill_id, entrypoint, tools:[…], files:[…]}` |
| `security_score` | `int` | `NOT NULL DEFAULT 100` | the security score |
| `security_warnings` | `jsonb` | `NOT NULL DEFAULT '[]'` | `[{code, path, line, note}]` |
| `created_by` | `uuid` | `REFERENCES users(id)` | the creator |
| `published_at` / `retired_at` | `timestamptz` | nullable | the publish / retire time |
| `created_at` / `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | create / update time |

**Value domain / state machine**: `kind ∈ {skill, mcp}` in the frozen DDL — **in practice only `skill`** (the `mcp` rows were deleted by `0065`, portal.md §4.18); `state` has three values `draft → published → retired` (the transitions are enforced by the application layer).

**Who writes, who reads**: write = `portal/src/market.js`; read = `portal/src/http.js` (the marketplace list / detail routes).

### 1.42 `capability_files` — the raw file bytes of a capability entry (issue #595, migration 0039)

**Purpose**: the file content (bytes) of one version of one capability; cascade-deleted with the entry.

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `item_id` | `uuid` | `NOT NULL REFERENCES capability_items(id) ON DELETE CASCADE` | the entry it belongs to |
| `version` | `text` | `NOT NULL` | the version |
| `path` | `text` | `NOT NULL` | the relative path, validated (no absolute path / no `..` / no symlinks) |
| `content` | `bytea` | `NOT NULL` | the file's raw bytes |
| `bytes` | `int` | `NOT NULL` | the byte count |

Primary key: `PRIMARY KEY (item_id, version, path)`.

**Immutability — a convention, not a database constraint**: package content is kept **immutable per `(item_id, version)`** by convention — publishing a new revision inserts new rows and advances `capability_items.version`, and an existing `(item_id, version, path)` row is not updated in place. The reason is recorded in the header of migration `0039-capability-market.sql`: version rollback has no UI in P0, but the database must still be able to hold historical versions. **Nothing in the schema enforces it**: the only constraint on this table is `PRIMARY KEY (item_id, version, path)` (plus the foreign key), and there is no CHECK or trigger anywhere in the migrations, so a later `UPDATE` would be accepted. What the migration test pins is the key shape and the fact that **this migration itself contains no `UPDATE` backfill** — not a runtime guarantee.

**Value domain / state machine**: `path` must be a relative path; no state machine.

**Who writes, who reads**: write = `portal/src/market.js`; read = when a capability is loaded, `market.js` fetches the files by `(item_id, version)`.

### 1.43 `fde_capability_installs` — the FDE ↔ capability install relation (issue #595, migration 0039)

**Purpose**: which FDE installed which version of which capability, with an enable / disable switch.

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `fde_id` | `uuid` | `NOT NULL REFERENCES users(id) ON DELETE CASCADE` | which FDE it is installed on |
| `item_id` | `uuid` | `NOT NULL REFERENCES capability_items(id) ON DELETE CASCADE` | which capability is installed |
| `version` | `text` | `NOT NULL` | the installed version |
| `enabled` | `boolean` | `NOT NULL DEFAULT true` | the enable / disable switch |
| `installed_at` / `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | install / update time |

Primary key: `PRIMARY KEY (fde_id, item_id)` (one row per FDE per capability).

**Value domain / state machine**: `enabled` is two-valued; it means "enabled / disabled", not "installed / uninstalled" (uninstall = delete the row, not set `false`).

**Who writes, who reads**: write = `portal/src/market.js`; read = `market.js` (listing what is installed / load-time injection).

### 1.44 `capability_params` — capability parameter-slot declarations (issue #608, migration 0040; **skill market only since slice 5**)

**Purpose**: a capability declares which injected parameters (config / secret) it needs, and where they are injected.

> ⚠ **Scope today (issue #1237 slice 5)**: only `kind='skill'` entries remain, and `validateSlots` allows them `inject='context'` only —
> the `env` / `header` targets and the `secret` slots existed for the legacy `kind='mcp'` entries only (their rows were deleted by
> `0065-retire-legacy-mcp.sql`). The CHECK constraints below are the frozen DDL, unchanged.

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `item_id` | `uuid` | `NOT NULL REFERENCES capability_items(id) ON DELETE CASCADE` | the capability it belongs to |
| `name` | `text` | `NOT NULL` | the injection name, `^[A-Z][A-Z0-9_]{0,63}$` |
| `kind` | `text` | `NOT NULL CHECK (kind IN ('config','secret'))` | config / secret |
| `inject` | `text` | `NOT NULL CHECK (inject IN ('context','env','header'))` | the injection target |
| `required` | `boolean` | `NOT NULL DEFAULT true` | whether it is required |
| `description` | `text` | `NOT NULL DEFAULT ''` | the description |
| `created_at` / `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | create / update time |

Primary key: `PRIMARY KEY (item_id, name)`. Additional `CHECK (kind <> 'secret' OR inject IN ('env','header'))`: a secret may only be injected into `env` / `header`.

**Value domain / state machine**: `kind ∈ {config, secret}`; `inject ∈ {context, env, header}`; `secret` is constrained to `env` / `header` only. No state machine.

**Who writes, who reads**: write = `portal/src/market.js`; read = `portal/src/secrets.js` (assembling the injection).

### 1.45 `capability_param_values` — the actual values of parameter slots (issue #608, migration 0040/0042; **skill market only since slice 5**)

**Purpose**: the actual value of a parameter slot in a given scope (global, or one FDE). ⚠ **the final column is `value_plain`, in plaintext**; `value_encrypted` was dropped by `0042`, there is **no ciphertext column**.

> ⚠ **Scope today (issue #1237 slice 5)**: the MCP-platform request headers are a different table (`mcp_server_headers`, §1.52); the rows
> belonging to legacy `kind='mcp'` entries were deleted by `0065-retire-legacy-mcp.sql` (cascade). What is left here belongs to skill entries.

**Column definitions** (the final shape, created by 0040 and altered by 0042):

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `id` | `uuid` | `PRIMARY KEY DEFAULT gen_random_uuid()` | the value row's id |
| `item_id` | `uuid` | `NOT NULL REFERENCES capability_items(id) ON DELETE CASCADE` | the capability it belongs to |
| `name` | `text` | `NOT NULL` | the parameter name (together with `item_id` it is an FK back to `capability_params`) |
| `scope` | `text` | `NOT NULL CHECK (scope IN ('global','fde'))` | the scope |
| `fde_id` | `uuid` | `REFERENCES users(id) ON DELETE CASCADE` | only supplied when `scope='fde'` |
| `value_plain` | `text` | `NOT NULL` (added by 0042) | the plaintext value; when 0040 created the table it was `value_encrypted bytea`, 0042 `ADD value_plain` + `DROP value_encrypted` + `SET NOT NULL` |
| `updated_by` | `uuid` | `REFERENCES users(id) ON DELETE SET NULL` | who changed it |
| `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | when it was updated |

Other constraints: `FOREIGN KEY (item_id, name) REFERENCES capability_params(item_id, name) ON DELETE CASCADE`; `CHECK ((scope = 'fde') = (fde_id IS NOT NULL))`; partial unique indexes `capability_param_values_global_uq (item_id, name) WHERE scope = 'global'` and `capability_param_values_fde_uq (item_id, name, fde_id) WHERE scope = 'fde'`.

**Value domain / state machine**: `scope ∈ {global, fde}`, and it is true exactly when `fde_id` is non-NULL; "no value" can only be expressed as "no row" (the plaintext column rejects the empty string). No state machine.

**Who writes, who reads**: write = `portal/src/secrets.js` / `market.js`; read = the value is fetched by `(item_id, name, scope)` while injections are assembled.

### 1.46 `platform_prompts` — platform copy / prompt overrides (single-row table) (issue #596, migration 0043; #1162 adds `coach_judge_prompt`, migration 0059; #1177 slice A adds the engine-judge 5 + summarizer 2 columns, migration 0061)

**Purpose**: an administrator overrides three pieces of platform text (the AGENTS.md overriding body, the title-generation prompt, the progress-coach judge's system prompt).

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `id` | `int` | `PRIMARY KEY DEFAULT 1 CHECK (id = 1)` | the single-row table sentinel |
| `agents_md_addendum` | `text` | `NOT NULL DEFAULT ''` | retired (261214-31): no longer read or written; the column stays (no migration) |
| `agents_md_override` | `text` | `NOT NULL DEFAULT ''` | replaces the built-in template's body wholesale; `''` = use the built-in |
| `title_prompt` | `text` | `NOT NULL DEFAULT ''` | the system prompt for session title generation; `''` = use the built-in default |
| `coach_judge_prompt` | `text` | `NOT NULL DEFAULT ''` | the system prompt for the progress-coach judge (#1162, migration 0059); `''` = use the built-in default; the limit (4000) lives only on the write side, not in a CHECK; the trailing output contract (COACH_VERDICT) is not in this table, it is fixed in code |
| `engine_judge_prompt_system` | `text` | `NOT NULL DEFAULT ''` | engine judge `system` segment (#1177 slice A, migration 0061); `''` = follow the built-in in erix-agent (portal does not copy a second copy); limit 2000 write-side only, no CHECK |
| `engine_judge_prompt_intro` | `text` | `NOT NULL DEFAULT ''` | engine judge `intro` segment (#1177 slice A, migration 0061); `''` = follow the built-in; limit 2000 write-side only, no CHECK |
| `engine_judge_prompt_instruction` | `text` | `NOT NULL DEFAULT ''` | engine judge `instruction` segment (#1177 slice A, migration 0061); `''` = follow the built-in; limit 2000 write-side only, no CHECK |
| `engine_judge_prompt_direction` | `text` | `NOT NULL DEFAULT ''` | engine judge `direction` segment (#1177 slice A, migration 0061); `''` = follow the built-in; limit 2000 write-side only, no CHECK |
| `engine_judge_prompt_appendix` | `text` | `NOT NULL DEFAULT ''` | engine judge `appendix` segment (#1177 slice A, migration 0061); `''` = follow the built-in; limit 2000 write-side only, no CHECK |
| `summarizer_prompt_system` | `text` | `NOT NULL DEFAULT ''` | summarizer `system` prompt (#1177 slice A, migration 0061); `''` = follow the built-in; limit 2000 write-side only, no CHECK |
| `summarizer_prompt_guide` | `text` | `NOT NULL DEFAULT ''` | summarizer prompt `guide` (#1177 slice A, migration 0061); `''` = follow the built-in; limit 2000 write-side only, no CHECK |
| `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | when it was updated |
| `updated_by` | `uuid` | nullable | who changed it |

**Value domain / state machine**: an empty string in the text columns = fall back to the built-in; no state machine.

**Who writes, who reads**: write = `portal/src/http.js` (changed from the admin console); read = `portal/src/session-title.js` (the title) + `portal/src/materializer.js` (generating `AGENTS.md`) + `portal/src/coach-loop.js` (the judge, via `readCoachJudgePrompt` in `portal/src/platform-prompts.js`).

### 1.47 `runtime_settings` — the DB source of truth for runtime knobs (issue #677, migration 0046)

**Purpose**: persist the stable values of registry knobs to the DB; what the read side needs is the type fact "it is a JSON scalar".

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `key` | `text` | `PRIMARY KEY` | the knob's stable identity = the registry key (example `demo.limit`) |
| `value` | `jsonb` | `NOT NULL` | the value; the write side only accepts number / boolean / string; objects / arrays are judged invalid by the read side and fall back |
| `updated_at` | `timestamptz` | `NOT NULL DEFAULT now()` | when it was updated |
| `updated_by` | `uuid` | nullable | who changed it |

**Value domain / state machine**: `value` must be a JSON scalar (number / boolean / string); no state machine.

**Who writes, who reads**: write = `portal/src/cli.js` / `portal/src/http.js`; read = `portal/src/preview.js` and the other consumers.

### 1.48 `transcript_recovery_rows` — persisted transcript recovery rows (issue #500, migration 0038)

**Purpose**: the persisted rows of engine recovery events (session-scoped), replayed on crash recovery.

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `transcript_key` | `text` | `NOT NULL` | engine store key = `sessionId` (session semantics only, no run scope) |
| `dedup_key` | `text` | `NOT NULL CHECK (length(dedup_key) <= 255)` | event key `<runId>:engine:round:<n>:recovery:<event>:<discriminator>` |
| `round` | `integer` | `NOT NULL CHECK (round >= 0)` | the round number the event belongs to |
| `record` | `jsonb` | `NOT NULL` | the engine record verbatim (no fields stripped) |
| `append_seq` | `bigserial` | `NOT NULL` | durable append sequence (the sole source of truth for ordering) |

Primary key: `PRIMARY KEY (transcript_key, dedup_key)`.

**Value domain / state machine**: `round ≥ 0`; `dedup_key` ≤ 255 characters; `append_seq` increases monotonically (the ordering truth). No state machine.

**Who writes, who reads**: write = `portal/src/transcript-store.js` (persisting engine recovery rows); read = during recovery replay, the same module reads them in `append_seq` order.


### 1.49 `session_coach` — session-level coach state (issue #974, migration 0051)

**Purpose**: session-level state for the progress coach (when a session is idle, an independent judge takes one look at "what is still missing", and if something is, the next step is posted back into the session). **One row per session, created only when the user turns the switch on for the first time** — **no row ⇒ every read side treats it as "off"**. The shape follows `queued_inputs`. It is a separate table from `chat_sessions`: the baseline is frozen, and the coach is **optional state rather than an inherent session attribute**. Design: `docs/design/coach.md` §3.

**Key field semantics**:

- `enabled` / `disabled_reason`: `CHECK ((enabled) = (disabled_reason IS NULL))` — on ⇒ there must be no reason, off ⇒ there must be one; the initial state "neither on nor with a reason" is unrepresentable.
- `interval_ms`: the base interval in milliseconds, `CHECK`-bounded to 5 minutes … 4 hours; the effective interval is doubled per backoff by the pure-logic layer `effectiveIntervalMs`, capped at 4×.
- `nudge_count`: the consecutive-`CONTINUE` counter (used by both the backoff and the "6 in a row ⇒ escalate" rule); `fail_count`: the consecutive "judgment/delivery failure" counter (any successful judgment resets it to zero).
- **the four timestamps are four different things and must not be conflated**: `ticked_at` = the scheduling watermark (the loop's latest **evaluation**, written on every tick; health is judged by it); `checked_at` = the judgment watermark (the last time a judgment **succeeded with a verdict**; never judge health by it); `nudged_at` = the last time a nudge was actually delivered; `judging_at` = the single-flight lease (a judgment in flight, TTL 5 minutes).
- `nudged_day` / `nudged_day_count`: the session's **actually delivered** nudge count for the day (a UTC+8 bucket); the daily caps are 20 per session / 60 per user — over the cap it pauses until tomorrow and **does not turn off**.
- `last_verdict` / `last_advice` / `last_error`: the latest judgment verdict, that one advice sentence (≤500 characters), and a one-line failure message (visible in the panel; silence is not allowed).

**Value domain / state machine**:

- `last_verdict` ∈ (`done` / `continue` / `blocked` / `unclassified`); `unclassified` = the judge's output could not be parsed mechanically (the protocol line is missing).
- `disabled_reason` ∈ (`user_off` / `done` / `blocked` / `escalated` / `user_stop` / `degraded` / `archived`): respectively "user turned it off manually / auto-off after a DONE verdict / auto-off after a BLOCKED verdict / auto-off after escalating 6 in a row / the user pressed stop / auto-off because judging is unavailable / turned off in passing when the session was archived". On/off transitions are executed by the application layer; the DB layer confines the combinations to legal ones with the two CHECKs above plus `enabled⟺disabled_reason IS NULL`.
- the derived outward-facing `state` (`off` / `done` / `blocked` / `escalated` / `user_stop` / `archived` / `degraded` / `checking` / `waiting` / `due`) is not persisted; it is derived by `portal/src/coach.js#deriveCoachState` per the priority order of design doc §11 (both the panel and the API read it).

**Who writes, who reads**: write = the loop in `portal/src/coach.js` plus the `PUT`/`check` routes (S2/S3 wiring; this table's first arming is an INSERT when the user turns the switch on); read = the coach loop's candidate query (the `enabled` partial index `session_coach_enabled_idx`), panel state derivation, and §11's single derivation function.


### 1.50 `password_reset_codes` — email verification codes for self-service password reset (forgotten password) (issue #1034, migration 0054)

> **Source: the incremental migration [`deploy/migrations/0054-password-reset-codes.sql`](../../deploy/migrations/0054-password-reset-codes.sql) — the only source.**
> the baseline `docs/data/schema.sql` is frozen and **does not contain this table** (same as §1.30).

A forgotten password used to mean asking an administrator to reset it, while the admin surface itself demands a password ⇒ someone locked out has no self-service way back in. This table is the
carrier for the "the person themselves, holding their own mailbox" route: `POST /api/auth/password-reset/request` (portal.md §2.3c) mints a 6-digit code and mails it to that account's address,
`.../verify` takes the code and sets the new password directly (**no old password, no session needed**). **One row per code**; for one account only the **latest unconsumed row** is the currently valid code
(a resend = insert a new row + invalidate the old one). Why not reuse §1.30: the primary-key semantics of that table are "one code hangs off one pending" (
`pending_token_hash` NOT NULL), whereas a reset happens when **there is no pending at all yet**; and the two kinds of code can **coexist**, so
cramming them into one table means adding a "which kind is this" column, and every existing SQL statement would have to grow a predicate — one missed spot and you get "the password was changed with a login code".

| Key fields | Semantics |
|---|---|
| `user_id` | target account (a reset is an **account-level** action, there is no pending to hang it on). **No FK**: after an account is deleted these rows remain evidence of "who touched what, when", and an FK would let history rows block deleting the account (same reasoning as `pending_token_hash` in §1.30)|
| `code_hash` | `sha256(the 6-digit code)` hex — **only the hash is stored, never the plaintext**. Unlike §1.30: the audit trail **does not even record the prefix** (this code can change the password outright, so its exposure surface must be smaller)|
| `created_at` / `expires_at` | when the code was issued and its TTL (default 600s, the same yardstick as `loginEmailCode.ttlSeconds`). The read path and successful consumption both carry the `expires_at > now` predicate |
| `attempts` / `max_attempts` | per-code verification-failure count and its ceiling (default 5, following `login_email_codes`). **A wrong code only increments attempts**; once `attempts + 1 >= max_attempts`, that same statement writes `consumed_at` to invalidate the code. The two gates each cover one end: IP rate limiting stops "one source hammering away", `attempts` stops "rotating IPs against one and the same code"|
| `resend_count` | cumulative resend count for the same account (the **after-the-fact evidence** for "how many emails went out today"; the real ceiling sits in the application-side limiter, default 3/day, the `EMAIL_CODE_MAX_RESENDS` yardstick)|
| `consumed_at` | single use: three places write it — **successful verification** (that atomic `UPDATE … RETURNING id` inside the transaction, where `rowCount=0` means a replay), **invalidating the old code on resend**, and **attempts exhausted**. `NULL` = may still be valid |
| `created_ip` / `created_ua` | where the code was issued from (audit / troubleshooting), the same yardstick as `login_pending` |

Index: `password_reset_codes_user_idx (user_id, created_at DESC)` — there is exactly one read path (take the latest unconsumed row of an account); `DESC` makes "the latest" land on the index, so no sorting is needed.

**Who writes, who reads**: write = `portal/src/password-reset.js` (the `createCode` / `invalidateOtherCodes` / `completePasswordReset` transaction);
read = `verifyCode` in the same module. **There is no second consumer** (it joins no SSE stream and affects no state machine).
Changing the password and revoking every session complete in the same batch as consuming the code, inside **one transaction** of `completePasswordReset` (`users.password_hash` /
`must_change_password=false` + `login_sessions.revoked_at=now()` + the audit row) — otherwise there is an intermediate state of "password already changed, sessions not yet refreshed".

### 1.51 `roles` — role table (single-role authorisation, issue #1237 slice 1, migration `0064`)

| Field | Semantics |
|---|---|
| `name` | Role name, **unique across the table** (`UNIQUE`). The seed rows are `admin` (`is_admin = true`) and `fde` (`is_admin = false`) — **ordinary data rows, not a built-in concept**: an admin may rename, re-describe, flip `is_admin` (subject to the last-administrator invariant) and delete a role that no user references |
| `display_name` / `description` | UI display name / free-form description (`description` defaults to `''`) |
| `is_admin` | **The single source of truth for "administrator" in code** (`lastAdminGuardSql` and every admin gate only ever read this bit, never a role name). Boolean, `NOT NULL DEFAULT false`. Turning it off on the only role that still has active users ⇒ `409 last_admin` |
| `created_at` / `updated_at` | `timestamptz NOT NULL DEFAULT now()`; `updated_at` is bumped by `PUT /api/admin/roles/:id` |

`users.role_id` references `roles (id)` (`NOT NULL`); `mcp_role_grants.role_id` references it with `ON DELETE CASCADE`.
Producers: `admin.js` role CRUD (`createRole` / `updateRole` / `deleteRole`, audit `admin.role_created` / `admin.role_updated` / `admin.role_deleted`). Consumers: every admin gate (`roles.is_admin`) and the single-role assignment on a user (`users.role_id`). Deleting a role still referenced by users ⇒ `409 role_in_use`; deleting the last `is_admin` role ⇒ `409 last_admin`.

### 1.52 MCP platform tables (issue #1237 slices 1–6, migration `0064`; `0066` adds `config_version`; `0067` renames credential `name` → generated `id`; `0068` retires `mcp_server_credentials` in favour of `mcp_server_headers`)

> **Implementation status**: slice 1 (`0064`) created the tables; slices 2a-1 / 2a-2 / 4 then shipped the business logic
> (`portal/src/mcp-platform.js`, portal.md §4.26 + §4.18-3), slice 5 retired the legacy MCP channel
> (`0065-retire-legacy-mcp.sql` — a **data-only** migration: it deletes `capability_items` rows with `kind='mcp'` and does not touch
> any table below), and slice 6 added `0066-mcp-config-version.sql` (one column: `mcp_servers.config_version`, the CAS
> generation used by `testServer` / `refreshTools`). Retention of `mcp_call_logs` is a background duty (`purgeOldLogs`,
> driven by the hourly reaper slot), not a schema change.
> Issue #1248 added `0067-mcp-credential-id.sql`: the credential slot **name** disappeared as an admin-entered concept —
> the column was renamed `name` → `id` and every existing row backfilled with a backend-generated opaque id
> `mcpc_<16 hex>` (it rewrote only rows not already matching `^mcpc_[0-9a-f]{16}$` and was idempotent). That migration is
> **history, not the current shape**: `0068` below drops the whole table, and with it the slot `id` / `required` /
> `description` semantics. The frozen baseline `schema.sql` is untouched by both.
> Issue #1250 added `0068-mcp-server-headers.sql`: the credential-slot model is replaced by plain **HTTP request headers as
> key/value pairs plus a sensitive flag**. It creates `mcp_server_headers`, copies every `mcp_server_credentials` row whose
> `value_plain` is **not NULL** (`key = target`, `value_plain` kept as-is, `sensitive = true` — old credential values were
> secrets — and `updated_at` / `updated_by` kept; rows with a NULL value were "declared but unset" and have no counterpart in
> a model where a header always carries a value, so they are dropped), with `ON CONFLICT (server_id, lower(key)) DO NOTHING`,
> then `DROP TABLE mcp_server_credentials`. It is idempotent / half-state safe (existence probed through `information_schema`,
> `CREATE … IF NOT EXISTS`) and **irreversible** (the slot `id` / `required` / `description` semantics cannot be rebuilt).
> **The next migration is `0069`.**

| Table | Semantics |
|---|---|
| `mcp_servers` | Remote MCP server definitions: `mark` (unique mark), `name`, `description`, `url`, `protocol` (default `auto`), `timeout_ms`, `enabled` (default `false`), `last_check_at` / `last_check_ok` / `last_error_code`, `tools_cache` (jsonb, default `'[]'`) / `tools_cache_at`, `config_version` (bigint, default 1 — migration `0066`: incremented on every config/request-header change and used as the CAS token when `testServer` / `refreshTools` write the gate, so a stale result can never re-satisfy the enable gate), `created_by` → `users (id)` |
| `mcp_server_headers` | HTTP request headers injected on every upstream interaction (replaces `mcp_server_credentials`: issue #1250, migration `0068`): primary key `(server_id, key)` on the **as-entered** `key` (the HTTP header name — human-readable and editable, there is no opaque slot id), plus a unique index `mcp_server_headers_server_lower_key (server_id, lower(key))` so `Authorization` and `authorization` cannot coexist and the same header is never injected twice; `value_plain` **`NOT NULL`** (a header always carries a value — the old "declared but unset" state is gone); `sensitive` `boolean NOT NULL DEFAULT false` (checked = the value is a secret: never echoed by the API, write-only, redacted when the upstream echoes it back; unchecked = the value is returned in plaintext and not redacted); `updated_at` / `updated_by`; `server_id` `ON DELETE CASCADE` |
| `mcp_role_grants` | role ↔ server grants: primary key `(server_id, role_id)`, `tools text[]` (NULL = all tools); both sides `ON DELETE CASCADE` |
| `mcp_call_logs` | Call history (raw request/response text, admin-visible only): `kind` CHECK `IN ('call', 'tools_list', 'test')`, `outcome` CHECK `IN ('ok', 'error')`, `tool`, `error_code`, `duration_ms`, `request` / `response`, `bytes`, `created_at`; `server_id` has **no FK** (historical snapshot). Indexes: `mcp_call_logs_server_ts_idx (server_id, created_at DESC)` and `mcp_call_logs_created_idx (created_at)` |

---

### 1.53 `git_light_snapshots` — the end-of-day light's volatile facts (issue #1274, migration `0071`)

> **Source: the incremental migration [`deploy/migrations/0071-git-light-snapshots.sql`](../../deploy/migrations/0071-git-light-snapshots.sql) — the only source.**
> the baseline `docs/data/schema.sql` is frozen and **does not contain this table**.

**Purpose**: one row = the **current facts** of one (`FDE`, directory) for the D9 "end-of-day light", measured by a **low-privilege scanner inside the FDE container**. Decision D9 removed the old shape (the portal host spawned `git status` as **uid 0**, and git runs `core.fsmonitor` from the *user's* `.git/config` ⇒ user-controlled code as root); plan B measures inside the container and reports the facts over L3. **Volatile state by contract**: the newest report overwrites the previous one and a dropped report is simply replaced next round — that is why there is **no** `report_id` ledger and **no** retry queue beside this table (review decision), while the **CAS the same review kept *is* here** (`version`).

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `fde_id` | `uuid` | `NOT NULL REFERENCES users (id) ON DELETE CASCADE`, part of `PRIMARY KEY (fde_id, cwd)` | **`fde_id` *is* `users.id`** — the station's existing convention (`port_allocations.fde_id`, `fde_networks`). The value is derived from the container token, never from the request body. `ON DELETE CASCADE` because a light nobody can read is garbage, and keeping it would leave the row surviving the user while the UI hides it — the state nobody audits |
| `cwd` | `text` | `NOT NULL`, part of the PK | the directory the light is about, `~/projects/<name>` — same shape and same validator as `chat_sessions.cwd` (`sessions.js#validateSessionCwd`). **Relative, not host-absolute**: writing the host layout into the data is what produced #890's three-way disagreement |
| `version` | `bigint` | `NOT NULL` | **a CAS counter, not an idempotency ledger.** A report whose `base_version` is not the stored `version` matches `WHERE git_light_snapshots.version = EXCLUDED.version - 1` on nothing ⇒ `409 version_conflict` + `details.current_version`. The symptom it buys is "the light that should be red went green" — out-of-order arrival becomes observable instead of silent |
| `facts` | `jsonb` | `NOT NULL CHECK (jsonb_typeof(facts) = 'object')` | **facts only, never a colour** — colour is derived by the reader from facts plus the user's knob, and storing it would put a second source of truth in the DB. The value domain (`repos` ≤ 20, `check_state ∈ ok\|busy\|unreadable\|unchecked_partial\|git_unavailable`, `push_state ∈ synced\|unpushed_or_diverged\|unknown`, …) is whitelisted by the **write** side, deliberately the same layering as 0036/0046/0048: with the enums in a DB CHECK, "a dirty value in the DB ⇒ the reader falls back" is a branch no real machine can ever reach. `jsonb` rather than child tables because **the CAS must be a single statement** to have no intermediate state |
| `received_at` | `timestamptz` | `NOT NULL` | written by the **server** (`statement_timestamp()`), never by the client: "how long since this light refreshed" has to be trustworthy, and a scanner whose clock is off wholesale would otherwise never look stale |

**Value domain / state machine**: no state machine — the row has no lifecycle, only a newer overwrite of the same `(fde_id, cwd)`. Deleting it is the "light is off / never judged" state (the read side answers ⚪ grey with reason `no_snapshot`), so **the rollback loses no data**: `DROP TABLE IF EXISTS git_light_snapshots;` returns the light to "not judged", which is the one thing D9's hard rule allows (never promise on insufficient evidence).

**Who writes, who reads**: write = `PUT /api/internal/git-light` (`portal/src/internal.js#putGitLightSnapshot`, portal.md §9.12b / runner-integration.md §4.2 U14) — one statement, no lease (`X-Claim-Token` is not required: a snapshot belongs to this FDE + directory, not to a run). Read = the D9 read side (issue #1276: `readGitLightSnapshot` + `projectGitLightFacts`, `GET /api/git-light`), which reads this table on every request — **no row ⇒ ⚪ grey `no_snapshot`, a snapshot older than 60s (or a future timestamp) ⇒ `stale`, the container gone ⇒ `container_unavailable`**, all grey and none of them green (`snapshot_available:false`).

---

### 1.54 `subagent_run_notifications` — background subagent terminal-state outbox (issue #1303 T10, migration `0073`)

> **Source: the incremental migration [`deploy/migrations/0073-subagent-notify-outbox.sql`](../../deploy/migrations/0073-subagent-notify-outbox.sql) — the only source.**
> the baseline `docs/data/schema.sql` is frozen and **does not contain this table**.

**Purpose**: one row = "one **background** subagent run reached a terminal state and its parent session has **not** been told yet". `delegate` was front-ground only (the parent waits for the child); with background delegation the child finishes while the parent is very often still running, so the fact has to be **landed in the DB first** and delivered later as a synthetic run (`runs.trigger_kind = 'synthetic'`). Writing the run at the child's terminal moment instead would collide with `runs_one_active_per_session` and lose the notification — there is no *next* terminal state that would come pick it up. Design: `docs/design/subagent-sessions.md` §14.
**Columns added by the same migration (additive, both transparent to old code)**:
- `runs.background boolean NOT NULL DEFAULT false` — **only background children are notified**. Foreground and
  background children share `trigger_kind = 'subagent'`, so keying on that alone notifies every foreground child a
  second time (its result is already the parent's `delegate` tool result). The value arrives from the runner through
  `POST /api/internal/subagent-sessions` (cross-PR contract with #1322) and is written onto the child run row.
- `notify_blocked_at` (a `timestamptz` column on `chat_sessions`, i.e. `chat_sessions.notify_blocked_at`) — the durable fact "the user stopped / archived / offboarded this
  session". `chat_sessions.status` cannot carry it: stopping a parent leaves the session `active`, while the child's
  terminal state may happen much later (reaper / compensation), and without this column the writer cannot tell that
  the parent was stopped and would insert another `pending` row — producing a run right after the user pressed stop.
  Written in the same transaction by `stopSession` / `archiveSession` / offboarding; cleared by `postMessage` when the
  user speaks again (`trigger_kind = 'user_send'` only, so a synthetic run cannot un-block it).
- Two partial indexes, both predicated on `status IN ('pending','delivering')`: `subagent_run_notifications_pending_idx` starts with `parent_session_id` (the deliverer fetching one parent's open rows, oldest first) and `subagent_run_notifications_open_created_idx` starts with `created_at` (the periodic sweep asking 'which parents have waited longest', which has to cross parents — with only the parent-leading index that question is a per-parent scan). Because
  the deliverer must also re-pick **expired claims** (`delivering` with `claimed_at` older than 60s) — a row left
  there by a crash would otherwise be selectable by nobody.

**Why a separate table and not `queued_inputs`** (three reasons, each fatal on its own): ① `queued_inputs.kind` is whitelisted to `steer` / `follow_up` and both mean "**something the user said**", while this table holds **platform-produced events**; ② the queue only delivers at *normal* terminal states (`queued-inputs.js#NORMAL_END_REASONS`), whereas a child's `failed` / `lease_expired` is precisely what the parent needs to hear about; ③ the queue surfaces verbatim in the UI's "waiting to send" area, and drawing subagent output as a user bubble is a lie.

**Column definitions**:

| Column | Type | Constraint | Notes |
|---|---|---|---|
| `child_run_id` | `uuid` | **`PRIMARY KEY`**, `REFERENCES runs (id) ON DELETE CASCADE` | **the primary key *is* the child run.** There are **seven** places that write a child's terminal state (U2 terminal report, both reaper branches, both release branches and `compensateAbandonedChildRun` — six in `internal.js` — plus the `stopSession` cascade in `sessions.js`), and the same terminal state being walked by two of them is the **normal** case (the reaper and a late U2 collide). Keying the row by the run makes "write it in the same transaction" idempotent by construction (`ON CONFLICT DO NOTHING`) — no separate idempotency ledger, and "the same child terminal delivered twice" is unrepresentable. `ON DELETE CASCADE`: a deleted child run takes its undelivered notification with it |
| `child_session_id` | `uuid` | `NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE` | which child session the output came from — the notification text names it |
| `parent_session_id` | `uuid` | `NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE` | the session to notify; the delivery gate asks "is **this** session idle", so "pending notifications of one parent" is this table's primary query (the partial index below is built on exactly that predicate). ⚠ **not** re-derived from `chat_sessions.parent_session_id` at delivery time: a child session can be deleted or archived, and the notification must still go out — the parent id at write time is a **fact**, later derivation is a guess |
| `parent_run_id` | `uuid` | `REFERENCES runs (id) ON DELETE SET NULL` | the parent run that spawned this child (`NULL` on legacy/odd paths). Audit anchor for "which spawn produced this"; **not** part of the gate |
| `status` | `text` | `NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivering', 'delivered', 'discarded'))` | `pending` → `delivering` (CAS-claimed, building the synthetic run) → `delivered`. `discarded` is a **user-intent** terminal (parent stopped / session archived / user offboarded), not a failure. Claiming is a CAS because claim and run creation span **two commits** (`postMessage` opens its own transaction and locks `chat_sessions`; calling it inside ours would self-lock) — a crash in between leaves the row in `delivering`, and the reclaim path uses `claimed_at` staleness (same shape as `queued_inputs#CLAIM_STALE_MS`, the third such lease in this codebase) |
| `outcome` | `jsonb` | `NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(outcome) = 'object')` | **a terminal-state summary, not the child's output**: `{status, reason?, error_code?, error_message?}`, taken from the values already in hand at terminal time. Copying a possibly hundreds-of-KB transcript into an outbox row is treating an event log as storage — the text is read at delivery time and truncated there (`subagent-notify.js#SUBAGENT_NOTIFY_TEXT_MAX_CHARS`). Same layering as 0036/0046/0071: the enum lives on the app side, the DB only guards the shape |
| `claimed_at` | `timestamptz` | nullable | written on `delivering`; the stale-claim reclaim predicate reads it |
| `delivery_nonce` | `text` | `CHECK (delivery_nonce IS NULL OR char_length(delivery_nonce) BETWEEN 8 AND 64)` | This delivery's **boundary nonce**, written when the batch is defined (never regenerated on retry): the value is random and lives in the DB, so a child cannot forge a boundary (round two HIGH-2, applied in round three to the whole batch) |
| `delivery_batch_id` | `uuid` | nullable | Identity of **this delivery batch**: written together with the members, the idempotency key and the assembled prompt in a single statement (`delivery_key IS NULL` guards it, so a batch can't be redefined or split by two deliverers). Members are 'the rows carrying this id'; a retry takes exactly that batch, rows that arrived later form the next one; cleared on `delivered` / `discarded` (round three HIGH-2) |
| `delivery_key` | `text` | nullable | The batch's idempotency key (derived from its sorted member ids). Persisting it means the key and the body are written by the same statement — a retry can't post the same key with a different body |
| `delivery_prompt` | `text` | nullable | The batch's assembled prompt. A retry posts the stored text verbatim instead of re-reading child output and the editable session `title` — that re-read is what made 'same key, different body' |
| `delivered_run_id` | `uuid` | `REFERENCES runs (id) ON DELETE SET NULL` | the synthetic run this notification became — "which run is this notification" must be answerable, otherwise nothing on screen is explainable |
| `delivered_at` | `timestamptz` | nullable | delivery moment (server clock) |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | write order = delivery order (batch merge keeps the narrative chronological) |

**Value domain / state machine**: `pending → delivering → delivered`; `pending`/`delivering → discarded`; a failed claim or a `run_in_progress` collision puts `delivering` **back to `pending`** (the row is not consumed, the next trigger tries again). Every transition and its producer/consumer is listed in §2.

**Who writes, who reads**: write = the seven child terminal call sites — six in `internal.js` (`finishRun`, `reapExpiredRuns` both branches, `releaseRun` both branches, `compensateAbandonedChildRun`) plus the `sessions.js#stopSessionOnce` child cascade — each inside the **same transaction** as the `UPDATE runs … terminal` write, plus the discard paths (`sessions.js#stopSessionOnce` / `archiveSession`, `offboarding.js`). Read/deliver = `subagent-notify.js#deliverPendingNotifications`, triggered after a child terminal commit and after `drainQueueAfterRun`; it merges *all* pending rows of one parent session into **one** synthetic run and pushes the browser frame in the shape of queue delivery (`delivered_run_id`). Rollback: `DROP TABLE IF EXISTS subagent_run_notifications;` — it holds undelivered messages, so dropping it only stops the automatic notification (users still read child sessions themselves).


---

### 1.55 Design-draft tables and columns (remaining items not implemented yet)

> Source of truth for shapes and rationale: `docs/design/application-shelf.md` §3.2/§3.6, `docs/design/checklist-gate.md` §4, `docs/design/agent-api.md` §4. The items listed in this section that are **not yet landed** are not in `schema.sql` or `deploy/migrations/` yet; each lands through its own numbered migration when its slice starts, and items already landed are flagged inline (see §1.3 / the corresponding section). (Already landed elsewhere: `api_tokens.kind/container_id/name` via `0074` — see §1.3; `chat_sessions.subject_type/subject_id/mode` expand columns via `0075` — nullable, constraints pending; **the seven `application_*` tables + `platform_events` + `users.supervisor_id` / `users.account_type` + the `port_observations` / `port_allocations` columns via `0081` — see §1.59, §1.1, §1.9 and §1.37**.)

**Ordered-ID prefixes**: ~~`app` applications, `atr` application transitions, `rel` application releases, `apc` application port claims, `doc` application docs, `dcr` application doc revisions, `ais` application issues, `evt` platform events~~ — **all eight implemented** (issue #1244 slice 2, migration `0081`), alongside `atc` (issue #1354 slice 0). The generator is `portal/src/id.js` (`newID` / `newId(prefix)` ⇒ `<prefix>_` + 16 chars = 20), backed by the global §3.4 / cold-layer `id-convention.md` reference implementation; **every landed prefix is registered in `ID_PREFIXES`, and an unregistered prefix throws** (a typo'd prefix must blow up at the call site instead of landing a dirty ID in a table). Each landed `id` column's DDL CHECK is spelled from the same module's exported `ID_BODY_PATTERN_SOURCE`, and `portal/test/application-schema.test.js` re-verifies that byte for byte — DDL and generator are **one ruler, not two copies** (stricter than the generator would reject real writes on the spot, looser would drop the backstop). **Remaining planned prefixes: `evl` / `ckl` / `cln` / `clr`** (checklist-gate draft; registered when their own migration lands).

**Planned tables**:
- ~~`applications` — application registry (application-shelf §3.2).~~ — **landed** (migration `0081`); see §1.59.
- ~~`application_docs` / `application_doc_revisions` — owner-owned docs + append-only revisions (application-shelf §3.2/§8.2.1).~~ — **landed** (migration `0081`); see §1.59.
- ~~`application_transitions` / `application_releases` — transition and release workflow; `application_releases` carries `precheck_run_id`, `precheck_attempts`, `precheck_note` (no `doc_refresh_run_id`), no checklist columns (application-shelf §9.2).~~ — **landed** (migration `0081`); see §1.59.
- ~~`application_issues` — `ais_` ordered ID; `severity` (`blocking` | `advisory`), `evaluation_id`, `line_key`, partial `UNIQUE(evaluation_id, line_key)` (application-shelf §3.2).~~ — **landed** (migration `0081`); see §1.59 (`evaluation_id` deliberately has **no FK** — `checklist_evaluations` has not landed).
- ~~`application_port_claims` — per-FDE port claim registry (application-shelf §10).~~ — **landed** (migration `0081`); see §1.59 (allocator / quota / approval workflow is slice 8).
- `checklists` / `checklist_lines` / `checklist_evaluations` / `checklist_results` — checklist definitions (master-detail) and run-time evaluations/results (master-detail), `UNIQUE(evaluation_id, line_key)`, `UNIQUE(scope, applies_to, version)`, `UNIQUE(checklist_id, line_key)` (checklist-gate §4). **Still planned (no migration yet)**.
- ~~`platform_events` — high-level platform events for the admin inbox (application-shelf §3.6).~~ — **landed** (migration `0081`); see §1.59 (producers / inbox UI are later slices).
- `agent_tool_calls` — **landed** (issue #1354 slice 0, migration `0080`): `atc_` ordered ID, caller-side tool relay rows for portal-executor runs (`agent-api` §4.3); does not overlap with the existing `tool_calls` table. See §1.58 for the landed shape.

**Planned columns on existing tables**:
- `runs.executor` (`container` | `portal`, default `container`) and `runs.tool_snapshot` jsonb (agent-api §4.2) — **landed** (issue #1354 slice 0, migration `0080`); see §1.58. `executor` is confined by a CHECK to `container` / `portal` (added idempotently via a `pg_constraint`-guarded `DO` block), default `container` so existing runs keep their container-executed semantics; `tool_snapshot` is nullable.
- `chat_sessions.subject_type` / `subject_id` / `mode` — **landed** as nullable expand columns in `0075-chat-sessions-subject.sql` (constraints/backfill stay in the application-shelf slice 2 contract phase; `agent_api` sessions will use `subject_type='agent_api'`, `subject_id=api_tokens.id`, `origin='agent_api'`).
- ~~`api_tokens.kind` / `container_id` / `name` nullable + partial unique index~~ — **landed** in `0074` (see §1.3).
- `git_light_snapshots.facts.repos[].head_sha` (planned whitelist addition; the `idea → project` local-HEAD pin source, checklist-gate §3.3).
- ~~`users.supervisor_id`, service-account fields (`users.account_type` = `human` | `service`, immutable after creation; container presence stays orthogonal via `containers` / `fde_name` — application-shelf §3.5), `application_*` migration columns (application-shelf §13 slice 2).~~ — **all landed** in `0081` (application-shelf slice 2): the two `users` columns are documented in §1.1, the `port_observations.listen_addr` / `is_loopback` pair in §1.37, `port_allocations.last_accessed_at` plus the **retired** `port_allocations_live_global_port_key` in §1.9, and the eight new tables in §1.59.

---

### 1.56 `transcript_messages` / `transcript_events` — events / messages channels (issue #1347 slice A, migration `0076`)

> **Source: the incremental migration [`deploy/migrations/0076-transcript-channels.sql`](../../deploy/migrations/0076-transcript-channels.sql) — the only source.** The baseline `docs/data/schema.sql` is frozen and does **not** contain these tables.

erix-agent 0.42–0.44 turned the `events` and `messages` channels into **required** `TranscriptStore` surfaces (phase 2-d / 3-a); the portal stores each channel in its own table (channel isolation is structural, not a read-side predicate).

**`transcript_messages`** (the messages channel; upstream `appendMessage` / `loadMessages`):
- `id uuid PK`, `transcript_key text NOT NULL` (session scope, = store key / sessionId), `round int NOT NULL CHECK (round >= 0)`, `seq int NOT NULL CHECK (seq >= 0)`, `role text NOT NULL` (`system` | `user` | `assistant`, write-side guard), `origin text NOT NULL` (`host` | `model` | `tool` | `engine` | `judge`, write-side guard), `message jsonb NOT NULL` (provider message object, stored verbatim), `ext_id text` (nullable, ≤255; second idempotency key), `ts text`, `append_seq bigint NOT NULL DEFAULT nextval('transcript_rounds_append_seq_seq')`, `created_at timestamptz NOT NULL DEFAULT now()`.
- Idempotency: `UNIQUE (transcript_key, round, seq)` (payload fingerprint excludes envelope `seq`/`ts`); second unique key is the partial index `(transcript_key, ext_id) WHERE ext_id IS NOT NULL`. Same key + same payload ⇒ `inserted:false`; different payload ⇒ `dedup_payload_conflict`.
- Read side: `loadMessages(key)` returns only these rows ordered by `append_seq`; `load()` / `loadRawRows()` / `getSessionTranscript` project them into legacy `kind:"message"` rows (`dedupKey = <key>:msg:<round>:<seq>`, `roundKey = <key>:round:<round>`) and merge with `transcript_rounds` (old ledgers are byte-identical); events never appear in the other channels.

**`transcript_events`** (the events channel; upstream `appendEvent` / `loadEvents`):
- `id uuid PK`, `transcript_key text NOT NULL`, `event_key text NOT NULL` (idempotency key, `<kind>:<natural key>`), `kind text NOT NULL` (closed set owned by the engine, not checked by the DB), `round int` (nullable; `CHECK (round IS NULL OR round >= 0)`), `payload jsonb`, `invocation_id text`, `ts text`, `append_seq bigint NOT NULL DEFAULT nextval('transcript_rounds_append_seq_seq')`, `created_at timestamptz NOT NULL DEFAULT now()`.
- Idempotency: `UNIQUE (transcript_key, event_key)` (payload fingerprint excludes envelope `ts`/`invocationId`); same key + same payload ⇒ `inserted:false`; different payload ⇒ `dedup_payload_conflict`. `loadEvents(key)` returns only these rows ordered by `append_seq`.
- **Events rows must not be deleted** for resumable runs: they are the only durable home of the non-recomputable facts (whiteboard, todo, semantic slot, one-shot quotas, fold-channel degradations).

**`append_seq`**: both tables share the global sequence `transcript_rounds_append_seq_seq` (created in `0016` for `transcript_rounds`) ⇒ one monotonic order across the rounds/messages/events channels; ordering truth is always `append_seq` (never `created_at`).

**Who writes / reads**: write = `portal/src/internal.js` (`putSessionMessage` / `putSessionEvent`) via the runner's `agentd` → `/api/internal/transcript/:key/messages` / `/events` (same writer fencing as rounds); in-process = `portal/src/transcript-store.js`. Read = the engine (`loadMessages` / `loadEvents` / merged `load`) and the session display projection.

### 1.57 `transcript_folds` — fold-facts channel (issue #1347 slice C, migration `0078`)

> Source: the incremental migration [`deploy/migrations/0078-transcript-folds.sql`](../../deploy/migrations/0078-transcript-folds.sql) — the only source; the baseline `docs/data/schema.sql` is frozen and does not contain this table.

erix-agent 0.44 stopped writing `foldedFacts` into round records (upstream #1284 phase 3-d); a fold is now a single fact stored in this table (upstream `appendFold` / `loadFolds`, an *optional* `TranscriptStore` capability — both methods must be present or the engine falls back to round records and emits `store_folds_channel_absent`).

- `id uuid PK`, `transcript_key text NOT NULL` (= store key / sessionId), `seq int NOT NULL CHECK (seq > 0)` (store-assigned), `fold_id text` (nullable, idempotency key), `cut_round int`, `cut_msg_seq int`, `from_round int`, `rounds int`, `title text`, `description text` (the body, stored verbatim; an old mechanical fold's sentinel first line is stripped on read), `tokens_before int`, `tokens_after int`, `created_at text` (ISO string kept verbatim), `extra jsonb NOT NULL DEFAULT '{}'::jsonb` (unknown top-level keys, same discipline as messages/events). Twelve columns per upstream `FOLD_RECORD_COLUMNS` — **no `origin` / `source` / `strategy` column**.
- **`seq`** is allocated by the store with optimistic retries (no advisory lock; safe whether or not the caller holds a transaction): each attempt seeds from the merged set "this channel ∪ the round records' `foldedFacts`", returns the existing row for an already-booked `foldId` (idempotent, no new row), otherwise takes merged-max `seq + 1` (strictly increasing) and runs `INSERT ... ON CONFLICT DO NOTHING RETURNING`; a unique-key collision (concurrent same `seq` / same `foldId`) re-reads and retries a bounded number of times. **Does not participate in the cross-channel `append_seq`** (which only rounds/messages/events share) — `loadFolds` orders by this table's own `seq ASC`.
- Idempotency: `UNIQUE (transcript_key, seq)` (the DB backstop for strict-increasing) + partial unique `(transcript_key, fold_id) WHERE fold_id IS NOT NULL`. The write uses `ON CONFLICT DO NOTHING` + re-read (never a raw `23505` thrown into the caller's transaction); reading the round records fails ⇒ fail-closed throw (never seed the `seq` from the channel alone).
- **Read-side projection** (`portal/src/transcript-folds.js#projectFoldFactsOntoRoundRecords`): folds rows are projected back onto the cut round's record as `foldedFacts = {text, title?, from, to, rounds, bytes, foldId, seq}` (empty description ⇒ no `text` key; a record that already carries `foldedFacts` — old ledger — is never overwritten; no fold rows ⇒ the input array is returned by the same reference). Applied inside `readLedgerRows`, so `load` / `loadRawRows` / `getSessionTranscript` and the session display all read one ledger; events never participate.
- **Who writes / reads**: write = `portal/src/internal.js#putSessionFold` → `PUT /api/internal/transcript/:key/folds` (returns the booked row including the store-assigned `seq`) via the runner's `agentd` `appendFold`; read = `getSessionFolds` / `loadFolds` plus the projection above.

### 1.58 `agent_tool_calls` — caller-side tool relay rows (issue #1354 slice 0, migration `0080`)

> Source: the incremental migration [`deploy/migrations/0080-agent-api-foundation.sql`](../../deploy/migrations/0080-agent-api-foundation.sql) — the only source; the baseline `docs/data/schema.sql` is frozen and does not contain this table. Design: `docs/design/agent-api.md` §4.3 / §6.6.

The portal-executor run path (agent-api slice ≥1) calls *caller-provided* tools; each call is persisted here so a crash can be recovered (persist `pending` before dispatch, write `result`/`error` + a terminal status on completion). **Does not overlap with `tool_calls`** (§1.19): `tool_calls` is the *event-stream mirror* of container-executed tools (uuid PK, upserted from U3 `tool_use` events, feeding the approvals/tool_outputs composite FK); `agent_tool_calls` is the *relay execution record* of caller-provided tools under the portal executor (ordered-ID PK, participates in the `last_seq` history cursor). Independent shapes, no shared rows, no cross FK.

- `id varchar(32) PRIMARY KEY` — `atc_` ordered ID from `portal/src/id.js` (`newId('atc')`, 20 chars); string single-layer PK, no `bigNumberStrings`.
- `call_id varchar(32) NOT NULL UNIQUE` — the credential handed back by the caller relay (initially equal to `id`); uniqueness is on `call_id` alone (§4.3, no `(run_id, call_id)`).
- `session_id uuid NOT NULL REFERENCES chat_sessions (id)` — type follows the existing `chat_sessions.id` PK; plain reference (no `ON DELETE CASCADE`, the house convention).
- `run_id uuid NOT NULL REFERENCES runs (id)` — type follows `runs.id`; plain reference.
- `seq bigint NOT NULL` — same type as `chat_sessions.last_seq`, allocated by that allocator, participates in the history cursor (§4.5).
- `tool_name text NOT NULL` — the caller tool invoked (whitelist validated application-side, §6.1).
- `args jsonb` / `result jsonb` / `error jsonb` — nullable.
- `status text NOT NULL CHECK (status IN ('pending', 'done', 'error', 'timeout', 'cancelled'))` — the relay lifecycle (§6.3/§6.6); `pending` = booked, awaiting execution; `done` / `error` / `timeout` / `cancelled` are terminal states.
- `created_at timestamptz NOT NULL` — **written by the application**, the DDL does NOT set a `DEFAULT CURRENT_TIMESTAMP` (avoids DB/app timezone mixing, §5 of the ID convention); `completed_at timestamptz` — nullable (unfinished).
- Indexes: `(session_id, seq)` (history-cursor read, §4.5) and `(run_id, status)` (recovery scan of non-terminal rows, §6.6).

**`runs.executor` / `runs.tool_snapshot`** (same migration `0080`): `runs.executor text NOT NULL DEFAULT 'container'` with CHECK `executor IN ('container', 'portal')` (constraint added idempotently via a `DO` block guarded on `pg_constraint` — Postgres has no `ADD CONSTRAINT IF NOT EXISTS`); `runs.tool_snapshot jsonb` (nullable) freezes the run's tool list at creation (§4.4). Default `container` keeps every existing run container-executed (pure expand).

**Slice-0 boundary**: migration `0080` only lays the DDL; there is no `/api/agent/*` route, no Worker executor, no `agent_tool_calls` write logic, and no `appendUserTurn(mode:"pending")` switch yet (each is a later slice).

### 1.59 Application-shelf tables (issue #1244 slice 2, migration `0081`)

> Source: the incremental migration [`deploy/migrations/0081-application-shelf-schema.sql`](../../deploy/migrations/0081-application-shelf-schema.sql) — the only source; the baseline `docs/data/schema.sql` is frozen and does **not** contain any of these tables or columns. Design: `docs/design/application-shelf.md` §2.2 / §3.1–§3.6 / §10.1 (the single basis for this DDL).

Eight tables land here, all keyed by **ordered IDs** (`varchar(32)`, value = `<prefix>_` + 16 chars from `portal/src/id.js`; the per-column CHECK is spelled from the module's own `ID_BODY_PATTERN_SOURCE`, pinned byte-for-byte by `portal/test/application-schema.test.js`). Every timestamp is **written by the application** — the DDL sets no `DEFAULT CURRENT_TIMESTAMP` / `now()` on any of these columns (same ruling as `0080`). FK actions follow the house convention (**plain references, no `CASCADE`**), the one deliberate exception being `users.supervisor_id … ON DELETE RESTRICT` (§1.1). Slice 2 lands **schema only**: no routes, no write path, no UI, and no data migration (the one-off rename / backfill / route-regeneration guide of application-shelf §12 is the runtime half of this slice, landing with slice 8).

**`applications`** (`app_`) — the registry **is** the truth (§3.1): a row without a directory is an error, a directory without a row stays off the shelf. `display_name text NOT NULL` (free text, the short ID stays ASCII), `icon` (nullable preset key / emoji / platform-hosted upload reference), `owner_user_id uuid NOT NULL REFERENCES users (id)`, `kind` ∈ `playground` | `idea` | `project`, `status` ∈ `initializing` | `active` | `archived` (**no default** — the writer must state it; a row is born `initializing` and the application-side runner advances it to `active` once local git is confirmed; `archived` is a reversible soft-hide, the hard delete is an explicit admin action), `summary` (nullable one-liner for public cards), the repository-binding quartet `repo_host` / `repo_org` / `repo_name` / `repo_branch` plus `repo_verified_at` (nullable — the two host-mode validations are application-side, §8.4), `created_at` / `updated_at` (both required), `archived_at` and `archived_by` (nullable, → `users`). Indexes: `applications_id_owner_uq (id, owner_user_id)` — a **composite-FK target**, `id` alone is already unique — plus `applications_owner_idx (owner_user_id)` (own shelf) and `applications_public_idx (kind, updated_at) WHERE kind IN ('idea','project') AND status <> 'archived'` (public board, §4.3: playgrounds never reach it).

**`application_docs`** (`doc_`) / **`application_doc_revisions`** (`dcr_`) — owner-owned documents with an append-only revision ledger (§3.2 / §8.2.1). One live row per `(application_id, doc_type)` (`application_docs_app_type_uq`, a complete unique index — both columns are `NOT NULL`); `doc_type` ∈ `overview` | `requirements` | `design` | `operations` | `decisions` | `links`; `title`/`content_md` are `NOT NULL` (**empty content is allowed** — "the doc is empty" is a gate verdict, not a `NULL`), `content_sha256` (`CHECK ~ '^[0-9a-f]{64}$'`, the optimistic-concurrency baseline), `source_commit` (nullable, `~ '^[0-9a-f]{40}$'`), `updated_by` → `users` and `updated_by_kind` ∈ `user` | `agent`. The revisions table is the same audit quartet plus `doc_id` → `application_docs` and `created_at` — **no `updated_at`**: rows are never modified or deleted (revert = append). Content length / sanitisation / "no secrets" are content governance (§3.2) and stay out of DDL; visibility follows the application, there is no per-doc visibility column.

**`application_transitions`** (`atr_`) — the `kind` promotion approval (§3.2 / §8.1): `kind` ∈ `playground_to_idea` | `idea_to_project` (adjacent pairs only, so no `from_kind`/`to_kind` columns), `status` ∈ `pending` | `approved` | `rejected`, `requested_by` → `users`, and the nullable decision trio `decided_by` / `decided_at` / `decision_note`. `application_transitions_pending_uq (application_id, kind) WHERE status = 'pending'` is §3.2's explicit partial unique index — **at most one pending promotion per application per kind** (it is also the write side's `ON CONFLICT` target). No `checklist_version` / evidence columns in v1: the checklist is hardcoded in code and the action itself goes to `audit_log` (§3.2); approver qualification (a supervisor, never self-approval) is application-side.

**`application_releases`** (`rel_`) — `project` releases with precheck + approval (§3.2 / §9.2): `release_no integer` (**nullable — issued atomically at approval**, so a rejected / precheck-failed request does not burn a number; PG's unique index is `NULLS DISTINCT`, so many pending rows coexist under the complete `application_releases_app_no_uq (application_id, release_no)`), `source_branch NOT NULL DEFAULT 'main'` (the one documented default; there is no tag / `git_ref` input), `commit_sha` (`~ '^[0-9a-f]{40}$'`, pinned when the request arrives — the remote branch head is never re-read afterwards), `notes` (release notes stay here, not in `application_docs`), `status` ∈ `pending_precheck` | `precheck_failed` | `pending_approval` | `approved` | `rejected`, `precheck_run_id` → `runs` (the review service account's run), `precheck_attempts NOT NULL DEFAULT 0`, `precheck_note` (including a docs-gate failure reason), plus the requester / decider / timestamps quartet. `application_releases_inflight_uq (application_id) WHERE status IN ('pending_precheck','pending_approval')` keeps **at most one in-flight release per application** while terminal rows never block a new request; `application_releases_approved_idx (decided_at) WHERE status = 'approved'` backs the public board's "latest approved release".

**`application_issues`** (`ais_`) — tickets opened against an application by review / precheck / evaluation (§3.2): `source` ∈ `evaluation` | `precheck` | `transition` | `user`, `status` ∈ `open` | `closed`, `severity` ∈ `blocking` | `advisory`, `title`/`body_md`, `evaluation_id uuid` (points at `checklist_evaluations`, **a table that has not landed — hence no FK**, the type still follows the design), `line_key` (the check item that fired, nullable), `created_by` (nullable — a `system` origin has no user row) with `created_by_kind` ∈ `agent` | `user` | `system`, and the closing trio `closed_by` / `closed_at` / `closed_note`. `application_issues_eval_line_uq (evaluation_id, line_key) WHERE evaluation_id IS NOT NULL AND line_key IS NOT NULL` makes retry idempotent (one issue per evaluation per check item) without colliding non-evaluation rows; `application_issues_open_idx (application_id) WHERE status = 'open'` backs the open-items panel. Reviewers are **read-only** on docs: a missing document opens an issue, and the page prefills a conversation action rather than auto-sending (decision D9).

**`application_port_claims`** (`apc_`) — "registering reserves" (§3.4 / §10.1): `fde_id` → `users`, `application_id` → `applications`, `port_allocation_id` → `port_allocations` (**nullable**: a `pending` claim has no allocation yet — an unapproved port gets no route/URL, the allocation row is created on approval; `CHECK (port_allocation_id IS NOT NULL OR status <> 'active')` keeps "an `active` claim always holds its allocation"; MATCH SIMPLE means pending/rejected/revoked rows skip the composite FK below — deliberate), `port integer NOT NULL` (**no range CHECK here** — the composite FK below pins `port` to the referenced allocation's port when an allocation exists, and the number pool `22000–29999` for live rows is owned by `0019`'s state-branched CHECK on that table, §1.9; the composite FK does **not** check the allocation's `state`, so a claim pointing at a historical `released` row is only bounded by the write-side whitelist `isPreviewPortInPool`), `launch_command text NOT NULL` (what the scanner compares `cmdline` against), `status` ∈ `pending` | `active` | `rejected` | `revoked`, `requested_by` → `users` (required — the owner who filed the claim), `created_at` / `updated_at` required, plus the nullable audit traces `decided_by` / `decided_at` (over-quota `pending` → admin verdict) and `decision_note` (approval / rejection / revocation reason; a revocation timestamp goes into `decided_at`, there is no separate `revoked_at` column). `application_port_claims_live_uq (fde_id, port) WHERE status IN ('pending','active')` is the reservation itself — **both pending and active hold the slot**, while `revoked` / `rejected` history is kept for audit and releases the number for reuse; `application_port_claims_app_idx (application_id) WHERE status IN ('pending','active')` is the UI / heartbeat read path. The ≤ 10 auto-admit per FDE and the above-quota approval flow are decided inside a transaction with a per-FDE lock — **application-side** (slice 8). ⚠️ **Cross-table consistency is delegated to two composite FKs** (§10.1): `(port_allocation_id, fde_id, port) → port_allocations (id, fde_id, port)` means a claim's port *is* the referenced allocation row's port on the same FDE, and `(application_id, fde_id) → applications (id, owner_user_id)` means a claim's FDE *is* the application owner. **Side effect on archival**: `port_allocations` rows are now referenced, so the reaper's future hard delete of expired `released` rows must first dispose of the claims pointing at them — see §4 (and note §10.1's end-state reading is "keep historical rows for audit" anyway; the reaper delete is not implemented in code today).

**`platform_events`** (`evt_`) — the admin inbox (§3.6): `event_key text NOT NULL` (dedup key, e.g. `job_timeout:<run_id>:lease|:exhausted` — the suffix pins which fact dimension fired, so the same run's lease-expiry and attempts-exhausted facts get separate rows; recordEvent only refreshes `last_seen_at`/`occurrence_count` on conflict, never title/body), `type text NOT NULL` (**open set** — the values in §3.6 are examples, so there is deliberately **no CHECK**, the write side owns the whitelist like `0036`/`0046`), `severity` ∈ `critical` | `warning` | `info`, `status` ∈ `open` | `acknowledged` | `resolved` | `dismissed`, `title`/`body`, `detail jsonb` (`CHECK (detail IS NULL OR jsonb_typeof(detail) = 'object')` — an evidence snapshot, and only fields a query facade actually needs become columns, §2.3), `source` ∈ `watchdog` | `manager_agent` | `service`, `subject_type` / `subject_id` (nullable cross-table pointers, **no FK** by design — §5.3 subject vocabulary), `first_seen_at` / `last_seen_at` / `occurrence_count NOT NULL DEFAULT 1`, the acknowledgement / resolution pairs and `resolution_note`, plus `created_at` / `updated_at`. `platform_events_open_uq (event_key) WHERE status IN ('open','acknowledged')` is why an unresolved event cannot be opened twice — the write side updates `last_seen_at` / `occurrence_count` on that key (the partial index **is** the `ON CONFLICT` target), while `resolved` / `dismissed` free the key for a genuinely new occurrence; `platform_events_inbox_idx (status, last_seen_at)` backs the list. **Events never expire by time** — leaving the inbox requires an explicit verdict.

**Value domains left on the write side by design** (§3.5 / §14 layering: the DB pins mechanically-decidable shapes, semantics live in code): the `platform_events.type` open set, cycle detection for `supervisor_id` beyond the self-loop, `account_type` immutability, doc content length / sanitisation, and `kind='project' ⇒ repository binding present` (§8.2 "required columns present" is a server-side check).

**Slice-2 boundary**: migration `0081` lands the schema and the two index changes on `port_allocations` only. Nothing writes or reads these tables yet; the one-off data guide (directory renames, session-subject backfill, releasing the pre-existing global port allocations, route regeneration — application-shelf §12) and the allocator rewrite land with slice 8.

---

## 2. State machines

> Acceptance anchor: **every state lists its producer and its consumer**. Transitions are executed by the application layer, and the DB layer confines the value set with CHECKs; "illegal transition" enforcement lives in the application layer (portal / runner each write only the transitions they own, see each table's "who writes").

### 2.1 `runs.status`

```
                 ┌──────────┐  stop: never started ⇒ portal writes the terminal state directly  ┌──────────┐
                 │  queued  │ ───────────────────────────▶ │ finished │ (termination.reason='aborted',
                 └────┬─────┘   (#277: run_queue → cancelled at the same time) │ detail='cancelled_before_start')
        runner claims/starts │                                        └──────────┘
                 ┌────▼─────┐   POST /stop (cancel_requested)
                 │ running  │ ─────────────────────────────▶ cancelling  ──┐
                 └────┬─────┘   (already executed, waiting for the worker to report its terminal state; A2: never back to running) │
        run_end normal  │  abnormal (persistence_failed retries exhausted / rate_limited / max_attempts_exceeded; `checkpoint_failed` retired since #640)
                 ┌────▼────┐   ┌────────┐                        U2 convergence after worker abort ─┤
                 │ finished│   │ failed │                             → finished / failed
                 └─────────┘   └────────┘
   cancelling semantics (#277 tightened): **already executed (once claimed by a worker), now waiting for the worker to report its terminal state**; a run that was never executed does not enter this state when stopped (see the `queued` row of the §2.1 table)
   cancelling convergence: after the runner terminates → finished (termination.reason='aborted') or failed
   (a crash ≠ an immediate terminal state: worker/agentd crash → §2.8 crash recovery, re-claim and continue within attempts)
   (exception A2: container already dead + cancelling → portal (reaper) converges to finished/aborted, never back to pending to continue)
```

> In the UI, "cancelled" is a **host-side display state**: derived from `cancel_requested_at` + `termination.reason='aborted'`, not an independent engine termination value (for the engine's current reason set see §1.7).

| State | Producer | Consumer |
|---|---|---|
| `queued` | portal: `POST /api/sessions/:id/messages` creates the run (portal.md §4.3) | agentd: claim picks it up and starts it (→ `running`, via the internal API, portal.md §9); portal: the stop endpoint (**#277: stopped before it ever started → straight to `finished` (`aborted` + `detail='cancelled_before_start'`) + `run_queue` dequeue in the same transaction, no longer entering `cancelling`, **and in that same transaction the `role='user'` messages of this run get the deletion marker `messages.cancelled_at` (#346: the engine side no longer redoes them as pending work, the UI still shows them)****, portal.md §4.5), the `runs_one_active_per_session` constraint |
| `running` | agentd reports the worker's `running` signal over U2 `/state` (spec §9.3; the engine store method `markRunState` was retired in #1347 slice B), **portal persists it** (D1') | portal: SSE status display, `GET /api/runs/:id`; FDE: the pre-state for stop / approval operations |
| `cancelling` | portal: `POST /api/sessions/:id/stop` writes `cancel_requested_at` + the state (portal.md §4.5) — **entered only from `running`** (#277 tightened: this state means "already executed, waiting for the worker to report its terminal state"; a run that never started does not go through it) | agentd: on receiving SSE `stop_request` (primary) / the heartbeat's `stop_run_ids` (fallback) it aborts the worker (runner-integration §4.3/§10); portal: SSE shows "stopping" |
| `finished` (terminal state) | the worker finishes and reports → agentd submits the terminal payload via the internal API (carrying the `termination` / `usage` summaries, portal.md §5.3-13 / §9), **portal converges and persists it** | portal: messages land in `messages`, usage is recorded in `usage_ledger`, run-scoped ports are released (→ `released`); UI: display |
| `failed` (terminal state) | **terminal only, no rollback (A5 final)**: attempt-level failures **never** write `runs.status='failed'` (they are recorded in `run_queue.attempts` + `audit_log`, and `runs.status` stays `queued/running`); `failed` is produced only by **non-retryable errors** (`checkpoint_failed` retries exhausted / `rate_limited`) or an exhausted crash loop (`max_attempts_exceeded`) (§2.8/§2.9) | portal: error display and notification (spec §14 long-task notifications), usage/port wrap-up; FDE: may resubmit manually (a new run, not an automatic resume) |

> A terminal state can never change again (no outgoing edges that produce a new state); the converger of `cancelling` is **always the runner**, the **sole exception** being "container already dead (3 heartbeat losses) and the lease expired" — at that point the runner no longer exists, so portal (reaper) converges it to `finished` (`termination.reason='aborted'`, A2), leaving no dangling `cancelling`.

### 2.2 `port_allocations.state`

```
 created (project/run port allocation: one DB transaction writes port_allocations + the route outbox)
        │
   ┌────▼─────┐  first forward-auth pass-through (idempotent upgrade)   ┌────────┐
   │ allocated│ ──────────────────────────────────────▶ │ active │
   └────┬─────┘                                         └───┬────┘
        │        project deleted / run ended / quota reclaimed (one DB transaction writes an outbox tombstone)      │
        └──────────────────────┬────────────────────────────┘
                            ┌──▼──────┐
                            │ released│ (released_at required, the reaper cleans up periodically)
                            └─────────┘
```

| State | Producer | Consumer |
|---|---|---|
| `allocated` | portal: the allocation transaction at project creation / run start (spec §7.2 step 3 / §8.2) | forward-auth: pass-through (portal.md §2.7 step 2); portal: one DB transaction writes `port_allocations` (desired state) + the route outbox; `ports.json` is written atomically by portal to the bind mount after the transaction commits; the reconciler publishes Traefik routes asynchronously and idempotently (same source, spec §8.1) |
| `active` | portal: the idempotent upgrade after the first forward-auth pass-through (`200 + X-Auth-User`) (`UPDATE ... WHERE state='allocated'`, spec §8.6) | forward-auth: pass-through; UI: the "online" display on the preview card; reports |
| `released` (terminal state) | portal: project deletion / run end / reaper reclamation (spec §8.2) | forward-auth: **403** (portal.md §2.7); the allocator: the port and hostname become reusable (the partial unique index no longer covers them); reaper: expiry cleanup |

> Finalized (spec §8.6): `allocated → active` is triggered by the **first forward-auth pass-through** (`200 + X-Auth-User`). In the same request handling after the pass-through decision passes, portal upgrades idempotently (`UPDATE ... SET state='active' WHERE id=$1 AND state='allocated'`): only the first pass-through upgrades, later ones affect 0 rows, and an already `released` row is never upgraded by mistake; the upgrade **does not write the route outbox and does not re-publish routes** (the forwarding semantics of `allocated` / `active` are identical, spec §8.6). The `active` state lives in the DB (principle three) and does **not fall back** after the FDE container / Traefik route / `ports.json` is rebuilt; the only rollback path is `released` (there is no reverse `active → allocated` transition). P1 has no preview routes, so during P1 an allocation is always `allocated`, and `active` only appears once P2 preview is enabled.

### 2.3 `approvals.status`

```
 runner tool interception / the judge requires approval
        │
   ┌────▼────┐   the FDE decides (POST /api/approvals/:id)
   │ pending │ ─────────────┬──────────────┐
   └────┬─────┘        ┌────▼────┐   ┌────▼───┐
        │ no decision in 10min    │ approved│   │ denied │
        │ (portal stamps it)  └────┘   └────────┘
   ┌────▼────┐
   │ expired │ (terminal state, fixes the #10 audit distortion; late decisions are rejected)
   └─────────┘
```

| State | Producer | Consumer |
|---|---|---|
| `pending` | produced by the worker-side judge / tool interception, relayed via agentd, ticket created by portal (spec §9.1; portal.md §4.8/§9) | FDE: the `GET /api/approvals?status=pending` list and decision; notification (spec §14 "notify when approval is needed"); the approval reaper: 10min timeout → `expired` |
| `approved` (terminal state) | FDE: `POST /api/approvals/:id` (`decision=approve`) | worker: after receiving the decision via the agentd relay (SSE fast lane + polling fallback, runner-integration §10) it continues executing that tool call; audit |
| `denied` (terminal state) | same as above (`decision=deny`) | worker: does not throw, feeds "denied" back to the engine as the tool_result (runner-integration §10.1); audit |
| `expired` (terminal state) | portal approval reaper: `pending` hanging for **10 minutes** ⚠️ with no decision → set to `expired` (writes `expired_at`, #10 / topology.md §4-L6) | worker: agentd's local 10min timeout converges as denied (does not wait for portal to stamp it); FDE: late decisions are rejected (`409 approval_expired`, portal.md §9.10); audit |

> `409 already_decided` / `409 approval_expired` (portal.md §4.8/§9.10) are backstopped by the conditional update (`UPDATE ... WHERE status='pending'`); terminal states have no outgoing edges.

### 2.4 Secondary state machines (overview)

| table.column | State set | Producer → Consumer (key points) |
|---|---|---|
| `containers.status` | `creating / running / stopped / exited / removed` | produced by portal lifecycle operations (spec §7.2/§7.3); consumed by: task dispatch (pull model: the message landing returns 202 immediately, the container claims it itself once recovered, portal.md §6.3), heartbeat detection (a long `running` stretch with no heartbeat → treated as `exited`, 3 losses ≈45s ⚠️, runner-integration §4.2) |
| `chat_sessions.status` | `active / archived` | produced by the FDE archive operation; consumed by: list filtering, the SSE first-connection strategy |
| `users.status` | `active / disabled / awaiting_credential` | produced by onboarding / offboarding / IdP reconciliation (spec §7.3); consumed by: login and forward-auth rejection, container stop |
| `run_queue.status` | `pending / claimed / done / cancelled` | portal enqueuing produces `pending`; agentd claim (→ `claimed`, `claimed_at`/`lease_until`/`owner_container_id`/`claim_token` required, enforced by a CHECK, attempts+1) → completion `done` / cancellation `cancelled`; expired leases are reclaimed by the reaper (A1/A2 final): `runs.status='cancelling'` → `cancelled` + runs `finished` (aborted); otherwise `attempts < max_attempts` → back to `pending` (**attempts unchanged**), `attempts >= max_attempts` → `done` + runs `failed` (`max_attempts_exceeded`, §2.8) |
| `queued_inputs.status` | `pending / delivering / delivered / recalled / discarded` | `pending` is produced by `POST …/queued-inputs` (inside the session row lock, deciding the active run in the same transaction); `delivering` is produced by the CAS claim on terminal-state dequeue (0 rows = someone else got there first, give up this round); `delivered` is written back after a successful delivery (carrying `run_id`); `recalled` is produced by `DELETE …/queued-inputs` taking back the whole queue; a failed delivery **goes back to `pending`** (the next terminal state tries again), and only when the session already 404s does it become `discarded`. Consumers: the session-detail `queued_messages` snapshot, the `queue_update` SSE, and the cap-check count. **An expired `delivering` counts as claimable** (criteria: the `claimed_at` row of §1.29) **and counts toward the cap** | 
| `preview_grants.state` | `active / used / revoked / expired` | `active` is produced by portal issuing (ticket) / forwardAuth exchanging (session); `used` is set by forwardAuth in the same transaction when it validates a ticket for the first time; `revoked` is set by explicit revocation / the allocation becoming released / the user being disabled; `expired` is lazily stamped by the reaper per `expires_at` |
| `macro_runs.status` | `pending / running / done / skipped / failed / superseded` | **the lifecycle axis** (`criterion` is the other axis: five criterion values, unchanged once written, part of the idempotency key, not a state machine ⇒ see §1.33). `pending` is produced by `macros.js#claimMacroRun` (`INSERT … ON CONFLICT DO NOTHING`, returns `null` when the race is lost); `running`/`done`/`failed` are advanced by the W2 executor via `finishMacroRun` (filling in `finished_at` on entering a terminal state); `skipped` = blocked by a gate, **always carrying `skipped_reason`** (all nine enumerated: `budget_exhausted` / `quiet_hours` / `human_present` / `run_in_progress` / `deferred` / `deferred_timeout` / `active_run_in_cwd` / `cancelled_by_user` / `review_unavailable` (review temporarily unavailable, added by migration `0045`, `verdict` stays NULL and does not pose as done) — "why it did not run" is a grouping dimension the panel needs, no free text left for it); `superseded` = replaced by a newer run in the same bucket. **W1 has only `pending` and manual wrap-up, no active execution** |
| `macro_runs.verdict` | `pass / red / no-op-claim / needs-human / unclassified` | **the outcome-verdict axis** (not a lifecycle: `status` is a separate row, the two axes must not be merged into one column). Single source of truth = `VERDICT` in `portal/shared/macro-kinds.js` (`MACRO_VERDICTS` in `macros.js` is merely its exported alias); the DB-side `CHECK` allows `NULL` (only `done` should carry a verdict). Producer: `macro-review.js` maps the model's **first line** verdict into the normalized taxonomy (`VERDICT_BY_LABEL`: pass, rectify, unproven-changes and needs-human labels respectively; the regex anchors on the first line and **fails closed** — a missing line / BOM / Markdown / case or spacing variation / unknown value ⇒ `unclassified` with the original wording kept in `verdict_raw` plus a `review_unclassified` notification). `macros.js#finishMacroRun` adds a semantic gate: `status='done'` while `verdict` is not given ⇒ **fill in `unclassified`** (better to explicitly admit no classification than to leave a NULL that lets the panel merge "never judged" and "could not judge" into one number); when `skipped` (including `review_unavailable`, migration `0045`) `verdict` **stays NULL**, not posing as done. **Consumption rules**: only `red` triggers a feed-back remediation run (`needs-human` escalates to a human + notification, `pass`/`no-op-claim` neither feeds back); `verdict` and `verdict_raw` are stored in two separate columns precisely so that the outcome can be recomputed from the original wording after the taxonomy changes |
| `platform_events.status` | `open / acknowledged / resolved / dismissed` | (§1.59, migration `0081`) `open` is produced by any producer (`watchdog` / `manager_agent` / `service`) upserting on `event_key` — the partial unique index `platform_events_open_uq` **is** the conflict target, so a repeat occurrence of an unresolved event updates `last_seen_at` / `occurrence_count` instead of opening a second row; `acknowledged` / `resolved` / `dismissed` are explicit admin verdicts (`acknowledged_by` / `resolved_by` + timestamps, resolution carries `resolution_note`). ⚠️ **An event never leaves the inbox by itself** — no time-based expiry; `resolved` / `dismissed` free the `event_key` for a genuinely new occurrence. Consumers: the admin inbox list (`platform_events_inbox_idx`); the producers are a later slice |
| `applications.status` | `initializing / active / archived` | (§1.59, migration `0081`) `initializing` is the birth state (**no column default** — the writer must state it), the application-side runner advances it to `active` after confirming the local git repository; `archived` is a **reversible soft-hide** (`archived_at` / `archived_by`), and the hard delete is a separate explicit admin action. Consumers arrive with the shelf UI slices (§4.3 board filters exclude `archived`); nothing reads it at slice 2 |
| `application_transitions.status` | `pending / approved / rejected` | (§1.59) `pending` is produced by an owner requesting a `kind` promotion; at most one pending row per `(application_id, kind)` — the partial unique index `application_transitions_pending_uq` is the write side's `ON CONFLICT` target. Approver qualification (a supervisor, never self-approval) is application-side; `decided_by` / `decided_at` / `decision_note` record the verdict |
| `application_releases.status` | `pending_precheck / precheck_failed / pending_approval / approved / rejected` | (§1.59) `pending_precheck` is the request state (commit already pinned, `release_no` still NULL — it is issued **only** at approval, so a rejection does not burn a number); precheck failure lands on `precheck_failed` with `precheck_attempts` + `precheck_note`; `pending_approval` is the second queue; `approved` / `rejected` are terminal (`decided_at` feeds the board index). `application_releases_inflight_uq` keeps at most one row in the two `pending_*` states per application; `precheck_run_id` links the precheck `runs` row |
| `application_issues.status` | `open / closed` | (§1.59) `open` is opened by review / precheck / evaluation (`source`, `severity`, `evaluation_id` + `line_key` with the retry-idempotency partial unique index) or by a user; `closed` happens when the gate passes after the owner fixes the gap, or by hand with `closed_note`. Consumers: the application page's open-items panel (`application_issues_open_idx`) with a prefilled conversation action (never auto-sent, decision D9) |
| `application_port_claims.status` | `pending / active / rejected / revoked` | (§1.59) `pending` is produced when a registration exceeds the per-FDE auto-admit quota (≤ 10 auto-advances to `active` in the same transaction under a per-FDE lock — slice 8), `rejected` is the admin verdict, `revoked` releases the reservation. **`pending` and `active` both hold the (fde_id, port) slot** (`application_port_claims_live_uq`); `rejected` / `revoked` rows are kept for audit and free the number. ⚠️ A claim's row pins `port_allocations` through two composite FKs — see §1.9 / §4 |

### 2.5 `route_outbox.state`

```
 portal writes desired state + the outbox row + increments route_revisions in the same transaction (revision increases)
        │
   ┌────▼─────┐   reconciler claim (FOR UPDATE SKIP LOCKED, writes claimed_at/lease_until/worker_id)   ┌────────────┐
   │ pending  │ ────────────────────────────────────────────────────────────────────────────────▶ │ processing │
   └──────────┘                                                                                    └─────┬──────┘
                         lease expired without completion → the reaper reclaims it to pending (attempts+1) │
                                              publish failed and attempts < max → back to pending (backoff retry, attempts+1)
                                                         publish succeeded│  publish failed and attempts exhausted
                                                        ┌───────▼──┐   ┌───────┐
                                                        │ published│   │ failed │ (terminal state: manual intervention)
                                                        └──────────┘   └───────┘
```

| State | Producer | Consumer |
|---|---|---|
| `pending` | portal: any transaction that writes desired state also writes one outbox row at the same time (revision increasing, see `route_revisions`); the reaper reclaims expired `processing`; the reconciler returns it when publishing fails and `attempts < max` | reconciler: claim and process |
| `processing` | reconciler: claiming (atomic, `FOR UPDATE SKIP LOCKED` + writing `claimed_at`/`lease_until`/`worker_id`, to avoid double consumption) | the reconciler itself: sets `published` after a successful publish |
| `published` | reconciler: after Traefik dynamic-config generation + validation + atomic replacement + a successful reload | the reconciliation job: compared against the file provider (four-way reconciliation, topology.md §8) |
| `failed` | reconciler: publishing failed and `attempts` exhausted (≥5 ⚠️) or not retryable | **terminal state**: alert + manual intervention; **does not automatically go back to `pending`** |

> **Complete state machine (matching the schema.sql comments)**: `pending → processing → published`; from `processing`, a publish failure with `attempts < max` → back to `pending` for a backoff retry (1s→2s→5s→10s→30s capped, attempts+1); `attempts` exhausted → `failed` (the **terminal state** for manual intervention, no automatic retry). A `processing` row whose lease expired without completion is reclaimed by the reaper to `pending` (attempts+1).
> **Monotonic version + latest-wins**: before consuming, the reconciler first queries `route_revisions` (`FOR UPDATE`) for the current head and **accepts only rows with `revision = head.revision`**; late old events with `revision < head` (including a delete tombstone arriving later with a smaller revision) are **discarded across the board and never published**. `published` rows are append-only history (kept for audit/reconciliation); when desired state changes again, portal writes another outbox row with a higher revision, and the reconciler publishes only the new head.
> **latest-wins discards do not write `audit_log`**: discarding a late old event with `revision < head` is **internal behaviour** of the reconciler's idempotent convergence (not an outward state change), so no per-row audit is written; drift/anomalies are covered by the four-way reconciliation alerts (topology.md §8). ⚠️ pending the decision-maker's confirmation (if a full discard trail is wanted, separate auditing can be added).
> **Crash recovery**: at reconciler startup plus a scheduled job reclaim `state='processing' AND lease_until < now()` back to `pending` (attempts+1), preventing orphaned locks after a worker crash.
> Idempotency guarantee: `UNIQUE(aggregate, aggregate_id, revision)` + the generated file is a **pure function** (same revision, same output) → repeated consumption/retries are safe. A failure keeps the previous version of the file (the atomic replacement only happens after the new file passes validation, topology.md §8).

### 2.6 `fde_networks.state`

```
 onboarding allocates the subnet (writes fde_networks + docker network create)
        │
   ┌────▼─────┐  container up / first reachable (observed by the reconciler)   ┌────────┐
   │ allocated│ ─────────────────────────────────────▶ │ active │
   └────┬─────┘                                       └───┬────┘
        │        offboarding reclaims the subnet (state→released + released_at) │
        └───────────────────────────────────────────────┘
                                        ┌──▼──────┐
                                        │ released│ (released_at required; the block is reusable)
                                        └─────────┘
```

| State | Producer | Consumer |
|---|---|---|
| `allocated` | portal/reconciler: onboarding allocates the subnet (DB row write + `docker network create --subnet`) | reconciler: builds the network + starts the container; IPAM: this subnet is taken (`UNIQUE(subnet)` blocks concurrency) |
| `active` | reconciler: the container is up and the network reachable (the container attaching is observed) | the connectivity matrix / reconciliation: treated as an in-service network |
| `released` (terminal state) | portal/reconciler: offboarding **first revokes the token + releases the network block (same transaction, audit #34 F-B)** → stops the container → deletes the network | IPAM: the block is reusable (free this row up before reuse, see §1.17); reconciliation: there is no longer a corresponding docker network |

### 2.7 `fde_llm_bindings.state`

```
 Create virtual key (portal calls the gateway admin API → write row as active)
        │
   ┌────▼────┐   offboarding / rotate the previous generation   ┌────────┐
   │ active  │ ───────────────────────────▶ │ revoked│
   └─────────┘                              └────────┘
```

| State | Producer | Consumer |
|---|---|---|
| `active` | portal: create the virtual key at onboarding (gateway admin API + one row in this table + Traefik injection-route outbox) | Traefik: `Authorization` injection; gateway: quota / model allowlist / usage |
| `revoked` (terminal state) | portal: offboarding / rotation (revoke the previous generation, `revoked_at` required) | Traefik: delete the corresponding LLM injection route (outbox op=delete); gateway: revoke the key |

### 2.8 Crash recovery flow (run level, Plan B: re-claim under the same run_id)

> ⚠️ Pending confirmation from the decision maker: this document follows principles §3 (containers are cattle, state lives in the centre) and leans toward **Plan B**; Plan A (no automatic resume, a new run + `resume_from_run_id`) is the fallback alternative, see runner-integration §6.5 for the trade-off.

One `run` (`runs.id`) = one logical task, which can span multiple container lifecycles / worker processes; each (re-)start is one **attempt** (`run_queue.attempts`), capped at `max_attempts`.

```
 enqueue(pending) → claim(attempts=1, issue claim_token/lease) → running ──┐
      ▲                                                              │ worker crash / agentd crash / container rebuilt / network partition
      │  attempts < max_attempts(already +1 at claim time, going back to pending does not increment)   ▼
      │◀──────────────────────── re-claim(resume:true, attempts++ at claim time)──┘
      │ attempts >= max_attempts
      └────────────────────────→ run failed(max_attempts_exceeded) (terminal state)
   (A2 exception: when runs.status='cancelling', regardless of attempts, converge directly to finished/aborted, no re-claim)
```

| Step | Owner | Action |
|---|---|---|
| Crash detection | agentd (unexpected worker exit) / portal (3 consecutive heartbeats lost ≈45s ⇒ container judged dead) | worker crash: agentd does U12 release + re-claim; agentd/container crash: portal reaper waits for `lease_until` to expire, then reclaims |
| Reclaim | portal (reaper) | **A2 branch**: `runs.status='cancelling'` → queue `cancelled` + runs `finished` (`termination.reason='aborted'`), does not go back to pending; **A1 branch**: `attempts < max_attempts` → back to `pending` (clear claim_token/owner_container_id/lease/claimed_at, **attempts unchanged**); `attempts >= max_attempts` → `done` + runs `failed(max_attempts_exceeded)` |
| Re-claim | a new agentd (after rebuild) or the original agentd (after partition recovery) | claims via **user_id routing** and only when `runs.status IN ('queued','running')` (not container_id, §1.16); the new claim_token invalidates the old token |
| Double-write protection | portal | any write by the old worker (events / checkpoint / terminal state) → `lease_lost` → the old agentd aborts locally and drops its buffer (§4.5) |
| resume | the new worker | `resume = attempt > 1`; ~~the engine restores from the snapshot table (single row for this run_id) + `transcript_rounds` (this run_id), and the checkpoint revision is read back from U9 and continues at +1~~ ⇒ **since erix-agent 0.33.0 / this site's #640: restore only from `transcript_rounds` (+ `transcript_recovery_rows`)**, there is no snapshot to read |
| Side-effect isolation | platform | **DB state writes are rejected by fencing**; external side effects (shell / network / LLM) cannot be physically terminated by the platform (principle four), they are isolated by the attempt boundary + audit markers (runner-integration §6.5) |
| Terminal-state barrier | agentd | only after all event batches (U3) are confirmed 200 + all store calls complete, commit the U2 terminal state; portal synthesizes the `run_end` event (runner-integration §7.6) |

**The cost of Plan B and the A5 reading (finalized)**: `runs.status` does **not** go `running ↔ failed` repeatedly before the terminal state — attempt-level failures (crash / re-claim) **do not write `runs.status`**, they are recorded only in `run_queue.attempts` (incremented at claim time) and in `audit_log` (`run.claim` / `run.lease_superseded` / `run.released` / `run.attempt_exhausted`); `runs.status` stays `queued`/`running` throughout crash recovery, and **only** exhaustion (`max_attempts_exceeded`) or a non-retryable error (`checkpoint_failed` retries exhausted / `rate_limited`, §2.9) sets the terminal `failed`. After the terminal `failed` there is no automatic resume (if cross-run continuation is needed, that is Plan A's `resume_from_run_id`, not done this iteration). The UI's "Nth attempt" is shown from `run_end.payload.attempt` and `audit_log`, not from `runs.status` jumping back.

### 2.9 `checkpoint_failed` recovery reading (A3 finalized) **[retired reading: since 0.33.0 this error code is no longer produced]**

> ⚠ This entire section is the **legacy-archive reading** (the table was already dropped by `0041`, see §1.11). The reason it is kept: `checkpoint_failed` is still
> in the retryable code domain (old runs carry it in their `runs.error_code` / `termination.errorCode`, and retry decisions need it when reading the old ledger,
> see `runner/lib/termination.js` for the reason). **For a new run the same class of failure is called `persistence_failed`** (what fails is a ledger write,
> the phase may be `transcript` / `run_state`, or, in a legacy archive, `checkpoint_before_tool` / `checkpoint_after_tool`).

| Item | Conclusion |
|---|---|
| Who sets `checkpoint_failed` | **worker**: `runToolLoop` throws fail-closed when the checkpoint write before/after tool execution fails (the adapter has already done 3 retries per runner-integration §9.2, passing the error through once they are exhausted) → agentd reports `failed` as the U2 terminal state with `error={code:'checkpoint_failed', retryable:true}`; portal persists it |
| Retryable? | **retryable at the adapter layer** (3 times, 1s/2s/5s); **no automatic re-claim at the run layer** — it is an engine fail-closed verdict, not a process crash; while the storage failure persists, a re-claim would only replay the same spot in place; therefore it goes straight to the terminal `failed` (a terminal-state source alongside A1's crash exhaustion and A2's cancelling, no conflict) |
| Which checkpoint does recovery take | **the latest persisted one**: the single row of the snapshot table, the `snapshot + revision` returned by U9. The failed save never reached the DB (revision CAS rejects stale writes / a failed write writes nothing), there is no "half a checkpoint"; after the `runs.status='failed'` terminal state, resume is not possible (terminal-state barrier) |
| Relation to revision CAS | a failed write does not change the snapshot table's `revision` (either the update touches 0 rows and is rejected, or the network fails and the write never reaches the DB); U9 reads back the last successful revision; if same-run resume is ever enabled, counting continues from `revision+1`, no conflict |
| Does it need manual intervention | **Yes**: storage recovery + the user resends (`POST /messages` produces a new run). There is no cross-run resume this iteration (Plan A is not implemented); "progress not lost" only means the checkpoint/transcript data is still fully retained in the DB, available for a future resume or manual inspection — it does **not** continue running automatically |

---

### 2.10 `subagent_run_notifications.status` (issue #1303 T10, migration `0073`)

> Background subagent terminal-state outbox (§1.54). Acceptance anchor as everywhere in §2: **every state lists its producer and its consumer**.

| State | Meaning | Producer (who writes it) | Consumer (who reads it) |
|---|---|---|---|
| `pending` | the child's terminal state has not reached the parent yet | the seven child terminal call sites (six in `internal.js`, plus the cascade in `sessions.js`), **in the same transaction** as `UPDATE runs … terminal` (`internal.js#finishRun`, `reapExpiredRuns` ①②, `releaseRun` cancelled / `failed_max_attempts`, `compensateAbandonedChildRun`, the `sessions.js#stopSessionOnce` child cascade) — `ON CONFLICT (child_run_id) DO NOTHING`, so a terminal state walked twice writes one row | `subagent-notify.js#deliverPendingNotifications` (fetches all pending rows of one parent session), and the discard paths below |
| `delivering` | CAS-claimed, the synthetic run is being built | `deliverPendingNotifications` (`UPDATE … SET status='delivering', claimed_at=now() WHERE status='pending' OR claimed_at` stale — 0 rows means someone else won, this round gives up) | the same function writes the follow-up state; a crash in between is reclaimed by the stale-`claimed_at` predicate on the next trigger |
| `delivered` | a synthetic run started (`runs.trigger_kind='synthetic'`) | `deliverPendingNotifications` after `sessions.js#postMessage` returns, writing `delivered_run_id` / `delivered_at` | the read side (which run carried which notification); the browser frame `queue_update.delivered_run_id` |
| `discarded` | **the user said stop** — the notification will never be delivered | `sessions.js#stopSessionOnce` (stopping the parent, incl. the cascade), `sessions.js#archiveSession`, `offboarding.js` (user offboarded) — all in the same transaction as the stop/archive write | nobody re-delivers it; acceptance criterion "zero new runs after the parent was stopped" depends on exactly this state |
| `delivering → pending` (rollback edge) | the run could not start | `deliverPendingNotifications` when `postMessage` answers `409 run_in_progress` (the parent got busy in the window), or any other delivery error | the next trigger retries |
| `pending/delivering → discarded` (404 edge) | the session is gone | `deliverPendingNotifications` when `postMessage` answers `404` — pin it, do not retry every terminal state forever | — |

---

## 3. The boundaries of the three data sets and how "never mixing them" is implemented

The three-layer split in spec §9.2 (**①≠②≠③; for the consequences of mixing them directly, see the spec original text**):

| Layer | Table | Content | Who writes | Who reads | Collapsible |
|---|---|---|---|---|---|
| ① human-facing conversation | `messages` | user input + the assistant's final reply (including synthetic messages marked with `synthetic`) | **portal**: user messages (at POST time); the assistant reply = reported by the worker at its terminal state and persisted by portal (D1') | **the UI's only conversation source** | no |
| ② canonical messages | `transcript_rounds` | model context + the resume source (including judge injections, wrapup, nudge); `record` = the full truth of the RoundRecord, the other columns are derived | **only portal's internal endpoint** (the `appendRound` mapping, runner-integration §9.1); the runner is an HTTP adapter caller and does not connect to the DB directly | **only `runToolLoop`** (resume / fold, via `GET .../transcript`) | yes (fold only affects the view) |
| ③ streaming event log | `run_events` | event envelopes carrying seq (all types in portal.md §5.3) | **only portal** (agentd reports events in batches, portal assigns seq and persists, runner-integration §7) | front-end SSE / disconnect replay | no |

"Never mixing them" is not a disciplinary slogan; it is implemented in four layers:

1. **Physically separate tables**: each of the three layers has its own table, and at the schema level there are no shared columns that could pollute one another; the only bridge is the `run_id` / `session_id` foreign keys (association ≠ mixing).
2. **Single write path**: each table has exactly one code-side writer (see the "Who writes" column above). UI rendering reads **only `messages`**; engine resume reads **only `transcript_rounds`**; SSE reads **only `run_events`**. In code review, any cross-layer read or write (e.g. the UI rendering transcript directly) is a bug.
3. **Explicit marking of synthetic messages**: what judge injects into the transcript are user-role synthetic messages (spec §9.2); any synthetic content that must enter the human-readable layer must carry `synthetic = true` when written into `messages` (DB-level `NOT NULL DEFAULT false` + an explicit set at the application layer), and the UI marks it prominently — no borrowing the channel, nothing implicit.
4. **DB roles (A6 already landed)**: **portal is Postgres's only business writer**. Two roles have landed: `station_platform` (DDL/migration only, table owner in schema.sql) + `station_portal` (runtime DML only, minimal GRANT: only `SELECT/INSERT/UPDATE/DELETE` on business tables and `USAGE/SELECT` on sequences, no DDL granted; read-only on `schema_migrations`). The roles are **created idempotently** at the top of `docs/data/schema.sql` (self-contained, runnable standalone against an empty database); `docs/data/bootstrap.sql` is additional production initialization (schema-level grants + environment-specific settings such as passwords/ownership, repeatable); object-level DML GRANTs live in schema.sql §10 (granted by `station_platform`). **The runner does not connect to the DB, so no `station_runner` role is needed** (the container side simply has no DB credentials to hand out). At the DB layer, "never mixing them" is guaranteed twice over: "the internal endpoint's write path is unique (layer 2) + runtime roles are DML only".

> seq unification: `messages.seq` and `run_events.seq` share the `chat_sessions.last_seq` allocator (incremented in the same transaction); the three layers' own orderings are mutually independent, yet they provide a consistent monotonic order for the UI presentation (the interleaved timeline of messages and events).

---

## 4. Archival and bloat strategy

**Bloat source ranking (live query on the dev real DB `station`, 2026-11-13, corrected by issue #502; the ⚠ column is a historical reading from **before migration `0033`)**:
`run_events` **472 MB** ≫ `transcript_rounds` **12 MB** > the snapshot table 4.6 MB > all remaining tables.
(⚠ In that ranking the "snapshot table" tier is a **historical item**: it was dropped by migration `0041`, issue #640; see the frozen baseline for its original name.)
(⚠ The 4.6 MB figure at the tail of that line is a reading from **before migration `0034`**; after `0034` + `VACUUM FULL` it is
17 rows / 565,248 B; see the "current scale after the migrations" entry below and .)
This table originally read "`transcript_rounds.messages` (a single run can reach MB scale) > `run_events.payload`" — **the ranking was reversed**:
`transcript_rounds` measures 12 MB / 2,231 rows in reality (the "single run at MB scale" tier never came close), while `run_events` piles up through the stream tier's
**row count** to 472 MB / 884,163 rows. The bloat mechanism is not "rows are large" but "rows are many and every one of them has to go through a transaction + index update" — a direction that writing
"a single run can reach MB scale" never anticipated. The fix is the stream-tier entry in §1.12 (fragments are not persisted to the DB).

> **Current scale after the migrations (measured 2026-11-14: after `0033` + `VACUUM (FULL, ANALYZE)`)**: `run_events` **7,008 rows / 5,578,752 B (5.3 MB) /
> 802 B per row**, the whole DB **48,389,143 B (46.1 MB)** ⇒ in the ranking above, `run_events` has fallen from "472 MB" to a remainder of the whole DB,
> and the current leader is `transcript_rounds` (that ranking only held before the migrations).
> ⚠ Another bloat source left untouched: the snapshot table (85 rows / 4.6 MB) was not touched by this ticket — **but it stopped holding as of migration `0034` (PR #509)**;
> the time boundary (measured on the real DB `station`):
> **before `0034`: 87 rows / 4,644,864 B** (the split recorded in the ledger: heap 81,920 / index 32,768 / TOAST 4,227,072,
> that set does not add up verbatim — it leaves out TOAST's own indexes and the FSM/VM blocks),
> **after `0034` + `VACUUM (FULL, ANALYZE)`: 17 rows / 565,248 B** (heap 8,192 + index 32,768 + the TOAST body itself 507,904;
> the TOAST block inside `pg_total_relation_size` comes to 524,288 B once TOAST's own indexes are counted, and only the sum of the three equals 565,248)
> — reclaiming 4,079,616 B = −87.8%, −3.88 MB (−8.4%) for the whole DB.
> The "85 rows / 4.6 MB" line above and that ranking in this section are both **readings from an older point in time** (one live query taken before `0033`, or even before `0034`),
> kept so the ranking at the time the evidence was taken survives; it is not the current price. For how the current price is measured (row count / `pg_total_relation_size` / heap·idx·TOAST split apart).
> Also: `0034` only clears rows; **the disk space is only reclaimed by a manual `VACUUM (FULL, ANALYZE) <snapshot table>` on the deployment side** (the table has since been dropped by `0041`, so this ops action is history from here on) (for the same reason as the `0033` ops note below).

| Table | Policy | Reason / basis |
|---|---|---|
| `run_events` | **kept hot, currently never deleted** (for the **durable tier already persisted to the DB**). ~~export to JSONL cold storage on expiry, then DELETE~~ → **off the table for now (P1/P2 not implemented**, decision-maker 2026-09, issue #3 comment**)**: events are kept hot indefinitely; the future option (keep N days, export to JSONL cold storage, then `DELETE`) is left for analysis, see the ops notes below. **The two exceptions from #502**: ① stream-tier fragments **are no longer produced** as of migration `0033` (the pre-existing backlog was cleared in batches by that same migration); ② each run's unfinished draft text occupies only **three keys already inside the `run_end` payload** (`partial_text` / `partial_round`, plus the truncation flag `partial_truncated` added by #513,
>    form M ⇒ no new rows, no new indexes). The only consumption of events is real-time push and reconnect replay. The contract semantics of a bounded replay window (after expiry SSE returns `410 replay_unavailable` and the front end falls back to a full fetch, portal.md §5.2-4) **stay defined but cannot trigger, because events are not deleted right now** — the two accounts are aligned (note in portal.md §5.2) |
| `transcript_rounds` | **never deleted** (resume source + audit); bloat is absorbed by jsonb's automatic TOAST compression. ~~once a session is archived it can be exported wholesale to cold storage~~ → **off the table for now (P1/P2 not implemented**, decision-maker 2026-09, issue #3 comment**)**; active sessions are never archived | spec §9.2 "fold only affects the view, the archive stays complete"; resume can only happen on an active session |
| ~~snapshot table~~ | **table dropped** (migration `0041`, issue #640) — no longer an archival target | formerly: a single overwrite-written row per transcript key, no accumulation; since 0.33.0 the engine no longer reads or writes it, recovery is carried by `transcript_rounds` + `transcript_recovery_rows` |
| `messages` | retained permanently | the human-readable layer, small rows (content + digest), it carries the FDE expectation "close it today, open it tomorrow and the session is still there" (principle three) |
| `usage_ledger` / `audit_log` | retained permanently, append-only | bookkeeping and audit semantics (spec §14 dashboards / reconciliation); small volume (a few rows per run / one row per request) |
| `port_allocations` (released) | the reaper periodically hard-deletes records whose `released_at` has expired (spec §8.2). ⚠️ **Since migration `0081` this delete has a precondition**: `application_port_claims.port_allocation_id` (plus the two composite FKs of §1.59) references these rows, so a released row that is still referenced by a claim **cannot be hard-deleted** (`23505`) — the reaper must first dispose of the claims pointing at it (revoke / re-point, or keep the claim row as audit history). Note the reaper hard delete is **still not implemented in code**, and application-shelf §10.1's end-state reading is "historical rows are kept for audit" anyway, so the direction is aligned | historical ownership information is already carried by `audit_log` (`port.allocate` / `port.release` actions); the claim rows are the *forward* record that must be ordered before any delete |
| `tool_outputs` | retained with the run's lifetime (owned via `run_id`); `body` bloat is absorbed by TOAST compression | storing over-threshold payloads separately exists precisely to move big payloads out of `run_events`; row count = the number of tool calls past the threshold (topology.md §9) |

**Ops notes**:

- Cold-storage export = "recoverable but not online"; it belongs to **the future option (not implemented now**, decision-maker 2026-09, issue #3 comment**)**: if enabled, the export target can be `/docker/fde-station/db/archive/` (the env §6 directory convention). Only if an online-queryable long-term archive is needed (after P3) should partitioned tables (RANGE partitioning by `day`/`created_at`) or a separate archive DB be assessed; **v1 DDL does not go for partitioning** (premature complexity).
- If `run_events` cold-storage deletion is ever enabled, `DELETE` becomes dense and autovacuum needs attention; bloat monitoring queries the DB directly (principle three: state lives in the centre).
- After `0033` has cleared the pre-existing backlog, **the space does not return to the disk by itself** (a plain `VACUUM` only reclaims pages, it does not shrink the file): off-peak, a manual run of
  `VACUUM (FULL, ANALYZE) run_events;` is required (`FULL` holds `ACCESS EXCLUSIVE`, seconds to tens of seconds at this site's scale).
  This step was deliberately **not** put into a migration file — the migration runner executes each file inside a single transaction, and `VACUUM` cannot be executed inside a transaction block
  (a test case in `portal/test/delta-not-persisted-db.test.js` pins this fact).
- Per-row byte ceiling (after cleanup): `run_events` < 4 KB per row (including the amortisation of 5 indexes); ~~snapshot table < 512 KB per row~~ (**that table was dropped along with #640**; the size gate now asserts only `run_events`, and two more checks were added — "the sample must be exactly the number of rows seeded" plus a **total-byte lower bound** — so it cannot degrade into an empty sample)
  (**time boundary**: before `0034`, dev measured 85 rows / 4,644,864 B ≈ 53 KB/row; after `0034` + `VACUUM (FULL, ANALYZE)`
  **17 rows / 565,248 B ≈ 33 KB/row**; live query on the real DB, 2026-11-14).
  Both ceilings are asserted by real-DB test cases (the "size gate" case in `portal/test/delta-not-persisted-db.test.js`), not a verbal promise in the docs;
  ⚠ what it asserts is the **average** of `pg_total_relation_size / count(*)`, not the largest single row — a live query shows the largest single row's
  `length(snapshot::text)` = **429,617 B** (one row's body alone eats **82 %** of that 512 KB ceiling) ⇒ under the average-based account there is plenty of room,
  under the per-row account only ~18 % of headroom is left; if snapshots grow another notch, this criterion must first be changed to measure per row.
- Rough scale estimate: 20 runs/day per FDE × 100 events/run × 2 KB ≈ 4 MB/day/FDE → at single-digit-FDE scale, even with **no deletion** and long-term hot retention the growth stays flat (GB on a yearly scale), no pressure on the 275 G of available disk (env §8.1); the online accumulation of transcripts is the main growth item and must be brought onto the dashboard.

---

## 5. `usage_ledger` accounting rules ⚠️ pending decision-maker confirmation (Q1/Q4)

**Background**: Q1 (whether the company already has a unified LLM gateway) and Q4 (virtual-key granularity) are undecided (spec §0). The current lean per principles §4: Q1 → (b) if there is none, stand up a LiteLLM, portal only does the tenant binding, **does not write its own proxy**; Q4 → (a) **one virtual key per FDE + requests tagged with the customer project**, not one key per project (key-count bloat).

**Accounting rules (how they land under the current lean)**:

| Item | Rule |
|---|---|
| minimum granularity | **one row per run** (`source='erix'`): the worker aggregates the engine's return values when the run ends and reports them with the terminal-state payload over the internal API (portal.md §9.6 U2 / §9.9), **portal writes** `input_tokens / output_tokens`; `user_id / project_id` are derived via `run → session → project` and then **written as redundant columns** (so aggregation needs no join) |
| `day` | UTC calendar day, computed at write time, a redundant aggregation dimension (per-day dashboards / limits) |
| dual-source reconciliation | spec §11.4 "both the gateway's usage and erix's onUsage numbers must be recorded": the gateway side is pulled periodically, aggregated by `key_alias + day`, and written as `source='gateway'` rows (`run_id` is NULL — with one key per FDE the gateway only knows the key, not the run); **the difference = judge/fold extra calls + lost events**, feeding the reconciliation dashboard |
| cost attribution | by `project_id` (≈ the customer project, spec §11.3 "business accounting basis: the gateway does not know the FDE→customer-project mapping, portal fills it in") |
| `cost` | the P1 gateway / price table is undecided → **nullable** (same rule as portal.md §4.1 `run.cost`); in P3, once gateway pricing is wired up, portal computes and backfills it |

⚠️ pending decision-maker confirmation: if Q4 finally picks (b) (one key per customer project), the attribution precision of `gateway` rows rises to project level (`project_id` can be mapped directly from key_alias), the table structure **needs no change** (the `key_alias / project_id` columns are already in place), only how the aggregate unique index is used changes.

---

## 6. ⚠️ Summary of items pending decision-maker confirmation (every such marker appearing in this document and in schema.sql)

| # | Item | Current lean (principles §4) | Impact |
|---|---|---|---|
| 1 | Q1/Q4: `usage_ledger` granularity and the `cost` rule | Q1→(b) self-host LiteLLM, do not write a proxy; Q4→(a) one key per FDE + project tag | §5; `runs.cost` / `usage_ledger.cost` nullable in P1 |
| 2 | Q5 port tiering: project level only to start | lean to start with (b) | the `port_allocations.scope/run_id` fields are kept up front (§1.9) |
| 3 | `run_queue` table: the pull model is the end state, push is only a deferred P2 optimisation (⚠️ pending decision-maker confirmation, not the default contract) | the old spec §10.3 wording "a single machine may push first" is no longer the default | §1.16 (the table lands first, push mode not enabled) |
| 4 | `port_allocations` `allocated → active` trigger condition | ✅ decided: the first forward-auth pass-through (idempotent upgrade, a rebuild does not fall back, spec §8.6) | §2.2 |
| 5 | DB role separation keeping the three tables "unmixed" (enforced via GRANT) | ✅ landed: `station_platform` (DDL) / `station_portal` (DML) are in schema.sql §0 (idempotent creation) + schema.sql §10 (minimal DML GRANT); `bootstrap.sql` serves as additional initialisation (A6) | §3-4 |
| ~~6~~ ✅ decided (D2'): pure DB with no file copy, that proposal is void (spec §9.3 has been rewritten) | the spec has been rewritten | §1.11 (cost explanation) |
| 7 | the `tool_outputs` threshold (bytes) | undecided (suggest e.g. 4KB/8KB) | §1.19; it decides the boundary of "put a digest in the event, keep the full text in the table" |
| 8 | the `route_outbox` aggregate-type enum (`port_allocation`/`llm_binding`/…) | the full list is fixed at implementation time | §1.18; the reconciler debounce/SLO is settled (topology.md §8), the enum still needs filling in |
| 9 | the exact way to "free the row" before reusing `fde_networks` | `DELETE` the released rows vs keep them and change `subnet`; history is carried by `audit_log` | §1.17 (because `UNIQUE(subnet)` is globally unique) |
| 10 | crash-recovery plan: **plan A (new run + `resume_from_run_id`, no automatic resume)** vs **plan B (re-claim under the same run_id, the lean)** | lean B (principles §3 + the existing claim/lease/resume mechanism; checkpoint/transcript being one row per run is naturally the same run_id) | §2.8; affects the checkpoint query contract, audit/UI (runner-integration §6.5) |
| 11 | whether `client_event_id` includes an attempt prefix (`run_id:attempt:count`) | it does (after a re-claim the counter resets to zero, so no collision) | §1.12; portal.md §9.4 kept in sync |
| 12 | the sole producer of the `run_end` event: worker via U3 vs portal synthesising it from U2 | portal synthesises it from U2 (single transaction, no event/terminal-state ordering gap) | §1.12/§2.1; portal.md §5.3 kept in sync |
| 13 | checkpoint monotonicity: `revision` CAS (stale snapshots rejected) | ~~adopted (the snapshot table's `revision` had landed in the DDL)~~ ⇒ **withdrawn**: the table was DROPped by `0041` along with #640, monotonicity is now carried by `transcript_rounds.append_seq` (0016) | §1.11 (history); portal.md §9.8 (marked retired) |
| 14 | heartbeat U4 carries `claim_token` per run + a partial-failure response | adopted | §1.16; portal.md §9.5 kept in sync |
| 15 | the spool contract (path / quota / full / deletion) | see runner-integration §7.5 (parameters ⚠️) | not persisted to the DB (not truth); §1.12 |
| 16 | the `max_attempts` default and the terminal state when exhausted | default 3; exhausted → `failed(max_attempts_exceeded)` | §1.16/§2.8 (already in the DDL) |
| 17 | materializer outbox: reuse `route_outbox` vs a new table | ✅ new `materialize_outbox` + `materialize_revisions` (A7, to avoid contending with the routing reconciler) | §1.22; user-space.md §7.1 |
| 18 | whether `checkpoint_failed` triggers an automatic re-claim | no automatic re-claim (terminal state, manual re-dispatch; A3 decided) | §2.9; portal.md §6.2 needs a matching wording |
| 19 | ⚠️ `system_metrics` / `system_metrics_disks` use `sampled_at` (`timestamptz`) as the primary key, **deviating from §3.4 "primary keys are uniformly `VARCHAR(32)`"** (issue #650, migration 0044) | the deviation is kept (the natural key = the sampling instant, idempotent by nature; `newId()` would just be 32 bytes of dead weight per row; full reasoning in §1.34); going back to the convention would be one additive migration | §1.34–§1.35; the header comment of `deploy/migrations/0044-system-metrics.sql` is annotated in sync |
