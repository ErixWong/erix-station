# deploy/migrations/ — incremental DB migration directory

> **Language:** English · [简体中文](README.zh.md)

> Basis: `docs/design/deploy-contract.md` §3. This directory has had real incremental migrations since **0001**
> (`0001-idempotency-keys.sql`, portal.md §1.4 idempotency ledger); the naming/ordering/idempotency rules are for the migration runner
> (`portal/src/migrate.js` reads it) and for later rounds to use.
>
> **baseline is frozen**: `docs/data/schema.sql` (`version='0000_baseline'`) must not be changed again since P1 — 
> changing it makes the real `sha256` recorded by `00-init.sh`/runner mismatch, and the runner refuses to start outright (§3.2 guards against rewriting history).
> **not even comments may be changed** (2026-11-30 measured: a comment-only change `41dff016` made all existing databases refuse to start against a new build, issue #977);
> the gate = the test case in `portal/test/migrations.test.js` that pins the sha256.
> new DDL is always written as a new-numbered migration file (this directory), and is **not** written back to the baseline; see the recovery path for a mismatch below.
>
> **applied migration files are likewise immutable (2026-10-08 measured and confirmed)**: the runner records a `sha256` for **every** applied migration
> (`schema_migrations.checksum`); a mismatch means refusing to start — **not even comments may be changed**. So the correct way to do "add a sentence / fix a typo" is
> to write it into this document or a new migration, and **never edit historical migration files retroactively**; troubleshooting clues are written here too (see "troubleshooting" at the end).

### What to do when the baseline checksum mismatches (the recovery path, issue #977)

Symptoms (`docker logs` / exits immediately on startup):

```
[migrate] failed: baseline checksum mismatch (stored=sha256:…, expected=sha256:…); refusing to start
```

Meaning: **the `schema.sql` in the image is not the same bytes as the one recorded in the database**. Either the frozen artifact was changed by someone (the vast majority),
or the image version is newer/older than the database. The two cases are handled differently:

1. **First determine which side changed**: take the two hashes in the error and compare
   `git log --oneline -- docs/data/schema.sql` (which commit the one in the database corresponds to) with the image's build commit.
2. **If the frozen artifact was changed ⇒ restore that commit** (preferred). The frozen artifact is the historical record for existing databases; changing it is equivalent to causing downtime for all deployments.
   There is a gate in `portal/test/migrations.test.js` that pins its sha256; a change turns red on the spot.
3. **You really do need to re-baseline** (e.g. the frozen artifact was changed before checksums were introduced, and what the database records is the old value) ⇒ let the runner
   **recompute it yourself**, do not hand-copy the hash: change that row to the sentinel value, and next time it starts the runner writes the current image's real hash

   ```sql
   UPDATE schema_migrations
      SET checksum = 'sha256:<computed-by-migration-runner>'
    WHERE version = '0000_baseline';
   ```

   The sentinel constant is at `portal/src/migrate.js:22` (`BASELINE_SENTINEL`), and the backfill logic is at `migrate.js:302-317`.
   **Precondition**: the person who runs this SQL must use the **same** `schema.sql` as the image that starts afterward, otherwise the backfill is still wrong.
4. After a successful backfill, startup prints `[migrate] baseline checksum recorded (sha256:…)`; compare this hash line with
   the constant in that gate in `npm test` once; the two sides must match.

> Why can't we "let the runner rewrite automatically on a mismatch": that way no one could discover that the frozen artifact had been changed — 
> The whole point of the checksum is to **stop**. The sentinel path is a deliberately left-in manual opening, not automatic healing.

## Directory responsibilities

- This directory stores **incremental DDL migrations** (schema evolution after `baseline = docs/data/schema.sql`).
- The baseline (`schema.sql`) and `bootstrap.sql` are **not stored here**: the former is a self-contained baseline, the latter is
  superuser additional initialization (role attributes / grants / ownership correction), both handled by the deployment-side superuser bootstrap.
- The migration runner applies all `*.sql` files in this directory in ascending filename order, and with `version = the filename minus .sql` records into the
  `schema_migrations` ledger.

## Naming and ordering

- Filename: `NNNN-<slug>.sql`, `NNNN` is a four-digit incrementing sequence number (`0001`, `0002`, …), `<slug>` is
  a short lowercase kebab-case description.
- Order = ascending filename order (`sort`). **applied migration files must not be modified again** (see "per-file conventions" below).

## Per-file conventions

- Each migration file runs **inside a single Postgres transaction** (the runner does `BEGIN` → execute → `INSERT INTO
  schema_migrations` → `COMMIT`); on failure it rolls back as a whole and writes no ledger row.
- Data migrations (lossy / large-table rewrite) must explicitly `SET lock_timeout` / `SET statement_timeout`
  and stay idempotent (`IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`, etc.), see deploy-contract §3.2.
- **applied migrations must not be modified again**: the runner records each migration file's `sha256`; a change means a mismatch and refusal to start.
  Migrations not yet released (not yet in any deployed database) may be iterated on within the same PR, but after release only new numbers may be appended.
- Tables/sequences newly created inside a migration automatically get `station_portal`'s minimal DML grants — the baseline already sets
  `ALTER DEFAULT PRIVILEGES FOR ROLE station_platform` (schema.sql §10), so there is no need to repeat `GRANT` in migrations.

## The image and execution

- The portal image (`portal/Dockerfile`) does `COPY deploy/migrations/`; the path inside the container is `/app/deploy/migrations`
  (= `migrate.js`'s `defaultMigrationsDir()`).
- The executing side: `node portal/src/cli.js migrate` (or `MIGRATE_ON_START=1`, where portal applies them **before listening on the port**),
  identity `station_platform` (`MIGRATE_DATABASE_URL`, DDL), see deploy-contract §3.1.
- Current state (**the paragraph below only goes up to 0026, it is a reading from 2026-11-06**; for 0027–0034 see the "incremental migration inventory" section below): the incremental migrations already include
  `0001-idempotency-keys.sql` (the idempotency ledger for write operations) through
  `0026-login-email-codes.sql` (**#449 the second login factor "email verification code"**: `login_email_codes` one row per code +
  `mail_settings` the single-row email-channel configuration — SMTP parameters are stored in the DB and the passphrase is plaintext, in the same terms as `git_hosts.admin_key`;
  the `docs/data/schema.sql` frozen baseline is unchanged by a single byte, static assertions see `portal/test/migrations.test.js`) through
  `0021-user-must-change-password.sql` (**#255 force a password change on first login**: adds to `users`
  **`must_change_password boolean NOT NULL DEFAULT false`**  — a single `ADD COLUMN IF NOT EXISTS` (replayable as a whole,
  the second pass is a zero-DDL no-op; PG 11+ does not rewrite the table for a constant DEFAULT), followed by two **read-only** DO blocks: one that, when the column is missing / not
  NOT NULL / the default is not false, `RAISE`s on the spot (the default is a contract: `cli.js bootstrap-admin` and existing rows both rely on it staying
  `false`; if it drifts, the dev/CI bootstrap account is locked into the change-password screen), the other prints "total N rows / of which true M rows" as replay evidence.
  **existing rows are not backfilled** (`DEFAULT false`): this ticket only treats "people whose password gets set on their behalf from now on"; setting true once would have every deployed environment
  lock everyone the moment it upgrades (the front-end UI is not in this ticket, and once locked there is no way out). Static assertions see `portal/test/migrations.test.js`.
  The one before it, `0020-preview-grant-revoke-repair.sql` (**#252: clear the preview-credential residue still `active` on released allocations** — 
  a pure data repair, **zero DDL** (the baseline's frozen artifact is untouched by a single byte); the predicate is same-source as the code, **revokes only `state='active'`**,
  `used` rows are **kept as-is** in #252's terms (stuffing used into `revoked` would hit the two-way CHECK `(state='used') = (used_at IS NOT NULL)`
  i.e. the `preview_grants_check3` on the real machine; clearing `used_at` in passing would tamper with history); replayable as a whole (a leading NOTICE prints the number of rows to fix,
  the second pass must be 0, and a trailing DO guard catches "the predicate was narrowed"); for real-database replay evidence see `DELIVERY.md`).
  The one before it, `0019-preview-port-pool.sql` (**#246 delivery ①: the global preview-port number pool `22000–29999` with block allocation** — the four statements'
  **order must not be swapped**: ⓪ by name `DROP CONSTRAINT IF EXISTS port_allocations_port_check` → ① reorder the existing **live rows**
  into the number pool (ordered by `fde_name`, one aligned block of 10 per person; the port segment of `hostname`/`url` is rewritten in the **same transaction**, the base domain is derived from the old
  hostname, **no hardcoded umbrella domain**; live rows that overflow and do not fit are set to `released`; `released` rows are never touched⇒ historical numbers are kept)
  → ①′ a guard DO block (live rows outside the pool / hostname out of sync with the port ⇒ a RAISE carrying the table name and the exception, replacing the bare 23514)
  → ② the `port` CHECK is replaced by one that **branches on state** (live rows `BETWEEN 22000 AND 29999`; `released` rows `BETWEEN 4000 AND 29999`
  keeping historical numbers), created as **VALID** (the correct premise is exactly that all live rows are inside the pool, so it really validates the existing rows) → ③ create a new global partial unique index
  **`port_allocations_live_global_port_key UNIQUE (port) WHERE state <> 'released'`** (non-overlap across FDEs is guaranteed by the DB
  guarantee; `released` does not occupy a slot ⇒ numbers can be reused; a plain `CREATE UNIQUE INDEX`, **`CONCURRENTLY` is not available inside an explicit transaction**).
  the old CHECK's 4000–4999 and the new pool are **disjoint** ⇒ unless it is dropped first, ①'s own UPDATE hits 23514 on the spot (this is why an extra step ⓪ must come first).
  ⚠ PG's `lpad(text,n)` **truncates** strings longer than n (measured: `lpad('22010',4,'0')='2201'`) ⇒ the port segment must not be rewritten with lpad.
  the `docs/data/schema.sql` frozen baseline is **unchanged by a single byte** (§8.7/§8.8); static assertions see `portal/test/migrations.test.js`.
  The one before it, `0018-port-allocations-scope-fde.sql` (#240 account-opening pre-allocation of 10 FDE-level preview domains: for `port_allocations.scope`
  the CHECK is loosened from `('project','run')` to `('project','run','fde')`, replayable by DROP→ADD by name; **only this one
  CHECK is changed** — `CHECK ((scope='run') = (run_id IS NOT NULL))` is kept as-is (rows with `scope='fde'` always have `run_id` NULL),
  and **no new index is created** (idempotency relies on the partial unique index the baseline already has, `port_allocations_live_port_key (fde_id, port)
  WHERE state <> 'released'`, and the write side's `ON CONFLICT` must carry that predicate in order to infer the conflict target; after #246 it **coexists** with the new global index); the one before that,
  `0017-port-allocations-hostname-check.sql` is the DB backstop CHECK for #202 preview-domain hostnames (a whole-domain regex
  with each label ≤63 plus a total length ≤253, NOT VALID; the convergence action for existing rows is in the migration's header comment); the one before that, `0016-transcript-append-seq.sql`
  is for keeping order within the same transcript round: adds `append_seq` + a deterministic backfill of existing rows ordered by `created_at, id` + a partial index).
  **P1 compose sets
  `MIGRATE_ON_START: "1"` explicitly** — on the single-instance platform, bringing the stack up backfills the increments automatically, so there is no need for a manual re-run (deploy-contract §3.1);
  a multi-instance deployment must set it to `0` and run the migrations externally.

> Migration identity = `station_platform` (DDL, the table owner); runtime identity = `station_portal` (minimal DML).
> See `docs/design/deploy-contract.md` §2.4/§3 and `docs/env.md` §10. **Why this is a hard constraint rather than a suggestion: see the next section.**

## Incremental migration inventory (0027–0035)

> The sentence "already includes `0001` through `0026`" in the "current state" paragraph above stops at 2026-11-06; **this section is what the inventory follows** (re-checkable live with `ls deploy/migrations/*.sql`).
> One-sentence purpose + linked issue; the details are in each file's header comment (that is where the evidence lives); the origin of the older entries (0001–0026) is in the "the image and execution" section.

| File | One-sentence purpose | Linked issue |
|---|---|---|
| `0027-tls-certificates.sql` | the **audit/history** table `tls_certificates` for the admin console's certificate lifecycle (one row per install/roll-back; **the files on disk are the source of truth**, this table only answers "who installed what when") | #456 |
| `0028-user-mail-otp.sql` | `users.mail_otp_enabled`: a per-user "email verification code" switch (default `false` ⇒ turning on the global email channel no longer automatically requires it of everyone) | #449 |
| `0029-user-file-upload.sql` | `users.file_upload_enabled`: a per-user "file upload" switch (default `false`, opened explicitly by an administrator) | #472 |
| `0030-user-totp-login-enabled.sql` | `users.totp_login_enabled`: splits "has bound TOTP" and "login may use TOTP" into two bits (default `true` ⇒ zero change in existing behaviour) | ticket feat-261110-02 |
| `0031-user-last-activity-at.sql` | `users.last_activity_at`: the moment this user last **spoke in person** (pressed send); nullable, no default, no index | #497 |
| `0032-drop-retired-tables.sql` | drops three retired/backup tables (`llm_models_retired`, `llm_providers_retired`, `transcript_rounds_shape4_bak_20261027`); **before dropping, each deployment runs the access-ledger criterion itself once** | #503 |
| `0033-delta-events-not-persisted.sql` | clears the historical rows of `assistant_delta` / `reasoning_delta` / `tool_call_delta` (**shape M: pure cleanup, zero DDL**, batched with `FOR UPDATE SKIP LOCKED`) | #502 |
| `0034-prune-stale-run-checkpoints.sql` | clears the two kinds of snapshots in the snapshot table (the whole table has since been dropped by `0041`) that are **never read again**: (a) run-scoped ones whose run is already terminal, (b) session-scoped ones whose session is archived or has seen no activity for 14 days; **pure cleanup, zero DDL**, batched by `ctid` + `FOR UPDATE SKIP LOCKED`, keeping only one row per key for active sessions | the leftover ledger of #502 (ticket 261114-03, PR #509) |
| `0041-retire-run-checkpoints.sql` | **drops the table**: `SET LOCAL lock_timeout = '5s';` + one `DROP TABLE IF EXISTS <snapshot table>;` (the verbatim shape is in the file and in `portal/test/migrations.test.js`) (erix-agent 0.33.0 turned the whole run snapshot vertical slice into dead code; before dropping, the real check found 17 rows / 565,248 B, `max(updated_at)` = 2026-11-11, the FK is on the child side, zero view/trigger dependencies). **No `CASCADE`, no `VACUUM`, no hand-written `BEGIN/COMMIT`** (the shape is pinned by `portal/test/migrations.test.js`, and the real drop is verified on a fresh database by `portal/test/migrate-fresh-db.test.js`) | #640 |
| `0036-upload-settings.sql` | creates the `upload_settings` single-row table (`max_file_bytes bigint`) — moves the single-file upload limit from "startup env + rebuild the container" into the admin console, **read fresh on each upload** ⇒ a change takes effect immediately. `FILE_UPLOAD_MAX_BYTES` is downgraded to a fallback value. **The product range 1 MiB–1 GiB is deliberately not written into a DB CHECK** (the reason is in the file's header comment: with a CHECK written, the criterion "invalid DB value ⇒ fall back to env" can no longer be reached on a real machine)| #485 slice A (ticket fix-261116-04) |
| `0046-runtime-settings.sql` | creates the `runtime_settings` key-value table (`key text PK` + `value jsonb` + `updated_at` + `updated_by`) — **the base of #677 P1**: moves "configuration has only one source of truth, env" to "DB > env > default"; P1 **does not migrate a single real knob** (`RUNTIME_SETTING_REGISTRY` is an empty object; migrating them batch by batch is P3). Why key-value rather than a single-row multi-column table like 0026/0036: in P3 each added knob takes only one `INSERT` instead of one DDL. The key shape is written as a DB CHECK, the value range is **deliberately not written** (same layering as 0036: once a CHECK is written, the criterion "invalid DB value ⇒ the read side falls back to env" can no longer be reached on a real machine). Read/write side `portal/src/runtime-settings.js` (six hard criteria follow `upload-settings.js`), wiring in `serve()` of `cli.js` (after `migrate()`, before `createServer`, and all `start*Loop` share one config); criteria `portal/test/runtime-settings.test.js` RS-1..RS-11 | #677 P1 (ticket feat-261119-01) |
| `0048-users-locale.sql` | `users.locale VARCHAR(8)` (**nullable**): an account-level language preference — the preference used to live only in the browser (#804), switching devices or clearing site data forced re-choosing it, and this column is **the cross-device source of truth** (on next login the login response carries it back and the front-end feeds it into the cookie). `NULL` = "not set" = **follow the browser** (no `'auto'` sentinel is introduced, otherwise "explicitly chose Chinese" and "not set" could not be told apart); only `zh-CN`/`en` are accepted. **The value range is deliberately not written as a DB CHECK** (same layering as 0036/0046: once written into a CHECK, the criterion "invalid DB value ⇒ fall back to the browser" can no longer be reached on a real machine), normalization is left to the write-side whitelist (`db.js#normalizeUserLocale`: `en-US`/`en-GB`→`en`, `zh`/`zh-Hans`/`zh_CN`→`zh-CN`, empty string→`null`). Read/write side `PATCH /api/me/locale` + admin console `PATCH /api/admin/users/:id`; the server **does not query the database to decide the language** (the cookie already carries the account's value; querying the database would only add one round trip before login, when it is of no use); criteria `portal/test/user-locale.test.js` | #828 P1 (ticket feat-261126-09) |
| `0060-users-internet-access.sql` | `users.internet_access_enabled boolean NOT NULL DEFAULT true`: a per-user "internet access" switch — `true` = the user may reach the external network (= today's behaviour), `false` = intranet only (enforced by the host firewall on this user's FDE subnet — the portal reconciler renders `rules.v4` and `deploy/firewall/` applies it, provided the host has installed that unit; this migration only stores the bit). Default **true** ⇒ zero behaviour change and **zero backfill** (existing rows get `true` from the DEFAULT, no `UPDATE` in this file). Only `PATCH /api/admin/users/:id` may change it; `createUser` does not accept the input (new accounts take the DEFAULT), and the re-activation branch of `createUser` sets it back to `true` explicitly (permissions do not carry over across terms). `docs/data/schema.sql` is the frozen baseline and is **not** rewritten | #1163 |
| `0071-git-light-snapshots.sql` | creates `git_light_snapshots` — the **volatile-state** store behind the "end-of-day light" (decision D9 → plan B: after #1272 removed the host-side `git status` that ran as uid 0, the scanning moved into the container and this table holds what it reports). One row = the **current facts** of one (FDE, directory): `fde_id uuid … REFERENCES users (id) ON DELETE CASCADE` (`fde_id` **is** `users.id`, the existing convention of `port_allocations.fde_id` / `fde_networks`; the value is derived from the container token, never from the body) + `cwd text` (form `~/projects/<name>`, same shape and same validator as `chat_sessions.cwd`, stored **relative** so the host's directory layout never leaks into data) + `version bigint` (**CAS counter**: an out-of-order report lands on `WHERE version = EXCLUDED.version - 1` ⇒ 0 rows ⇒ 409 `version_conflict`; deliberately **not** an idempotency ledger ⇒ there is **no** `report_id` table, because the contract is "latest wins" and a stale report is simply overwritten next round) + `facts jsonb CHECK (jsonb_typeof(facts) = 'object')` (**facts only, never the colour** — the colour is derived by the reader (#1276), so a colour stored here would be a second source of truth; the value whitelist lives on the write side, same layering as 0036/0046/0048: a DB CHECK would make "invalid value ⇒ reader falls back" unreachable on a real machine) + `received_at timestamptz` (**server clock**: "how long since this light was refreshed" has to be trustworthy). `PRIMARY KEY (fde_id, cwd)` ⇒ one row per light. Zero existing data; rollback is one `DROP TABLE IF EXISTS git_light_snapshots;` with **zero data loss** (a dropped row only sends the light back to ⚪ "not judged" — no false promise, D9's hard rule). Baseline not rewritten | #1274 (ticket feat-261226-06) |

⚠ `0033` has a **deployment order** requirement, see the next section — it is not as light as "just another DELETE".
⚠ `0034` has the same ailment: **even once the migration has finished clearing, the disk does not shrink on its own** — it only clears rows (measured on dev, after clearing 70/87 rows
`pg_total_relation_size` moved only from 4,644,864 B to 4,628,480 B, −0.35%); to reclaim the disk one must run manually after the deployment
**`VACUUM (FULL, ANALYZE) <snapshot table>;`** (it cannot be written into a migration file: `VACUUM` does not run inside a transaction block, same as the `0033` entry below;
⚠ that table has since been dropped by `0041` ⇒ this operational action is **history** from then on; now only `VACUUM (FULL, ANALYZE) run_events;` is needed,
measured **4.64 MB → 565 KB** (565,248 B, −87.8%, `VACUUM FULL` took 0.179 s).

## Deployment order: `0033` **must deploy the new code first, then run the migration** (issue #502)

- **`0033` is a pure cleanup migration** (its statement region has only `DELETE` and observation, zero `CREATE/DROP/ALTER`), but once it finishes cleaning it **measures the residue once**:
  if stream-tier fragments still remain ⇒ **`RAISE EXCEPTION`** (not `WARNING`). Recording success while residue remains = `schema_migrations` records
  the "already cleaned up" row, yet hundreds of thousands of fragment rows still lie in the table, and the migration's observable surface is only rc and NOTICE, `WARNING` cannot block COMMIT.
- **there is only one real reason the residue measures nonzero: an inverted deployment order.** The code that blocks fragment writes (the U3 write loop in `portal/src/internal.js` asks the
  engine `eventTierOf`) is in the **same commit** as this migration ⇒ running the migration while the old portal is still reporting fragments necessarily writes while cleaning.
  so: **bring up the new portal image first, then let the migration run** (under the compose path `MIGRATE_ON_START: "1"`, bringing the new image up is itself
  running the new migration, so the order holds by itself; it only needs remembering when the manual/disaster-recovery path runs these two steps separately).
- **a failure is replayable, not a dead end**: once the new code is live, just rerun `0033` (the second pass cleans 0 rows, rc=0).
- **disk reclaim is not in the migration, it must be run by hand**: `VACUUM` cannot run inside a transaction block (25001), and the migration runner is a single transaction ⇒ writing it into the migration file
  means the whole migration fails and portal refuses to start. After `DELETE` finishes the size **does not move by a single byte** (measured: after deleting 877,155 rows it is still
  494,960,640 B), only `VACUUM (FULL, ANALYZE) run_events` reclaims it (measured down to 5,578,752 B). It takes
  `ACCESS EXCLUSIVE` ⇒ **run it by hand, outside the migration transaction, during low-traffic hours**.

## The migration identity: incremental migrations **must** be executed by the platform database role (issue #280)

**Terms**: the connection that runs `deploy/migrations/*` must be **the platform database role** (`PLATFORM_DB_USER` in `deploy/.env`,
defaulting to `station_platform`) — that is, the user of `MIGRATE_DATABASE_URL`. The path that only sets `DATABASE_URL` is covered below.

**Why** (not fastidiousness, a hard PG constraint):
- the DO block at `docs/data/bootstrap.sql:50-62` **normalizes the owner of the tables and sequences under `public` to the platform database role**
  (`ALTER TABLE … OWNER TO station_platform` at `:57`, `ALTER SEQUENCE … OWNER TO` at `:60`), and at `:51` it declares the premise
  that "later `deploy/migrations/*` are executed by it".
- PG's `ALTER SEQUENCE … OWNED BY <table>.<col>` requires **the sequence and the table to have the same owner** (`routine=process_owned_by`,
  SQLSTATE 55000); `CREATE SEQUENCE` gives the new sequence to **the current connection role**. When the two collide: migration role ≠ table owner ⇒
  **the whole migration fails at `0016-transcript-append-seq.sql`** (reporting `sequence must have same owner as table it is linked to`).
  the same applies to any `… OWNED BY` / owner-dependent DDL, it is not unique to 0016.

**What happens when only `DATABASE_URL` is set**: `migrateDatabaseUrl` in `portal/src/config.js` **falls back to `DATABASE_URL` by default**
(usually the bootstrap superuser), so the migration creates sequences as the superuser while the tables belong to the platform role ⇒ the manual/disaster-recovery path **will definitely blow up**;
the compose path explicitly sets `MIGRATE_DATABASE_URL=station_platform` (`deploy/docker-compose.yml:149`), so it is not triggered.

**The runner's handling (since issue #280, `portal/src/migrate.js`)**:
- Landing point: `SET ROLE` is issued **after** `applyBootstrap` and **before** the incremental migration loop. It must come after bootstrap — 
  `bootstrap.sql` needs `CREATE ROLE`/`ALTER ROLE`/`GRANT` (a non-superuser cannot run it, measured 42501), and "who is the owner" is itself decided by it.
- the target role is **not hardcoded**, resolution order: explicit `opts.platformRole` / `PLATFORM_DB_USER` (named by configuration)
  > the user of `MIGRATE_DATABASE_URL` (falling back to `DATABASE_URL`) > **the table owner measured in the database** (the
  `tableowner` of `schema_migrations`, or the most frequent one under `public` when it cannot be measured). The third tier is the key for the disaster-recovery path: when only `DATABASE_URL` is set,
  the connection-string user is the superuser (= the current role, which is the same as naming no one), and PG's constraint literally reads "same owner as the table".
- **the current role already being the target role ⇒ a no-op with no side effects** (not a single `SET ROLE` is issued) — that is what the compose path looks like, it does not fall back.
- **`SET ROLE` refused ⇒ fail fast**, reporting an actionable error (naming `MIGRATE_DATABASE_URL` and the two roles),
  **not silently skipped** (silence = the trap is still there), and it does not leave people to read PG's internal error inside 0016.
- both the **loop end and exception paths** issue `RESET ROLE`: pg reuses connections, and a leftover `SET ROLE` would also change the owner semantics of
  later queries on that same connection (pins: `portal/test/migrate-role.test.js`, `portal/test/migrate-fresh-db.test.js`).
- after the role switch, both the DDL in the loop **and the writes to `schema_migrations`** are executed as the platform role ⇒ it must have
  INSERT/UPDATE on that table (which holds once bootstrap normalizes the owner; for the real-database assertions see `migrate-fresh-db.test.js`).

**Why it was not fixed earlier**: moving the owner sync **before** or **after** the migration saves nothing either (0016 blows up inside the loop, the sync cannot run,
measured and rejected). Also **the file content of `0016-*.sql` cannot be changed** — the runner compares the checksum by sha256, changing bytes = every existing database refuses to start.
if more grants are needed, **add** a numbered migration (and sync the numbering assertions in `portal/test/migrations.test.js`); the baseline `schema.sql` is not touched.

**Testing terms**: for this real order (empty database → baseline → bootstrap → all incrementals, and deliberately run as a non-owner role) the only
real-database coverage is `portal/test/migrate-fresh-db.test.js`; when `TEST_DATABASE_URL` is not set everything skips (no false pass without PG).

## Applied migrations **file contents are immutable** (two supplements in the terms of `0033` / `0034`)

`schema_migrations.checksum` stores **the sha256 of each applied migration file** (`portal/src/migrate.js` compares file by file),
a mismatch is `checksum mismatch` ⇒ **every existing database refuses to start** (see that entry under "troubleshooting" below). So the two items below **can only be written in this document**,
**cannot be edited retroactively into the header comments of the migration files**  —  changing one character equals changing the checksum:

- **The sentence "lets the concurrent write side wait at most the time of one batch" in the header comment of `0033` is wrong** (lines 43-45 of the original, the bytes are frozen). The fact is:
  the runner executes the migration inside a **single transaction** (the convention "this file does not write BEGIN/COMMIT itself, the runner is responsible", see "Per-file conventions" above),
  and the **row locks taken by `FOR UPDATE` are held until COMMIT**, not until the statement ends ⇒ what the write side blocked by these rows has to wait for is
  **the whole transaction**, not "one batch". The only real gain of batching is: the duration of a single statement and the `lock_timeout` waiting window get cut smaller
  (only what the same section itself wrote, "batching does **not** shorten the transaction, nor does it reduce the row locks held cumulatively", is the accurate one).
  ⇒ **if you run it outside the maintenance window, do not expect this file to be gentle on its own**: do **manual batching + a separate COMMIT per batch** following the predicate in the file
  , this file only guarantees the replayability of "second pass 0 rows".
- **The 14-day predicate of `0034` does not exclude "sessions that still have live runs under them"**. The predicate of branch (b) is
  `rc.updated_at < v_cutoff AND transcript_key::uuid IN (SELECT id FROM chat_sessions WHERE status <> 'active' OR updated_at < now() - interval '14 days')`
   —  the criteria are all on the timestamps of the **sessions**, `runs.status` is not looked at even once. A live check on the dev real database measured **0 rows affected**, so today it is not a defect;
  but if in the future a "session untouched for 14 days that still has `queued`/`running` runs hanging under it" appears, that branch will clear it away together with that snapshot.
  **the worst-case impact has an upper bound**: that run loses the snapshot fallback = the optional capability of crash relay (the session body is still
  `transcript_rounds`, visible after a refresh, the body is not lost). ⇒ **a future cleanup migration should add this exclusion** (new number, do not change `0034`).

**The same red line also exists elsewhere** (not new in this section): "the file content of `0016-*.sql` cannot be changed  —  the runner compares the checksum by sha256,
changing bytes = every existing database refuses to start" is written at the end of the "migration identity" section below. This section only **explicitly extends the same yardstick to `0033`/`0034`**,
because these two files are the most recently written ones and are the easiest for someone to treat as "just comments, tweak them in passing".

## Troubleshooting

- **`sequence must have same owner as table it is linked to` (`routine=process_owned_by`, typically in 0016)**:
  the migration identity is wrong  —  the connection role is not the table owner (see the "migration identity" section above). First look in the logs for whether there is
  `[migrate] SET ROLE <platform role>`: absent ⇒ the target role resolved to the current role (the owner measured in the database is that very role);
  present `[migrate] 迁移身份切换失败`, meaning the migration identity switch failed, ⇒ point `MIGRATE_DATABASE_URL` at the platform database role as that message tells you to.
  do **not** go and change the contents of `0016-*.sql` (checksum frozen, every existing database would refuse to start).
- **`[migrate] 迁移身份切换失败：当前连接角色 X 无法 SET ROLE 到平台库角色 Y`**, that is, the current connection role X cannot SET ROLE to the platform database role Y: change `MIGRATE_DATABASE_URL`
  to point at Y (`PLATFORM_DB_USER` in `deploy/.env`), or make X a member of Y. Do **not** read it as a data problem.
- **`column "claim_token" does not exist` (or other baseline columns missing)**: this means the target database's **tables were not created by 0001**
  (typically: a hand-built database / a mismatched dump was imported). The runner does not self-heal  —  please **rebuild the database** and re-run the migrations, do not work around it by changing migration files.
- **`checksum mismatch` / the runner refuses to start**: someone has changed an applied migration or the baseline. Restoring the original file contents from `git log` is enough,
  do **not** delete `schema_migrations` rows to "replay" (that would skip DDL, leaving a half-finished schema).
