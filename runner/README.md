# runner/ — in-container agent worker (WP3b implemented)

> **Language:** English · [简体中文](README.zh.md)

Two processes inside the FDE container (per `docs/design/runner-integration.md`):

- **`station-agentd`** (`agentd.js`): resident daemon / bridge. Sole holder of the per-container token (env `ERIX_STATION_TOKEN`, only in this process's memory); fully outbound (SSE downstream + POST upstream → portal internal API); heartbeat lease renewal, claim via long-polling to pick up tasks, prepare the working directory, fork the worker subprocess, batch event reporting, store_request forwarding, terminal-state barrier.
- **`station-runner` worker** (`worker.js`): one subprocess per run (UID 1002). Drives erix-agent's `runToolLoop`; the store adapter uses the HTTP variant (via IPC → agentd → the internal endpoint); events return to agentd over IPC for batch reporting; no platform credentials of any kind.

Process model: `docker run --init` (tini as PID 1) → entrypoint (root) `setpriv` drops to `erix-agentd`(1001) while retaining SETUID/SETGID/KILL → exec `agentd.js` (PID 2) → fork worker switches to UID 1002 (`erix-worker`).

## Build

```bash
docker build -t erix-station/fde:local runner/
```

The image contract is described in [`docs/design/deploy-contract.md`](../docs/design/deploy-contract.md) §1/§6: three users 1000/1001/1002 all sharing GID 1000, `node:22-slim`, non-root run path, root→drop 1001, erix-agent v0.14.0 (npm).

## Environment variables (inside the container, deploy-contract §6.2)

| Variable | Description |
|---|---|
| `ERIX_STATION_TOKEN` | per-container token (**held only by agentd**, removed from the env when the worker is forked) |
| `ERIX_STATION_BASE_URL` | internal API base URL (e.g. `https://station.<base>/api/internal`) |
| `ERIX_FDE_NAME` | FDE identifier (audit/logging) |
| `FDE_CONTAINER_USER` / `FDE_HOME` | container user `erix` / `/home/erix` |
| `FDE_WORKER_UID` / `FDE_WORKER_GID` | worker UID/GID (1002/1000) |
| `ERIX_RUN_DATA_TTL_HOURS` | sweep threshold for un-archived abnormal residue (hours), default `24`; `0` disables |
| `ERIX_ARCHIVE_TTL_HOURS` | archive-retention threshold for terminal runs (hours), default `168` (7 days); `0` disables |

## Scope and deviations

- **erix-agent 0.44 store contract**: required methods are `appendRound` / `load` / `appendEvent` / `loadEvents` / `appendMessage` / `loadMessages`; optional tiered capabilities are `loadRawRows` + fast-path probes, plus the engine-local recovery-row trio (`appendRecoveryRow` / `listRecoveryRows` / `clearRecoveryRows`). Station validates the adapter via `transcriptStoreContract`. The run-state snapshot methods (`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus`) and their `/runstate*` endpoints were retired in erix-agent 0.42 and deleted in #1347 slice B; `saveRunSnapshot` / `loadLatestRunSnapshot` were deleted earlier (#640). Recovery relies on the ledger only.
- **run state routing**: `runs.run_state` now carries host knobs (`host_max_rounds` / `host_review_only` / `host_coach`) only; the worker's `running` signal and host terminal-state convergence go through U2 `PUT /api/internal/runs/:id/state` (`setRunState`, a host lifecycle route, not a store method).
- **notes lifecycle and retention**: in 0.14.0 notes have only the `run` scope, and `scopeRef` is the logical `runId`; the `notesDir` that agentd sends down is fixed to `<FDE_HOME>/runs/<runId>/notes`, so it is retained across attempt/resume, and after the terminal state is confirmed it moves with the whole run directory into `runs-archive/<runId>/`. The verifiable file path is `<FDE_HOME>/runs-archive/<runId>/notes/run/<runId>/<key>.json`. `onRunComplete()` only marks active notes as done; there is no `onRunStart`, and Station does not call `store.purge()`. The archive sweep deletes the whole directory tree (including notes, tombstone, and empty scope directories), so a standalone purge adds no cleanup coverage.
- **Retention policy's difference from ADR-018 D7**: the notes-retention threshold for terminal runs uses `ERIX_ARCHIVE_TTL_HOURS` (default 168h); archiving refreshes the directory mtime, and agentd physically cleans up at startup only if the archive directory's mtime exceeds the threshold, so the actual deletion happens on the next startup after the threshold, not on a timer at the exact moment. Upstream D7's session clock judges whether a session is still active by transcript mtime / scheduler state; Station has no session-scope notes, and run is the only scope for notes, so a single run's lifetime is neither extended nor shortened by the session transcript mtime. To extend retention, raise `ERIX_ARCHIVE_TTL_HOURS`; set it to `0` to disable archive sweeping and retain indefinitely.
- **Abnormal exit and active orphan**: `runs/<runId>/` whose terminal state is not confirmed is not archived, and resume reuses its notes; while an active worker exists, agentd refreshes the run directory's top-level mtime on every heartbeat, to avoid deep notes writes failing to update the parent directory and causing old directories to be wrongly swept. agentd's startup sweep clears residue based on that mtime and `ERIX_RUN_DATA_TTL_HOURS` (default 24h, counted from the most recent heartbeat); `0` disables it. This covers Station's file-layer last-resort orphan reclamation, but it is only coarse-grained physical cleanup of the whole run-scope file tree, not the upstream list/revoke three-line loop, and it does not write a revoked tombstone; the sweep runs only at startup, so expired residue is retained until the next startup. Terminal archiving is best-effort; if archiving fails it stays in `runs/` with a warning logged, and the residue sweep backstops it afterward. Normal completion is still reconciled to active notes by `onRunComplete()`.
- **Compatibility-path exception**: the current agentd always sends down the `notesDir` above; but when the worker does not receive `notes_dir`, it still falls back compatibly to `<cwd>/.notes` (the old agentd path). That directory is not under `runs/` or `runs-archive/` and is not managed by either sweep; historically left-behind cwd-local `.notes` are also not migrated or cleaned automatically, and cannot be considered compliant with the current retention policy.
- **P1 single instance**: `capacity=1` (single container, serial, runner §13); concurrent multi-run is P2.
- **approvals not implemented** (path left empty, integrated in P2, runner §10).
- **spool is not persisted to disk** (runner §7.5, an open item); event delivery is an in-memory buffer + unbounded backoff retry (§7.2/§4.5).
- **Historical compatibility record (v0.3.5)**: `createJsonFileModelConfigProvider` reads the nested structure `slots.{default,audit,fold}` and the field is `endpoint` (not `baseURL`) — the materializer has already corrected config.json per what was measured at the time (see the deviation record in the WP3b report).
- **Project directory (D8 revision 2026-09-24, AGENTS.md §7)**: the worker's cwd goes straight to `~/projects/<project>`, and agentd only ensures the directory exists (mkdir -p), no longer running `git worktree add`; the project directory is a user asset, and cleanup never deletes it.
