# deploy/migrations/ — incremental DB migration directory

> **Language:** English · [简体中文](README.zh.md)

> Basis: `docs/design/deploy-contract.md` §3. This directory has had real incremental migrations since **0001**
> (`0001-idempotency-keys.sql`, portal.md §1.4 idempotency ledger); the naming/ordering/idempotency rules are for the migration runner
> (`portal/src/migrate.js` reads it) and for later rounds to use.
>
> **baseline is frozen**: `docs/data/schema.sql` (`version='0000_baseline'`) must not be changed again since P1——
> changing it makes the real `sha256` recorded by `00-init.sh`/runner mismatch, and the runner refuses to start outright (§3.2 guards against rewriting history).
> **not even comments may be changed** (2026-11-30 measured: a comment-only change `41dff016` made all existing databases refuse to start against a new build, issue #977);
> the gate = the test case in `portal/test/migrations.test.js` that pins the sha256.
> new DDL is always written as a new-numbered migration file (this directory), and is **not** written back to the baseline; see the recovery path for a mismatch below.
>
> **applied migration files are likewise immutable (2026-10-08 measured and confirmed)**: the runner records a `sha256` for **every** applied migration
> (`schema_migrations.checksum`); a mismatch means refusing to start——**not even comments may be changed**. So the correct way to do "add a sentence / fix a typo" is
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

> Why can't we "let the runner rewrite automatically on a mismatch": that way no one could discover that the frozen artifact had been changed——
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
- Tables/sequences newly created inside a migration automatically get `station_portal`'s minimal DML grants——the baseline already sets
  `ALTER DEFAULT PRIVILEGES FOR ROLE station_platform` (schema.sql §10), so there is no need to repeat `GRANT` in migrations.

## The image and execution

- The portal image (`portal/Dockerfile`) does `COPY deploy/migrations/`; the path inside the container is `/app/deploy/migrations`
  (= `migrate.js`'s `defaultMigrationsDir()`).
- The executing side: `node portal/src/cli.js migrate` (or `MIGRATE_ON_START=1`, where portal applies them **before listening on the port**),
  identity `station_platform` (`MIGRATE_DATABASE_URL`, DDL), see deploy-contract §3.1.
- Current state (**the paragraph below only goes up to 0026, it is a reading from 2026-11-06**; for 0027–0034 see the "incremental migration inventory" section below): the incremental migrations already include
  `0001-idempotency-keys.sql` (the idempotency ledger for write operations) through
  `0026-login-email-codes.sql` (**#449 the second login factor "email verification code"**: `login_email_codes` one row per code +
  `mail_settings` the single-row email-channel configuration——SMTP parameters are stored in the DB and the passphrase is plaintext, in the same terms as `git_hosts.admin_key`;
  the `docs/data/schema.sql` frozen baseline is unchanged by a single byte, static assertions see `portal/test/migrations.test.js`) through
  `0021-user-must-change-password.sql` (**#255 force a password change on first login**: adds to `users`
  **`must_change_password boolean NOT NULL DEFAULT false`** ——a single `ADD COLUMN IF NOT EXISTS` (replayable as a whole,
  the second pass is a zero-DDL no-op; PG 11+ does not rewrite the table for a constant DEFAULT), followed by two **read-only** DO blocks: one that, when the column is missing / not
  NOT NULL / the default is not false, `RAISE`s on the spot (the default is a contract: `cli.js bootstrap-admin` and existing rows both rely on it staying
  `false`; if it drifts, the dev/CI bootstrap account is locked into the change-password screen), the other prints "total N rows / of which true M rows" as replay evidence.
  **existing rows are not backfilled** (`DEFAULT false`): this ticket only treats "people whose password gets set on their behalf from now on"; setting true once would have every deployed environment
  lock everyone the moment it upgrades (the front-end UI is not in this ticket, and once locked there is no way out). Static assertions see `portal/test/migrations.test.js`.
  The one before it, `0020-preview-grant-revoke-repair.sql` (**#252: clear the preview-credential residue still `active` on released allocations**——
  a pure data repair, **zero DDL** (the baseline's frozen artifact is untouched by a single byte); the predicate is same-source as the code, **revokes only `state='active'`**,
  `used` rows are **kept as-is** in #252's terms (stuffing used into `revoked` would hit the two-way CHECK `(state='used') = (used_at IS NOT NULL)`
  i.e. the `preview_grants_check3` on the real machine; clearing `used_at` in passing would tamper with history); replayable as a whole (a leading NOTICE prints the number of rows to fix,
  the second pass must be 0, and a trailing DO guard catches "the predicate was narrowed"); for real-database replay evidence see `DELIVERY.md`).
  The one before it, `0019-preview-port-pool.sql` (**#246 delivery ①: the global preview-port number pool `22000–29999` with block allocation**——the four statements'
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
  The one before it, `0018-port-allocations-scope-fde.sql` (#240 account-opening pre-allocation of 10 FDE-level preview domains: the CHECK on `port_allocations.scope`
  is loosened from `('project','run')` to `('project','run','fde')`, replayable by DROP→ADD by name; **only this one
  CHECK is changed**——`CHECK ((scope='run') = (run_id IS NOT NULL))` is kept as-is (rows with `scope='fde'` always have `run_id` NULL),
  and **no new index is created** (idempotency relies on the partial unique index the baseline already has, `port_allocations_live_port_key (fde_id, port)
  WHERE state <> 'released'`, and the write side's `ON CONFLICT` must carry that predicate in order to infer the conflict target; after #246 it **coexists** with the new global index); the one before that,
  `0017-port-allocations-hostname-check.sql` is the DB backstop CHECK for #202 preview-domain hostnames (a whole-domain regex
  with each label ≤63 plus a total length ≤253, NOT VALID; the convergence action for existing rows is in the migration's header comment); the one before that, `0016-transcript-append-seq.sql`
  is for keeping order within the same transcript round: adds `append_seq` + a deterministic backfill of existing rows ordered by `created_at, id` + a partial index).
  **P1 compose sets
  `MIGRATE_ON_START: "1"` explicitly**——on the single-instance platform, bringing the stack up backfills the increments automatically, so there is no need for a manual re-run (deploy-contract §3.1);
  a multi-instance deployment must set it to `0` and run the migrations externally.

> Migration identity = `station_platform` (DDL, the table owner); runtime identity = `station_portal` (minimal DML).
> See `docs/design/deploy-contract.md` §2.4/§3 and `docs/env.md` §10. **Why this is a hard constraint rather than a suggestion: see the next section.**

## 增量迁移清单（0027–0035）

> 上面「现状」段那句「已包含 `0001` 至 `0026`」停在 2026-11-06，**清单以本节为准**（`ls deploy/migrations/*.sql` 现查可复核）。
> 一句话用途 + 关联 issue；细节在各自文件头注释里（那里才是取证的地方），旧条目（0001–0026）的来历见「镜像与执行」段。

| 文件 | 一句话用途 | 关联 issue |
|---|---|---|
| `0027-tls-certificates.sql` | 管理台证书生命周期的**审计/历史**表 `tls_certificates`（一行一次装证/回滚；**盘上文件才是真相源**，本表只答「谁在什么时候装了什么」） | #456 |
| `0028-user-mail-otp.sql` | `users.mail_otp_enabled`：per-user「邮件验证码」开关（默认 `false` ⇒ 开了全局邮件通道不再自动要求所有人） | #449 |
| `0029-user-file-upload.sql` | `users.file_upload_enabled`：per-user「文件上传」开关（默认 `false`，管理员显式打开） | #472 |
| `0030-user-totp-login-enabled.sql` | `users.totp_login_enabled`：把「绑过 TOTP」与「登录允许用 TOTP」拆成两位（默认 `true` ⇒ 存量行为零变化） | 工单 feat-261110-02 |
| `0031-user-last-activity-at.sql` | `users.last_activity_at`：该用户最近一次**亲口说话**（按下发送）的时刻，可空、无默认、不建索引 | #497 |
| `0032-drop-retired-tables.sql` | 撤三张退役/备份表（`llm_models_retired`、`llm_providers_retired`、`transcript_rounds_shape4_bak_20261027`）；**撤前每个部署自己跑一遍访问账判据** | #503 |
| `0033-delta-events-not-persisted.sql` | 清 `assistant_delta` / `reasoning_delta` / `tool_call_delta` 的历史存量（**形态 M：纯清理、零 DDL**，分批 `FOR UPDATE SKIP LOCKED`） | #502 |
| `0034-prune-stale-run-checkpoints.sql` | 清快照表（整表已由 `0041` 撤）里**永不再被读**的两类快照（(a) run 作用域且那个 run 已终态、(b) session 作用域且会话已归档或 14 天没动；**纯清理、零 DDL**，分批 `ctid` + `FOR UPDATE SKIP LOCKED`，只留活跃会话每 key 一行） | #502 的遗留账（工单 261114-03，PR #509） |
| `0041-retire-run-checkpoints.sql` | **撤表**：`SET LOCAL lock_timeout = '5s';` + 一条 `DROP TABLE IF EXISTS <快照表>;`（逐字形状见文件与 `portal/test/migrations.test.js`）（erix-agent 0.33.0 让整条 run snapshot 竖切变成死代码；撤前真查 17 行 / 565,248 B、`max(updated_at)` = 2026-11-11，FK 是 child 端、零视图/触发器依赖）。**无 `CASCADE`、无 `VACUUM`、无手写 `BEGIN/COMMIT`**（形状由 `portal/test/migrations.test.js` 钉着，真撤由 `portal/test/migrate-fresh-db.test.js` 在全新库上验） | #640 |
| `0036-upload-settings.sql` | 新建 `upload_settings` 单行表（`max_file_bytes bigint`）——把单文件上传上限从「启动期 env + 重建容器」搬进管理台，**每次上传现读**⇒ 改完立即生效。`FILE_UPLOAD_MAX_BYTES` 降级为兜底值。**产品区间 1 MiB–1 GiB 故意没写进 DB CHECK**（理由在文件头注释：写了 CHECK，“DB 值非法 ⇒ 回落 env”这条判据在真机上就进不去了）| #485 片 A（工单 fix-261116-04） |
| `0046-runtime-settings.sql` | 新建 `runtime_settings` key-value 表（`key text PK` + `value jsonb` + `updated_at` + `updated_by`）——**#677 P1 的底座**：把「配置只有 env 一份真相」搬成「DB > env > 默认」，P1 **一格真实旋钮都不迁**（`RUNTIME_SETTING_REGISTRY` 是空对象，逐批迁是 P3）。为什么是 key-value 而不是 0026/0036 那种单行多列表：P3 每加一格只要一次 `INSERT` 而不是一次 DDL。key 形状写成 DB CHECK、值域**故意不写**（同 0036 的分层：写了 CHECK，「DB 值非法 ⇒ 读侧回落 env」那条判据在真机上就进不去了）。读写侧 `portal/src/runtime-settings.js`（六条硬口径照 `upload-settings.js`），接线在 `cli.js` 的 `serve()`（`migrate()` 之后、`createServer` 之前，且所有 `start*Loop` 同一份 config）；判据 `portal/test/runtime-settings.test.js` RS-1..RS-11 | #677 P1（工单 feat-261119-01） |
| `0048-users-locale.sql` | `users.locale VARCHAR(8)`（**可空**）：账号级语言偏好——偏好原本只存浏览器（#804），换设备/清站点数据要重选，这一列是**跨设备的真相**（下次登录由登录响应带回，前端再灌进 cookie）。`NULL` = 「没设过」= **跟随浏览器**（不引入 `'auto'` 哨兵，否则「显式选中文」与「没设过」分不清）；只收 `zh-CN`/`en`。**值域故意不写 DB CHECK**（同 0036/0046 分层：写进 CHECK，「DB 值非法 ⇒ 回落浏览器」这条判据在真机上就进不去），归一化交写侧白名单（`db.js#normalizeUserLocale`：`en-US`/`en-GB`→`en`、`zh`/`zh-Hans`/`zh_CN`→`zh-CN`、空串→`null`）。读写侧 `PATCH /api/me/locale` + 管理台 `PATCH /api/admin/users/:id`；服务端**不查库定语言**（cookie 已带账号值，查库只在登录前多一往返而那时用不上）；判据 `portal/test/user-locale.test.js` | #828 P1（工单 feat-261126-09） |

⚠ `0033` 有**部署顺序**要求，见下一节——它不是「又是一条 DELETE」那么轻。
⚠ `0034` 同病：**迁移清完磁盘也不会自己缩**——它只清行（dev 实测清掉 70/87 行后
`pg_total_relation_size` 从 4,644,864 B 只动到 4,628,480 B，−0.35%），要回收磁盘必须在部署后手工跑
**`VACUUM (FULL, ANALYZE) <快照表>;`**（不能写进迁移文件：`VACUUM` 不在事务块里跑，同下面 `0033` 那条；
⚠ 那张表已被 `0041` 撤掉 ⇒ 这条运维动作自此是**历史**，现在只需 `VACUUM (FULL, ANALYZE) run_events;`，
实测 **4.64 MB → 565 KB**（565,248 B，−87.8%，`VACUUM FULL` 耗时 0.179 s）。

## 部署顺序：`0033` 必须**先部署新代码、再跑迁移**（issue #502）

- **`0033` 是纯清理迁移**（语句区只有 `DELETE` 与观测，零 `CREATE/DROP/ALTER`），但它清完之后会**量一遍残留**：
  仍有 stream 档碎片 ⇒ **`RAISE EXCEPTION`**（不是 `WARNING`）。带残留记成功 = `schema_migrations` 落下
  「已清完」这一行、表里却还躺着几十万行碎片，而迁移的可观测面只有 rc 与 NOTICE，`WARNING` 挡不住 COMMIT。
- **量到残留的真实原因只有一个：部署顺序倒了。**拦住碎片写入的代码（`portal/src/internal.js` 的 U3 写循环问
  引擎 `eventTierOf`）与这支迁移在**同一个 commit**里 ⇒ 旧版 portal 还在上报碎片时跑迁移，必然一边清一边写。
  所以：**先把新 portal 镜像部署起来，再让迁移跑**（compose 路径 `MIGRATE_ON_START: "1"` 下，起新镜像本身就是
  在跑新迁移，顺序天然成立；手工/救灾路径分开跑这两步时才需要记住它）。
- **失败可重放，不是死局**：新代码上线后重跑 `0033` 即可（第二遍清 0 行、rc=0）。
- **磁盘回收不在迁移里，要手工跑**：`VACUUM` 不能跑在事务块里（25001），而迁移 runner 是单事务 ⇒ 写进迁移文件
  就是整个迁移失败、portal 拒启。`DELETE` 跑完体积**一个字节都不动**（实测：877,155 行删完仍是
  494,960,640 B），只有 `VACUUM (FULL, ANALYZE) run_events` 才回收（实测降到 5,578,752 B）。它拿
  `ACCESS EXCLUSIVE` ⇒ **在迁移事务之外、低峰期手工跑**。

## 迁移身份：增量迁移**必须**由平台库角色执行（issue #280）

**口径**：跑 `deploy/migrations/*` 的连接必须是**平台库角色**（`deploy/.env` 的 `PLATFORM_DB_USER`，
缺省 `station_platform`）——即 `MIGRATE_DATABASE_URL` 的用户。只设 `DATABASE_URL` 的走法见下文。

**为什么**（不是洁癖，是 PG 的硬约束）：
- `docs/data/bootstrap.sql:50-62` 那个 DO 块把 `public` 下表与序列的属主**归正给平台库角色**
  （`ALTER TABLE … OWNER TO station_platform` 在 `:57`、`ALTER SEQUENCE … OWNER TO` 在 `:60`），并在 `:51`
  声明前提「后续 `deploy/migrations/*` 由其执行」。
- PG 的 `ALTER SEQUENCE … OWNED BY <table>.<col>` 要求**序列与表同属主**（`routine=process_owned_by`，
  SQLSTATE 55000）；`CREATE SEQUENCE` 把新序列给**当前连接角色**。两者一撞：迁移角色 ≠ 表属主 ⇒
  **整个迁移在 `0016-transcript-append-seq.sql` 失败**（报 `sequence must have same owner as table it is linked to`）。
  同理适用于任何 `… OWNED BY` / 依赖属主的 DDL，不是 0016 独有。

**只设 `DATABASE_URL` 会怎样**：`portal/src/config.js` 的 `migrateDatabaseUrl` **缺省回退 `DATABASE_URL`**
（通常是 bootstrap 超级用户），于是迁移以超级用户新建序列、表却归平台角色 ⇒ 手工/救灾路径**必炸**；
compose 路径显式设 `MIGRATE_DATABASE_URL=station_platform`（`deploy/docker-compose.yml:149`）所以不触发。

**runner 的处置（issue #280 起，`portal/src/migrate.js`）**：
- 落点：`applyBootstrap` **之后**、增量迁移循环**之前**发 `SET ROLE`。必须在 bootstrap 之后——
  `bootstrap.sql` 要 `CREATE ROLE`/`ALTER ROLE`/`GRANT`（非超级用户跑不动，实测 42501），且「谁是属主」本身是它决定的。
- 目标角色**不写死**，解析顺序：显式 `opts.platformRole` / `PLATFORM_DB_USER`（配置点名）
  > `MIGRATE_DATABASE_URL`（回退 `DATABASE_URL`）的用户 > **库内实测表属主**（`schema_migrations` 的
  `tableowner`，量不到则取 `public` 下最多的那个）。第三档是救灾路径的关键：只设 `DATABASE_URL` 时
  连接串用户就是超级用户（= 当前角色，等于没点名），而 PG 的约束字面上就是「与表同属主」。
- **当前角色已是目标角色 ⇒ 无副作用 no-op**（一条 `SET ROLE` 都不发）——compose 路径就长这样，不回退它。
- **`SET ROLE` 被拒 ⇒ fail fast**，报可操作错误（点名 `MIGRATE_DATABASE_URL` 与两个角色），
  **不静默跳过**（静默 = 陷阱还在），也不让人到 0016 里去读 PG 内部报错。
- 循环**结束与异常两条路径**都 `RESET ROLE`：pg 会复用连接，残留的 `SET ROLE` 会把后续同一条连接上
  查询的属主语义一起改掉（钉桩见 `portal/test/migrate-role.test.js`、`portal/test/migrate-fresh-db.test.js`）。
- 切角色之后，循环里的 DDL **与 `schema_migrations` 的写入**都以平台角色执行 ⇒ 它必须对该表有
  INSERT/UPDATE（bootstrap 归正属主后即成立；真库断言见 `migrate-fresh-db.test.js`）。

**为什么没有更早就修好**：把属主同步挪到迁移**前**或迁移**后**都救不了（0016 在循环内部就炸，同步跑不到，
已实测否决）。也**不能改 `0016-*.sql` 的文件内容**——runner 按 sha256 比对 checksum，改字节 = 现存库全部拒启。
需要补授权就**新增**编号迁移（并同步 `portal/test/migrations.test.js` 的编号断言），baseline `schema.sql` 不动。

**测试口径**：这条真实顺序（空库 → baseline → bootstrap → 全部增量，且故意以非属主角色跑）的唯一
真库覆盖是 `portal/test/migrate-fresh-db.test.js`；`TEST_DATABASE_URL` 未设置时整体 skip（无 PG 不假通过）。

## 已应用的迁移**文件内容不可改**（`0033` / `0034` 的两条口径补充）

`schema_migrations.checksum` 存的是**每个已应用迁移文件的 sha256**（`portal/src/migrate.js` 逐文件比对），
失配就是 `checksum mismatch` ⇒ **现存库全部拒绝启动**（见下面「排障」那条）。所以下面两条**只能写在本文里**，
**不能回改到迁移文件的头注释里**——改一个字就等于改了 checksum：

- **`0033` 头注释那句「让并发写侧最多等一批的时间」是错的**（原文第 43-45 行，字节已冻结）。事实是：
  迁移由 runner 在**单事务**里执行（约定「本文件自己不写 BEGIN/COMMIT，runner 负责」，见上「单文件约定」），
  而 `FOR UPDATE` 拿到的**行锁持有到 COMMIT**，不是语句结束 ⇒ 被这些行挡住的写侧要等的是
  **整支事务**，不是「一批」。分批真正的收益只有：单条语句的时长与 `lock_timeout` 等待窗口被切小
  （同一节自己写的「分批**不**缩短事务，也不减少累计持有的行锁」才是准的）。
  ⇒ **要在维护窗外跑，就别指望这个文件自动温和**：照文件里的谓词**手工分批 + 每批单独 COMMIT**
  ，本文件只保证「第二遍 0 行」这条可重放性。
- **`0034` 的 14 天谓词没有排除「名下仍有活 run 的会话」**。分支 (b) 的谓词是
  `rc.updated_at < v_cutoff AND transcript_key::uuid IN (SELECT id FROM chat_sessions WHERE status <> 'active' OR updated_at < now() - interval '14 days')`
  —— 判据全在**会话**的时间戳上，`runs.status` 一个都没看。dev 真库现查**受影响 0 行**，所以今天不是缺陷；
  但若将来出现「会话 14 天没动、名下却还挂着 `queued`/`running` 的 run」，那支会把它连同那份快照一起清掉。
  **最坏影响有上界**：那个 run 失去 snapshot 兜底 = 崩溃接力这一项 optional 能力（会话正文仍在
  `transcript_rounds`，刷新看得见，不丢正文）。⇒ **未来的清理迁移应补上这条排除条件**（新增编号，别改 `0034`）。

**同一句红线在别处也有**（不是本节新增）：「不能改 `0016-*.sql` 的内容——runner 按 sha256 比对 checksum，
改字节 = 现存库全部拒启」写在下面「迁移身份」一节末尾。本节只是把同一把尺**显式推广到 `0033`/`0034`**，
因为这两支是最新写的、最容易被人当成「注释而已，顺手改改」。

## 排障

- **`sequence must have same owner as table it is linked to`（`routine=process_owned_by`，典型在 0016）**：
  迁移身份不对——连接角色不是表属主（见上节「迁移身份」）。先看日志有没有
  `[migrate] SET ROLE <平台角色>`：没有 ⇒ 目标角色解析成了当前角色（库里量到的属主就是它）；
  有 `[migrate] 迁移身份切换失败` ⇒ 按该消息把 `MIGRATE_DATABASE_URL` 指向平台库角色。
  **不要**去改 `0016-*.sql` 的内容（checksum 冻结，现存库会全部拒启）。
- **`[migrate] 迁移身份切换失败：当前连接角色 X 无法 SET ROLE 到平台库角色 Y`**：把 `MIGRATE_DATABASE_URL`
  改成指向 Y（`deploy/.env` 的 `PLATFORM_DB_USER`），或让 X 成为 Y 的成员。**不要**把它解读成数据问题。
- **`column "claim_token" does not exist`（或其他基线列缺失）**：说明目标库**不是由 0001 建的表**
  （典型：手工建库 / 导入了不匹配的 dump）。runner 不会自愈——请**重建库**后重跑迁移，不要靠改迁移文件绕过。
- **`checksum mismatch` / runner 拒启**：有人改过已应用迁移或 baseline。从 `git log` 取回原文件内容即可，
  **不要**删 `schema_migrations` 行去「重放」（那会跳过 DDL，留下半成品 schema）。
