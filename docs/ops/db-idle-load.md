# Idle DB load: the measurement method and the current measured baseline (#506 / #520)

> **Language:** English · [简体中文](db-idle-load.zh.md)

> **This page answers exactly two questions**: ① how to **measure** "who is actually hitting the database while the platform
> idles"; ② what the numbers measured right now are. The acceptance-criteria wording lives in GitHub issues #506 / #520; this page does not repeat it.

## 1. The measurement method (reproducible, read-only)

```bash
# psql lives inside the DB container and is not installed on the host: you can only go into the container (shared dev stack, read-only throughout, never restart or recreate any container)
docker exec station-db psql -U station -d station -At -F'|' -c \
  'SELECT COALESCE(SUM(xact_commit),0), COALESCE(SUM(xact_rollback),0) FROM pg_stat_database'
```

- **Which field to read**: `pg_stat_database.xact_commit` (summed over all databases). It is a **counter**, so you must take
  **the difference of two samples ÷ the window in seconds** and cannot read the absolute value directly (it accumulates since postmaster start, and the last restart point is unknown).
- **Window length**: 30s and up. In windows under 10s the `xact_commit` difference is only about a hundred, and jitter can flip the conclusion.
- **Preconditions**: no browser, no run in progress. ⚠ But `station-db` is the **shared dev database** — the FDE containers
  that were attached to the stack at the time kept sending internal API heartbeats and long-polling claim, and that part
  **is not counted as noise and cannot be stopped either** (stopping = restarting a container = affecting other sessions), so every reading in this page is "**platform idle**", not "the database is completely spinning empty".
- **Also read the per-table scans**: `seq_scan` / `idx_scan` / `n_tup_ins+upd+del` from `pg_stat_user_tables`, again as differences.
  Transaction counts alone lie: one `UPDATE ... FROM users JOIN fde_networks` is 1 transaction and 3 table scans.

### 1.1 Approaches that were tried and are **unusable** (do not run them again)

| Approach | Result |
|---|---|
| `pg_stat_activity` client-side polling samples | 100 samples / 20s caught only **2** in-flight statements |
| **server-side** sampling with `pg_stat_get_activity` / `pg_stat_activity` inside a `DO` block (4ms × 7500 rounds; 0.5ms × 40000 rounds) | **0 hits**. These statements are shorter than a millisecond, so sampling never catches them ⇒ to attribute by statement text you can only install `pg_stat_statements` (needs changing `shared_preload_libraries` = restart the DB, not allowed in this ticket) |

So **attribution = "statements per tick (counted with a fake pool in a unit test)" × "ticks/second (the cadence measured live)", cross-validated
against the per-table scan deltas**; it does not come from catching statements. The two sampling readings above were measured live on 2026-11-16.

## 2. Current measured baseline (before the #520 change, 2026-11-16 01:19–01:40, real dev database)

Three independent windows with the same method:

| Window | `xact_commit` rate |
|---|---|
| 30.29s | **11.23 /s** |
| 30.29s | **12.02 /s** |
| 32.28s | **11.74 /s** |

Compared with the post-#506 reading in the issue, 13.2 /s (2026-11-15 00:2x) — **same order of magnitude, so this ticket takes ~12 /s as its starting point**.

The three above are all 30s windows. A **long window of 300.28s** was added afterwards (02:40–02:45, idle): **11.34 transactions/second**,
exactly consistent with the three short windows ⇒ the baseline this ticket uses is not an accidental window. **But note**: the `station-portal`
container was running **old code**, so that 11.34 is a "**before this ticket**" number and **not** the reading after this ticket's change (passing it off as the after-reading would be a lie).

Per-table deltas over a 30s window (same window, `seq`/`idx` = number of seq_scan / idx_scan, `writes` = ins+upd+del rate):

| Table | seq | idx | writes/s | Attribution (§3) |
|---|---|---|---|---|
| `containers` | **107** | 0 | **1.32** | provisioner (reconcile issues two unconditional UPDATEs per FDE) |
| `users` | 34 | **99** | 0 | provisioner `readFdeDesired` + agentd heartbeat |
| `fde_networks` | 45 | 18 | 0 | provisioner (re-read inside the lock + desired-state JOIN) |
| `fde_llm_bindings` | 11 | 3 | 0 | agentd heartbeat (`getFdeLlmHeartbeatModels`) |
| `materialize_revisions` / `materialize_outbox` | 15 / 30 | 60 / 33 | 0 | materializer (already backed off in #506, 2s ceiling) |
| `route_outbox` / `route_revisions` | 0 / 15 | 63 / 0 | 0 | routes (already backed off in #506, 2s ceiling) |
| `run_queue` / `runs` | 0 | 44 / 54 | 0 | agentd long-polling claim (the reaper only accounts for 2/tick·15s, see §3) |
| `chat_sessions` | 0 | **26** | 0 | **not one of these 7 loops** (§4) |
| `port_observations` | 20 | 0 | 0 | the wholesale listeners replacement of the agentd heartbeat |
| `fde_onboarding` / `fde_offboarding` | 6 / 6 | 12 / 0 | 0 | the idle claims of the two queue loops |

## 3. Attribution: statements per tick × tick frequency (not an estimate — the statement counts were counted)

"How many statements per tick" was counted by running the real functions once with a **fake pool** (`runRoutesOnce` / `reconcileOnce` / `reapExpiredRuns` …),
and the tick frequency is a code constant; multiply the two and compare the order of magnitude with the table-scan deltas in §2:

| Loop | statements/tick (when idle, [measured]) | tick frequency before | before ≈ statements/s | **after this ticket** | after ≈ statements/s |
|---|---|---|---|---|---|
| provisioner | **32** (steady state with 6 FDEs; with 1 FDE it is 7 ⇒ 5 statements per FDE + two `readFdeDesired` per tick) | 1/5s | **6.4** | idle backoff to 15s | **2.1** |
| onboarding | **3** (`BEGIN` + `SELECT … FOR UPDATE SKIP LOCKED` + `COMMIT`) | 1/5s | 0.6 | idle backoff to 30s | 0.1 |
| offboarding | **3** (same as above, plus a workspace sweep once per hour) | 1/5s | 0.6 | idle backoff to 30s | 0.1 |
| reaper | **1** (`SELECT … FROM run_queue JOIN runs WHERE lease expired`; with 0 expired leases it is still 1 statement) | 1/15s | 0.07 | **does not back off** (timed semantics) | 0.07 |
| drift monitor | reads one desired state + three files on disk | 1/60s | ≪0.1 | **does not back off** (timed semantics) | same as the left |
| routes (#506) | **4** | 1/2s | 2.0 | untouched by this ticket | 2.0 |
| materializer (#506) | **4** | 1/2s | 2.0 | untouched by this ticket | 2.0 |

**Conclusion 1 (this ticket's share)**: the three backed-off loops go from 7.6 → 2.3 statements/second in total, saving about **5 statements/second**,
which matches the [measured] shares of the three tables `containers` / `users` / `fde_networks` (the cross-validation holds).

**Conclusion 2 (criterion 1's <3/s is unreachable in this ticket, and that is not an omission)**: the two #506 outbox loops, which this ticket
neither touched nor may touch, have an idle floor of **2s × 4 statements × 2 loops = 4 statements/second** — already above 3/s on their own;
then the HTTP-side share from §4 is added on top. To really get below 3/s you must **raise
`ROUTE_IDLE_BACKOFF_MAX_MS` / `MATERIALIZE_IDLE_BACKOFF_MAX_MS` (default 2000)** or make the outbox event-driven (`LISTEN/NOTIFY`) — that is a change of #506's criteria, needs a separate decision, and should not be slipped in as a side effect of #520.

## 4. `chat_sessions` 0.9/秒 的归因（工单要求现查）

**结论：不是 `cli.js` 起的这 7 个循环里的任何一个。** 排除方式是把 7 个循环的**空闲路径 SQL 逐条点名**：

| 循环 | 空闲一拍实际跑的语句 | 碰 `chat_sessions` 吗 |
|---|---|---|
| provisioner | `readFdeDesired`（`users`/`fde_networks`/`containers`）+ 每 FDE 锁内重读 `fde_networks` + 两条 `containers` UPDATE | ❌（本模块唯一的 `chat_sessions` 出现在 `deprovisionFde` 的两个事务里，不在对账路径） |
| onboarding / offboarding | `fde_onboarding` / `fde_offboarding` 的认领 SELECT + UPDATE | ❌（`offboarding.js` 里那条 `UPDATE runs … FROM chat_sessions` 在 `disable-user` 步骤里，只有**真在销号**时才跑） |
| reaper | `run_queue JOIN runs`（§3 实测 1 条） | ❌（合成 `run_end` 才碰会话，那要有到期租约） |
| routes / materializer | `*_outbox` 认领 + `*_revisions` | ❌ |
| drift monitor | `readRouteDesiredState` + 三份文件 | ❌ |

剩下的候选只有 **internal/HTTP 侧**，按节拍能对上号的两个：

1. **agentd 长轮询 `claim`**（`runner/agentd.js` 的 `holdMs = 30000`）：`claimRun` 在等待前后各跑一次
   `tryClaim`，那条候选语句的 `FROM run_queue q2 JOIN runs r JOIN chat_sessions s WHERE s.user_id = $3`
   就是 `chat_sessions` 的 idx 扫——挂在栈上的每个 FDE 容器贡献 2 次 / 30s，同时也解释了
   `run_queue` 44 与 `runs` 54 这两项（reaper 自己每拍只有 1 条）。
2. **agentd 心跳**（`ERIX_HEARTBEAT_MS` 默认 15000）：每次心跳 1 条 `containers` UPDATE +
   `getFdeLlmHeartbeatModels`（`fde_llm_bindings`）+ listeners 整批替换（`port_observations`
   `SELECT`+`DELETE`）。这与实测的 `fde_llm_bindings` 0.46/秒、`port_observations` 0.66/秒 对得上。

**没做到的那一步**：把「0.86/秒」精确拆到 1 还是 2。本机没有可用的语句级计数（§1.1），
Traefik 访问日志与 portal 请求日志都不打，所以拿不到决定性读数——**这一格按「未精确拆分」交付**，
但「不是那 7 个循环」这一条是**逐条 SQL 排除**得出的，不是猜。
→ 后续若要收口：scratch 库装 `pg_stat_statements`（或给 claim 候选语句加一条 `application_name` 前缀），
再按 §1 的方法复测。

## 5. 部署后复测口径（判据 1 用它判）

```bash
# 1) 部署带 #520 的镜像（别在 dev 共享栈上直接判：那里的 portal 跑的是旧代码）
# 2) 静置 ≥ 90s（让三个循环爬到退避上限：30s/30s/15s 的最长的那个）
# 3) 跑 §1 的 SQL，30s 窗口
# 4) 想做对照（旧固定节拍 vs 退避）：先看 §6 —— 旋钮不登进 compose 就配不动
```

期望值与本单的算术一致，**不要期望 <3/秒**：

| 指标 | #506 后（本文基线） | #520 部署后期望 | 判据 1 的 <3/秒 |
|---|---|---|---|
| `containers` seq 扫 | 3.5/秒 | **≈ 0.2/秒**（15s 一拍 × 14 次/拍 ⇒ 每拍开销没变，拍少了） | — |
| `fde_onboarding` / `fde_offboarding` 扫 | 0.59 / 0.20/秒 | **≈ 0.10 / 0.10/秒** | — |
| `xact_commit` | 11.2–12.0/秒 | **≈ 6–7/秒** | **不达标**（地板见 §3 结论 2） |

## 6. 三根旋钮「登记才生效」（PR #552 审计 LOW-1 / LOW-2 的返工）

`deploy/docker-compose.yml` 里 `station-portal` 的 `environment` 是**显式列表、无 `env_file`**（该文件
`FILE_UPLOAD_MAX_BYTES` 那条注释自己就写着这个行为）。⇒ 任何新旋钮只要没写进那张列表，运维在
`deploy/.env` 里写它**完全不生效、也不报错**（症状长得像「配了没用」/「运维不会配」）。
#520 的三根一开始就漏了这个形状（LOW-1），现已登记：

| 旋钮 | 代码缺省 | compose 插值缺省 | 生效面 |
|---|---|---|---|
| `ONBOARDING_IDLE_BACKOFF_MAX_MS` | 30000 | `${ONBOARDING_IDLE_BACKOFF_MAX_MS:-30000}` | 可配到共享上限 `MAX_BACKOFF_MS_SAFE=60000` |
| `OFFBOARDING_IDLE_BACKOFF_MAX_MS` | 30000 | `${OFFBOARDING_IDLE_BACKOFF_MAX_MS:-30000}` | 同上 |
| `PROVISIONER_IDLE_BACKOFF_MAX_MS` | **15000（硬上限）** | `${PROVISIONER_IDLE_BACKOFF_MAX_MS:-15000}` | 写 >15000 ⇒ **钳到 15000** + warn 点名旋钮（LOW-2）|

三腿一致性（compose 插值缺省 == 代码缺省常量 == **循环真正生效的封顶值**）由
`portal/test/deploy-env-idle-backoff.test.js` 机器钉住（先例：#472 / #270 / #450）。值口径：只认严格正整数，
`1e4` / `10000abc` / 负数 ⇒ warn 并回落缺省（不静默采用）。**逃生口**：三根都配 `5000` ⇒ 回到 #520 之前的
固定 5s 节拍（现在配得动了）。

⚠ **同一族病的已知遗留（#520 没动，跨单）**：#506 的
`ROUTE_IDLE_BACKOFF_MAX_MS` / `ROUTE_ORPHAN_RECOVERY_INTERVAL_MS` /
`MATERIALIZE_IDLE_BACKOFF_MAX_MS` / `MATERIALIZE_ORPHAN_RECOVERY_INTERVAL_MS` **至今不在** compose 的
`station-portal.environment` 里（四条 `grep -c` 全 0）⇒ 在任何标准部署上它们同样是空气。
修法与本节同形：四行插值 + 把它们加进同一条三腿判据。

## 7. offboarding 的 1h 工作区清理：阈值不变，**节拍会晚**（LOW-3 的准口径）

它不是独立定时器，而是**销号循环里每拍检查一次**的时间门（`now() - lastSweepAt >= SWEEP_INTERVAL_MS`）。
所以 #520 把空闲拍退到 30s 之后，三种说法只有一种对：

| 说法 | 对不对 |
|---|---|
| 「1h 阈值变了」 | ❌ 阈值一个字节没改（`SWEEP_INTERVAL_MS = 60 * 60 * 1000`）|
| 「会被空闲退避饿死」 | ❌ 闸门与「有没有活」解耦；改成「有活才扫」才会饿死（一个已全部处理完的平台永不扫）|
| 「完全不影响日程」 | ❌ 检查频率就是它的节拍上限 ⇒ 典型晚 ~max/2（默认 ≈ 15s），**最坏晚一整个空闲拍 ≤ max（默认 30s）** |

对 1h 粒度是噪声；但 `OFFBOARDING_IDLE_BACKOFF_MAX_MS=3600000` 那种配法会把清理拖到最坏晚 1h，
那已经是拿旋钮改业务语义。判据：用例 C1（假时钟；不拿墙钟当判据 —— #531）。
复测时要卡「清理是否按时」，请直看 portal 日志里 sweep 那一行的时间戳，别拿 30s 窗口反推。
