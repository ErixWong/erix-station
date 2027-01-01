# De-projectization: a directory is the project (P5) + the file panel (P6)

> English (authoritative) · [简体中文](directory-as-project.zh.md)

> Status: final (2026-09-24, ruled by the decision-maker). Upstream decision chain: the D8 revision (cwd reaches the project directory directly, AGENTS.md §7)
> taken to its logical end — after the worktree was torn down, "project registration" was left with nothing but one dropdown, and this design removes that too.
> Reference frame: pi web (session = the binding of a cwd; a project is a derived grouping view; zero registration).
>
> **⚠ Superseded as the application-entity model (docs pass, #1244 slice 11)**: [`application-shelf.md`](application-shelf.md) replaces the
> "directory **is** the application" stance with a **registry**: `applications` rows own `~/projects/<application short id>`, visibility/kind/lifecycle
> are registry facts, and the user-visible entity is the **application** (#1146 terminology; Chinese 应用). Until the one-shot §12 migration
> (`docs/guides/legacy-directory-migration.md`) runs, pre-registry legacy directories keep working through the legacy cwd path — that window is the
> design's living tail, not a contradiction. **The P5 conclusions below are kept as written history and are not rewritten here**; the file name stays
> for the same reason (renaming a finalized design doc would break its references for zero semantic gain). §14 of application-shelf still carries the
> open question about the preview-ports panel's remaining "project" wording.

## 1. Background and motivation

The premise of the "project registration" regime was "the platform comes before the work", but the workstation reality is "the work comes before
the platform": an agent finishes `mkdir ~/projects/demo_app && git clone` in ten seconds, so registration degenerates into an after-the-fact
ticket-punch or is skipped outright, and the platform view drifts from the real state on disk. Autopsying the five duties the projects entity carried,
only "the port-allocation anchor" is hard; the rest (session ownership, run cwd, scaffolding, slot/template) can all be stringified or retired.

## 2. Core semantics (final)

- **Container = one small computer handed to the user; directory = project**. The platform retreats from governor to "facility provider + observer".
- **Session = the binding of a cwd + transcript**: `chat_sessions.project_id` → `cwd text`
  (stored in the `~/projects/<name>` relative form); fixed when the session is created, and it cannot be re-bound during the session.
- **Project list = a derived view**: `DISTINCT cwd FROM chat_sessions` ∪ the one-level directory enumeration of `~/projects/`,
  with no registration entity.
- **A convention is promoted to a boundary**: a session cwd may only be a one-level directory of `~/projects/` (Explicitly not done: free-form path entry).
- **Same-project parallelism is allowed (pi alignment, no lock)**: `ERIX_AGENTD_CAPACITY` default 1 → 2 (tunable via env).
  The run data dir / notes / transcript / artifacts are all isolated per-run/per-session, so parallel runs in the same cwd have
  no structural conflict; working-file collisions = the user's own risk (git is the backstop); once a stomping case shows up, a per-cwd execution lock
  is added on top (pure addition; the claim SQL plan is archived in the issue discussion).

## 3. Ports de-projectized

- `port_allocations.project_id` retires (the migration nulls the column or drops it, whichever costs less); the hostname becomes
  `<fde>-p-<port>.fde.localhost` (the URL loses its project-name segment, which incidentally kills the directory-name → domain-label sanitisation).
- `ports.json` is promoted to a single FDE-level file `~/.erix/ports.json`; the Traefik dynamic-config template follows.
- The old dev-environment URLs (`<fde>-p-<project>-<port>`) switch over in one pass; Explicitly not done: a dual-read transition.

## 4. UI (the layout ruled by the decision-maker)

```
┌────────────────────────────────┬──────────────────────────┐
│ [目录 ▾ llm-smoke ●2]    [↻]   │  会话标题  📁 cwd 徽标    │
├────────────────────────────────┤──────────────────────────│
│ 会话列表（该目录）               │                          │
│  ● 修排行榜排序        13:23    │  （消息流，现状不动）      │
│  [＋ 新会话]                    │                          │
├────────────────────────────────┤                          │
│ ▸ 目录树（默认收起，拉出）       │                          │
│   懒展开：点一级出一层           │  （输入框）        [发送] │
│   点击节点暂不处理（P6）         │                          │
└────────────────────────────────┴──────────────────────────┘
```

- **Directory dropdown**: the one-level directories of `~/projects/` (portal reads the host bind mount directly to enumerate them, zero container changes);
  entries carry a running-state badge (`llm-smoke ●2`, the only entry point for cross-directory activity awareness); the list also holds 「＋ 新建目录」 ("+ New directory").
- **↻ one button, two refreshes**: refreshes the directory dropdown and the directory tree together.
- **Directory tree panel title row** has its own ↻ too, with the same semantics as the top one: clear the tree cache, collapse expanded directories, and reload the root level.
- **Directory tree panel**: root = the selected directory (= session cwd = jail root, three anchors in one); lazy expansion
  (`GET /tree?path=` single-level API); fully collapsed by default, not remembered across refreshes; a node click is not handled yet.
- **Session list**: the left-hand vertical list reuses the existing component, `WHERE cwd = <selected directory>`.
- **Admin console**: project CRUD retires to read-only; FDE/container management untouched.

## 5. materializer and templates

- Project-level materialization (`.gitignore` / `.erix/ports.json` / `.erix/AGENTS.md`) retires; the stale
  cleanup removes the existing project scaffolding along the way (manifest-tracked, so it is safe).
- The clone guidance and the port guidance move into the FDE-level `AGENTS.md` (the single point for workstation conventions).
- The `projects.slot` / `template` reserved fields retire together with the entity.

## 6. Migration and deployment

- Migration delta: `chat_sessions` gains a cwd column (backfill = the joined projects.root_path value) → data verification →
  the application layer switches its reads and writes → project_id retires. There are 6 projects / 10 sessions today, so the volume is small enough to land in one pass.
- agentd: `run.project.name` → `run.cwd`; `prepareProjectCwd` semantics unchanged (mkdir ensures it).
- Deployment order: **portal ships first (the new code tolerates both columns through the transition) → the FDE image ships after**.

## 7. Non-goals (scope guard)

- Explicitly not done: recursive browsing and free-form path entry (level-by-level expansion is the only navigation);
- Explicitly not done: an execution lock (same-project parallelism is allowed, pi alignment);
- the file panel is read-only, Explicitly not done: editing / upload;
- transcript storage / session key untouched (the P2 decision is not overturned);
- admin's FDE / container / LLM management surfaces are not touched.

## 8. P6 (followed up separately, does not block P5)

File-panel click-to-preview: code highlighting / Markdown rendering / direct image display + git change markers +
auto-refresh on the run's terminal state (the SSE side already carries terminal events). Implementation channel = portal reads the bind mount, read-only,
boundary = the session cwd.

## 9. Addendum (issue #284): directory names are no longer constrained by "domain label" rules

The "URL loses its project-name segment" of §3 has a frequently forgotten corollary: **a directory name no longer enters the hostname** (hostname =
`<workstation-name>-p-<port>.<umbrella-domain>`, migration `0008-deprojectize.sql`), so "DNS label / valid domain-label segment" is no longer
a source of constraint on directory names — that `PROJECT_NAME_RE` on the `projects` table only serves the retired, read-only `projects` table.
The only hard server-side boundary on a directory name is "a one-level directory of `~/projects/` + no path traversal" (the
`CWD_RE` / `validateSessionCwd` in `sessions.js`: it only rejects `.` / `..` / control characters, with no limit on the character set or the length, so an underscore is naturally legal).
The `DIR_NAME_RE` of the front-end 「＋ 新建目录」 ("+ New directory") form is **a second, stricter convenience check that only governs newly created directories** (issue #284 has since added
`_` to it, aligning with the back end); existing directories (even ones carrying other characters) can always be picked directly in the directory dropdown.
