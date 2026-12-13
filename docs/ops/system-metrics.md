# Host resource monitoring (system metrics): how to operate it (issue #650)

> **Language:** English · [简体中文](system-metrics.zh.md)

> **This page answers only "how to do it"**: how to switch it off, how to add a disk, how to read the numbers, how the retention window is cleaned, and when it is time to change approach.
> The data shape and field semantics live in `docs/data/model.md` §1.34–§1.35, the API contract in `docs/api/portal.md` §4.20,
> the parameters are registered in `docs/env.md` §10.5, and the reason for filing plus the decision ledger live in GitHub issue #650 (not repeated here).
> There is exactly one implementation: `portal/src/system-metrics.js` (sampling / writing / bucketing / API payload) + the sampler started by `cli.js serve`
> + the reaper cleanup slot in `internal.js` + `GET /api/admin/system/metrics` in `http.js`.

## 1. How it runs (the shape in one sentence)

`cli.js serve` starts one sampler: one tick every `SYSTEM_METRICS_INTERVAL_SECONDS` (default 30s), reading
`/proc/stat` `/proc/meminfo` `/proc/loadavg` `/proc/uptime` inside the container + `fs.statfsSync(each configured path)` +
the Docker `/containers/json`, and then ① it keeps that tick **in the process** (for the cards) ② one transaction writes
`system_metrics` + `system_metrics_disks` (for the history chart). There is exactly one read surface:
`GET /api/admin/system/metrics` (admin only). The sampler **is only started inside `serve`**; `createServer` (used by tests/e2e) does not start it.

## 2. Retention window and cleanup cadence

- **How long is kept**: `SYSTEM_METRICS_RETENTION_DAYS`, default **30 days** (legal range 1–365; an out-of-range value
  **falls back to the default** after a `console.warn`, it is not clamped to the boundary).
- **How often it is cleaned**: **once per hour** — hung on the **hourly cleanup slot** `internal.js`'s reaper already has
  (the same slot as the idempotency-key expiry sweep), one transaction per hour. **No separate loop**, and it does not clean per sampling tick.
- **How it cleans**: `purgeSystemMetrics()` is one sentence,
  `DELETE FROM system_metrics WHERE sampled_at < now() - make_interval(days => $1) AND sampled_at < (SELECT MAX(sampled_at) …)`;
  disk rows are not cleaned separately, they ride along with `ON DELETE CASCADE` on `system_metrics_disks`.
  The trailing clause is **what protects the newest tick**: after the sampler has been stopped for a long time, "now() − 30d" may already be later than the only batch of old rows in the database, and deleting everything would leave the history chart completely blank.
- **It still cleans when `ENABLED=0`**: sampling has stopped, but the old rows still have to shrink with the retention window, otherwise "switching sampling off" would instead leave the table piled up there forever.
- **A failed cleanup only warns**: the history chart missing one hour of cleaning breaks nothing, and the reaper's main job (lease reclamation) must not be held up by it.
- **Order of magnitude of the growth**: a 30s cadence ⇒ 2,880 main-table rows per day, 86,400 rows over 30 days (disk rows = number of ticks × number of monitored file systems).
  To halve the size, raise the tick interval; that is the only knob. No partitioning is needed, and no rollup layer either.
- Look at the current footprint (shared dev stack, read-only throughout):

  ```bash
  docker exec station-db psql -U station -d station -At -F'|' -c \
    "SELECT (SELECT count(*) FROM system_metrics),
            (SELECT count(*) FROM system_metrics_disks),
            pg_size_pretty((SELECT pg_total_relation_size('system_metrics')))"
  ```

## 3. How to switch it off (the emergency brake)

When writing to the database goes wrong (the DB is nearly full / write amplification / disk IO spiking), or when you re-measure the idle-load baseline by hand (`docs/ops/db-idle-load.md`),
one env stops it — no code change, no release:

```yaml
# deploy/docker-compose.yml → station-portal → environment
      SYSTEM_METRICS_ENABLED: "0"
```

Then **recreate / restart the portal container** (`docker compose up -d --force-recreate station-portal`) —
the env is read once at process start, so editing the file without a restart does nothing.

What you will see after it is off:

- The sampler **creates no timer**: it writes not a single byte to the database, and it does not hold up shutdown.
- `GET /api/admin/system/metrics` **still answers 200**, with `latest: null`, `series` an empty array of points, and `seriesError: null`.
- The admin console's "System" page therefore shows `采样已关闭` (the emitted zh label; the English label of the same key reads "Sampling is disabled (SYSTEM_METRICS_ENABLED=0): no new readings appear here.") — not an error page, not a 500. ⚠ that front-end page is **the next ticket** (#650 delivers only the backend this round),
  so until then this degraded shape holds only in the API response (`latest: null` instead of a 500).
- The retention cleanup keeps running as before (see §2).
- To recover: set the value back to `1` (or delete that line, the default is on) and recreate the container.

⚠ **This switch only accepts a strict `0` / `1`**. Writing `"false"` / `"no"` / `"0 "` emits one `console.warn` and then
**is treated as the default (on)** — deliberately: what an emergency brake fears most is "ops believe it is off while it never was", so treating a typo as a switch is forbidden.
After the restart, confirm in the portal log that the warn is gone; only then is it really off.

## 4. How to read the numbers: why a card may be showing a value from N seconds ago

One response carries two readings that come from **the same sampler** but are taken differently:

| Field | Source | Freshness |
|---|---|---|
| `latest` | **the newest tick held inside the process** (an in-memory copy, it does not go back to the DB) | at most one sampling period behind (default 30s); `sampled_at` is exactly its moment |
| `series` | **rows already written in the DB**, bucketed server-side by `range` | one sampling period behind **+ up to 5s of cache** (`SERIES_CACHE_TTL_MS`, aligned with the front end's 5s polling) |

- **The card shows the tick named by `latest.sampled_at`**, so it is naturally "N seconds ago" rather than "this instant" — that is the design, not a bug.
  The page has to surface `sampled_at` (a person's first reaction to "CPU 93%" is "as of when?").
- The last point of `latest` and the last point of `series` **may differ** (a new tick is already in memory but has not reached the bucketed result behind the 5s cache). Do not build equality assertions on them.
- A card may be `null`: the sampler is not running (§3), or the first tick has not happened yet. A single field being `null` inside `latest` = **unreadable**,
  not 0 (`containers: null` = docker is unreachable, not "0 containers").
- A non-empty `latest.diskUnreadable[]` = paths configured in env whose `statfs` failed (each with a `reason`). They **are not written to the database**,
  so they never show up in the history chart; when you see one, go check whether that path actually exists inside the container.
- `containers.drift` (`onlyDb` / `onlyDocker` / `count`) is the reconciliation of "the DB ledger ↔ the Docker reality";
  when `count > 0`, look at the FDE lifecycle first and do not start by doubting the sampler.
- The points on the chart are bucketed values: `cpuAvg`/`cpuMax` are the within-bucket average and peak, `samples` is how many raw rows that bucket aggregated.
  A bucket holding a single point has to state its granularity on the page, otherwise "a CPU peak of 99% somewhere in 30 days" reads as continuous high load.
  The `memAvailable` / `memCached` / `swapUsed` / `load1` added by #814 are **likewise within-bucket averages**; the disk curves aggregate by
  "bucket × device" (one line per disk, the same window and the same bucket width), while those `latest.diskUnreadable[]` paths **are not written to the database**,
  so they **never appear in the chart** — they only show up in that one card slot (drawing a disk whose byte counts cannot be read into the history chart would only add a fake line pinned to the bottom).

## 5. What has to change to add a disk (two steps, **in the same change**)

### Who the disk row actually reports

- **One file system = one row** (the dedup key is the three numbers `statfs` returns: `total/used/avail`), not "one device = one row":
  inside the container `/` is `overlay`, while a bind-mounted host directory reports `/dev/nvme0n1p2` — those are **the same file system**
  (all three numbers identical), and deduplicating by device name would produce two disk rows carrying the same numbers.
- **The device name / type are taken preferentially from the real block-device entry**, and `path` takes the shortest one. So with only `/` configured by default, the panel honestly writes
  `overlay` / `overlay` (that is the container's view, not missing data); once the host directory is also mounted in and added to
  `SYSTEM_METRICS_DISK_PATHS`, that very row **upgrades itself** to `/dev/nvme0n1p2` + `ext4`.
- Want the real device name ⇒ add a host-directory mount as in §5 below (and that is the only means: the container cannot see the host's mount table).

### How the container row counts FDEs

**Judged only by the `station.managed=true` label**; the name prefix `fde-` does not count. A real-machine counterexample: another project's container on the host is called
`otherproj-db`, and counting by prefix would display `DB 6 台 ↔ Docker 8 台` (the emitted zh drift line, whose English label reads "Reconcile: DB {db} ↔ Docker {docker}") and name a container that does not exist in the ledger at all.
Conversely, an FDE that lost its label appears in the form `只在 DB 里` (the emitted zh label; the English label reads "only in DB: {names}") — which is exactly the signal you want to see.

The container cannot see the host's mount table, so the only paths it can `statfs` are "paths that really exist inside the container". Hence adding a disk always means **changing both places together**:

```yaml
# deploy/docker-compose.yml → station-portal
    volumes:
      # ① mount the host directory into the portal container read-only (ro is a hard requirement: sampling only reads, no write permission is granted)
      - /srv/data:/srv/data:ro
    environment:
      # ② in that same change, add the in-container path to the list
      SYSTEM_METRICS_DISK_PATHS: "/,/srv/data"
```

Then recreate the portal container. Missing either step produces a different symptom, and both are easy to recognise:

| Only did | Symptom |
|---|---|
| only ① (mounted but not in env) | the panel has no such row — it was never measured at all |
| only ② (in env but not mounted) | it shows up in `latest.diskUnreadable[]` (the `reason` is usually `ENOENT`), and the chart has no line for it |

When several paths on the same disk are bind-mounted, **only one row appears** (deduplicated by device, `path` takes the shortest one): that is deliberate —
the `statfs` result of one and the same file system is identical, and keying by path would give you "three rows of an identical 937G".

## 6. Boundaries (what this page must not be read as)

- **A disk that is not mounted into the portal container never shows up by itself**. Adding a disk is an ops action (§5), not automatic discovery.
- The panel only declares `已监控 N 个文件系统` (the emitted zh label; the English label reads "{count} file system(s) monitored (deduplicated by device: one physical disk = one row)"), and **does not claim "all disks on the host"**. The authoritative source of N is the number of rows in `latest.disk[]`
  (the number of file systems after deduplication by device), not how many entries env lists: the ones that are configured yet unmeasurable show up in
  `latest.diskUnreadable[]` and are not counted into N.
- Only **raw points** are stored, there is no hourly rollup layer: history beyond 30 days lies outside the retention window, and what cannot be queried simply cannot be queried (anything longer means changing
  `SYSTEM_METRICS_RETENTION_DAYS`, see the re-evaluation criteria in §7).
- Sampling is read-only: zero new mounts, zero security-surface changes; the Docker side only uses `/containers/json`, which is already on the whitelist;
  `stats` (1.02s per container) and `/system/df` (15s) are **not touched** — they would lift the cost of one tick from milliseconds to seconds.
- Migration `0044` has been applied; `docs/data/schema.sql` is a frozen artifact (the baseline is not written back with increments).

## 7. Why not Prometheus / Grafana (and when to talk about it again)

What this iteration wanted is "one page in the admin console where you can see whether the host is busy", with a cost ceiling of "zero new containers, zero new mounts, zero new ports, zero new security surface".
A Prometheus + Grafana solution would add a collector and two resident services, open a query surface, and open new read methods outside the Docker whitelist,
while the problems it solves (long-term history, multi-host aggregation, alert routing) do not exist today at all: one host, 30 days is enough, and alerts still ride the platform's own notification chain.

**Re-evaluation criteria (if any one is hit, come and talk; if none is hit, do not switch early)**:

1. **You need history of > 30 days** (for instance to answer "on which day last month did it start getting slow") — this design is a rolling window with a fixed retention period,
   pulling `SYSTEM_METRICS_RETENTION_DAYS` up to 365 only relieves it, at the cost of 12× the rows and full-table-scan style queries;
2. **You need multi-host aggregation** (one platform managing several hosts) — this design's readings are bound 1:1 to a host (an in-process sampler + a single database),
   there is no host dimension, and comparing across hosts means a person opening two pages;
3. **You need alerting** (thresholds, silences, escalation, on-call routing) — this design has readings only, with no judgement and no push at all.
