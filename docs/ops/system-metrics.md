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

## 5. 加一块盘要改哪里（两步，**同一次改动**）

### 磁盘那一行到底报的是谁

- **一个文件系统 = 一行**（去重键是 `statfs` 的 `total/used/avail` 三个数），不是「一个设备 = 一行」：
  容器里 `/` 是 `overlay`，而 bind 进来的宿主目录报 `/dev/nvme0n1p2` —— 它们是**同一个文件系统**
  （三个数一模一样），按设备名去重会出两行同数的盘。
- **设备名/类型优先取真实块设备那一条**，`path` 取最短那条。所以默认只配 `/` 时，面板会诚实地写
  `overlay` / `overlay`（这是容器视图，不是数据缺失）；一旦把宿主目录也挂进来并加进
  `SYSTEM_METRICS_DISK_PATHS`，同一行会**自动升级**成 `/dev/nvme0n1p2` + `ext4`。
- 想要真实设备名 ⇒ 按下面 §5 加一条宿主目录挂载（这也是唯一手段：容器看不到宿主挂载表）。

### 容器那一行怎么数 FDE

**只按 `station.managed=true` 标签**判定，名字前缀 `fde-` 不算数。真机反例：宿主上另一个项目的容器叫
`otherproj-db`，按前缀算会显示「DB 6 台 ↔ Docker 8 台」并点名一台根本不存在于台账的容器。
反过来说，一台丢了标签的 FDE 会以「只在 DB 里」的形态出现 —— 那正是要看见的信号。

容器看不见宿主的挂载表，能 `statfs` 的只有「容器内真实存在的路径」。所以加盘永远是**两处一起改**：

```yaml
# deploy/docker-compose.yml → station-portal
    volumes:
      # ① 把宿主目录只读挂进 portal 容器（ro 是硬要求：采样只读，不许给写权限）
      - /srv/data:/srv/data:ro
    environment:
      # ② 同一次改动里把容器内路径加进列表
      SYSTEM_METRICS_DISK_PATHS: "/,/srv/data"
```

然后重建 portal 容器。漏掉任何一步的症状不同，都好认：

| 只做了 | 症状 |
|---|---|
| 只有 ①（挂了但没进 env） | 面板里没有这一行——它压根没被测 |
| 只有 ②（进了 env 但没挂） | `latest.diskUnreadable[]` 里出现它（`reason` 一般是 `ENOENT`），曲线里没有它 |

同一块盘上 bind 了多个路径时**只会出一行**（按设备去重，`path` 取最短那个）：这是刻意的——
同一个文件系统的 `statfs` 结果完全相同，按路径当键会出现「三行一模一样的 937G」。

## 6. 边界（这页不许被读成什么）

- **未挂进 portal 容器的盘不会自动出现**。加盘是运维动作（§5），不是自动发现。
- 面板只声明「**已监控 N 个文件系统**」，**不声称「宿主全部磁盘」**。N 的权威来源是 `latest.disk[]` 的行数
  （已按设备去重后的文件系统个数），而不是 env 里写了多少条：配了但测不到的那些在
  `latest.diskUnreadable[]` 里露面，不计进 N。
- 只存**原始点**，没有小时汇总层：30 天以外的历史在保留期之外，查不到就是查不到（要更长得改
  `SYSTEM_METRICS_RETENTION_DAYS`，见 §7 的复评判据）。
- 采样只读，零新挂载、零安全面改动：Docker 侧只用已在白名单里的 `/containers/json`；
  `stats`（1.02s/个）与 `/system/df`（15s）**不碰**——它们会把一拍的成本从毫秒级抬到秒级。
- 迁移 `0044` 已应用；`docs/data/schema.sql` 是冻结件（baseline 不回写增量）。

## 7. 为什么不用 Prometheus / Grafana（以及什么时候再谈）

本期要的是「管理台里有一页能看见宿主忙不忙」，代价上限是「零新容器、零新挂载、零新端口、零新安全面」。
Prometheus + Grafana 的方案要新增采集器与两个常驻服务、要开一条查询面、要在 Docker 白名单外开新读法，
而它要解决的问题（长期历史、多机聚合、告警路由）今天一个都不存在：单机、30 天足够、告警仍走平台自己的通知链。

**复评判据（命中任一条就来谈，没命中就别提前换）**：

1. **需要 > 30 天的历史**（例如要回答「上个月哪天开始变慢」）——本方案是固定保留期的滚动窗口，
   把 `SYSTEM_METRICS_RETENTION_DAYS` 拉到 365 只是缓解，代价是 12 倍的行数与全表扫式查询；
2. **需要多机聚合**（一个平台管多台宿主）——本方案的读数与宿主是 1:1 绑死的（进程内采样器 + 单库），
   没有 host 维度，跨机对比只能靠人开两个页面；
3. **需要告警**（阈值、静默、升级、值班路由）——本方案只有读数，没有任何判定与推送。
