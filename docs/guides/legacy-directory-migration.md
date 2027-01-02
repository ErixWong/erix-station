# Legacy directory migration to the application registry (one-shot maintenance window)

[English](./legacy-directory-migration.md) | [中文](./legacy-directory-migration.zh.md)

> Umbrella design: [`../design/application-shelf.md`](../design/application-shelf.md) **§12** (this guide is its
> document-half; the executing migration belongs to the §12 migration slice). API semantics:
> [`../api/portal.md`](../api/portal.md) §4.27–§4.31. Dry-run scanner:
> `scripts/legacy-dir-migration-dryrun.mjs` (read-only).
> Coordinates in this guide are **placeholders** (`<platform-db>`, `<user-space-root>`,
> `<container>`), never machine-specific values.

## 1. What this migration is (and is not)

- **One-shot**: a single maintenance window, run by the host-machine agent. There is **no
  multi-phase compatibility window and no alias table** — after the window the old cwd-only session
  entrance and old directory-name links are retired outright (§12).
- **What it does**: creates `applications` registry rows for pre-registry legacy directories,
  renames those directories to application short ids, re-points every stored cwd reference, backfills
  session subjects, then adds the contract-phase constraints and regenerates port/route state.
- **What is retired by it** (§8.5, no compatibility window): `GET /api/dirs` answers `410` and the
  registry is read from `/api/applications`; `POST /api/sessions` accepts only
  `(subject_type, subject_id, mode)` — no cwd, no auto-created directory; creating a directory by
  hand under `<user-space-root>/*/projects` is no longer a supported path; the top-left directory
  dropdown is gone and the bookshelf is the landing page.
- **What it does not do**: it does not touch repository contents inside directories, does not create
  git state that isn't there (non-git directories stay non-git; they simply arrive as
  `playground`-shaped rows the owner can later grow), and does not delete anything (§3.1: only an
  explicit admin hard delete removes an application directory; offboarding preserves them).

## 1.1 How the register step is triggered

The primary user-facing path is the bookshelf action **"scan the disk and build the bookshelf"**
(`POST /api/applications/scan`): an empty shelf after the switch is filled from the UI, no manual
directory creation involved. The numbered sequence below is the equivalent execution (and the only
one available while the runners are stopped); the scanner of §3 is its read-only preview.

## 2. The one-shot sequence (expand → backfill → contract)

Migrations are split so **no constraint is added before its data is backfilled**:

1. **Stop** the runners and ensure zero active runs (no session writes during the window).
2. **Backup**: platform DB dump (`<platform-db>`) + a listing snapshot of `<user-space-root>` /
   `<user-space-root>/*/projects` (names, not contents).
3. **Expand phase** — additive migrations only (new tables, nullable columns, indexes; no
   NOT NULL / CHECK / FK / unique on columns without backfilled values). (Application-shelf slices
   0–10 already landed their expand migrations with the features; re-confirm they are applied.)
4. **Scan and register** — the bookshelf scan (`POST /api/applications/scan`) or its script
   equivalent: for every first-level directory of every FDE's `projects` directory, create an
   `applications` row with `display_name` = old directory name, and `kind` decided from the
   container-side git-light snapshot facts (§8.5): **`project` when the facts show a branch and a
   `push_state` of `synced` or `unpushed_or_diverged`** (the repository tracks a remote),
   **otherwise `playground`** — no snapshot, no branch, or `push_state` `unknown` (no remote, never
   fetched, detached HEAD). An ambiguous fact never promotes to `project`.
5. **Rename** each legacy directory to its new application short id.
6. **Re-point stored cwd references** — **all** of them: `chat_sessions.cwd`,
   `macro_assignments.cwd`, `port_observations.cwd`, `git_light_snapshots.cwd` (PK is
   `(fde_id, cwd)`), and any other stored cwd.
7. **Backfill session subjects** in this explicit priority order (§12):
   1. macro / review sessions by `origin` / macro-run association ⇒ `macro`;
   2. evaluation / review sessions by origin ⇒ `evaluation`;
   3. remaining sessions whose cwd maps to a registered application ⇒ `application` + `mode='writable'`;
   4. unmappable / hidden-directory / unknown ⇒ `legacy` (read-only/audit; no writable runs).
   `session_coach` stays attached state — it is not a subject. Existing `kind='subagent'` child
   sessions **inherit the mapped subject and mode of their parent**; orphans with no mapped parent
   go to `legacy`.
8. **Contract phase** — a separate migration adds the NOT NULL / CHECK / FK / unique constraints,
   **only after the backfill verifies**.
9. **Ports**: release **all** existing port allocations, revoke old preview grants, remove old
   routes, regenerate Traefik definitions from the current registry/claims (agents re-claim via the
   runner tools afterwards).
10. **Containers**: one-time recreate/upgrade of existing containers for the stable `projects_ro`
    mount.
11. **Verify** (§5), then reopen the runners.

Existing session **IDs stay valid**; old `~/projects/<old-name>` deep links are **not** supported
after the window (documented here — that is the whole "contract" of §8.5's one-time switch).

## 3. Precheck / dry-run

Before the window, run the read-only scanner (no DB writes, no directory changes):

```
node scripts/legacy-dir-migration-dryrun.mjs --root "<user-space-root>/<fde>/projects" \
  [--database-url <platform-db-connection-string>] [--json]
```

It reports:

- **hidden / tool directories** at the first level (`.…`) and the sessions bound to them — these go
  to `legacy` subjects, never renamed blindly;
- **non-git directories** (no `.git`) — they register as `playground` rows without repository
  expectations (only a repository that declares a remote becomes `project`);
- **session binding stats** (per directory, incl. subagent children; requires `--database-url`,
  else the DB sections are explicitly marked skipped);
- **ID/name collisions** — legacy names already shaped like application short ids, and case-folded
  duplicate names (display names collide after folding);
- **the cwd reference surface** beyond `chat_sessions.cwd` (`macro_assignments`,
  `port_observations`, `git_light_snapshots`) and the **unmappable** session list with its
  keep/rollback policy (kept as `legacy`).

Act on the report (e.g. clean up stray tool dirs, note the collisions) before proceeding.

## 4. Backup, rollback, crash recovery

- **Backup** (step 2) is the rollback anchor: restore the DB dump and re-apply the directory-name
  listing to rename directories back. The rename map (`old name → app id`) must be written to a
  durable file **before** the first rename and survive the window.
- **Crash recovery**: the sequence is resumable because each phase is guarded by the facts it
  writes — an `applications` row with `display_name` equal to a legacy name means the register step
  covered it; directories already named `app_…` mean the rename covered them; `subject_type IS NOT
  NULL` means the backfill covered a session. **Re-run forward, not backward**: redo the idempotent
  step and continue; do not delete half-migrated rows. The dry-run scanner doubles as the
  "where did I stop?" inspector at any point.
- **Contract phase is the point of no easy return** (constraints on unbackfilled data fail loudly —
  that is the design: §12 "no constraint before its data"). Verify the backfill (§5) before running
  it.

## 5. Verification checklist

- [ ] Every legacy first-level directory now has a registry row and an `app_…`-named directory;
      `dryrun --root` reports zero non-id-named user directories.
- [ ] Row kinds follow the remote rule: every registered directory whose repository declares a
      remote is `project`, everything else (no `.git`, no remote, unreadable config) is `playground`.
- [ ] Zero stored cwd rows still point at old directory names (re-run the scanner's
      reference-surface section: no unmappable rows outside the accepted `legacy` set).
- [ ] Session subject counts match the backfill plan: `SELECT subject_type, count(*) FROM
      chat_sessions GROUP BY 1` — no unintended NULL left, subagents share their parent's subject.
- [ ] The contract-phase migration applied cleanly (all constraints present).
- [ ] Port allocations table empty of pre-window rows; Traefik definitions regenerated from claims;
      a preview of a re-claimed port routes correctly.
- [ ] A sample old session opens under its mapped subject (ID unchanged); an accepted `legacy`
      session opens read-only (no writable runs).
- [ ] `projects_ro` mounts present on recreated containers (supervisor readonly session derivable).
- [ ] Dry-run scanner re-run: clean.

## 6. Keep/rollback policy for unmappable items

Unmappable sessions and hidden/tool directories are **kept, not deleted**: sessions get the
`legacy` subject (read-only, auditable), hidden directories stay unregistered and out of the
registry (they were never applications). Rolling back one accepted item later = the owner
registers a fresh application and moves files in by hand; the migration deliberately does not
guess.
