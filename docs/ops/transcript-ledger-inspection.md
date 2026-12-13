# Session-ledger inspection and the data-repair rules (`transcript_rounds`)

> **Language:** English · [简体中文](transcript-ledger-inspection.zh.md)

> **Dated snapshot.** This page records what was observed on 2026-10-24, with dated addenda through 2026-11-13
> (versions, image digests and test counts are values of those days). It is not current truth —
> start at [`docs/README.md`](../README.md) instead.
> The still-usable method and criteria are summarized in [`docs/ops/ledger-brick-inspection.md`](ledger-brick-inspection.md).

> **⚠ A version-bound snapshot interleaved with living criteria**: this text is anchored to the write-side shape of erix-agent **0.23.x** (read the current pin live from `package.json`; it has not been 0.23.x for a long time);
> the verdicts of the kind "the in-site projection has been un-chained, the engine's resume still needs the data repaired" **belong to the historical snapshot** and are not guaranteed to still hold.
> **What is still usable is the method and the criteria**: the read-only inspection SQL for chained `partOf` (expected 0), the replayable idempotent UPDATE that unwinds a chain to its head recursively, and the backup / rehearsal / rollback and re-verification order.
> For the **current state of sessions and transcripts** read [`../design/conversation-state.md`](../design/conversation-state.md) (the per-stage state lives only in that one table of that page).

> Applies to erix-agent **0.23.x** (the "one message, one row written" write side). Ownership: erix-station **#341** / upstream **erix-agent #415**.
> §6 is the third shape (the **write-side** 1 MiB overflow, #371 / #375 / erix-agent #460); its criteria are completely different from the first two kinds: **measure bytes**, do not inspect shapes.
> This text covers only the rules for **reading** (inspection SQL) and for **repairing data** (a replayable UPDATE); **this text contains no SQL that was executed during this delivery**.

---

## 0. Why this page exists

From 0.23.0 on, a turn's text is no longer written on the turn record; instead **one row lands as soon as one message takes shape**, `kind: "message"`
(`dedupKey = <key>:msg:<round>:<seq>`, `seq` counting up from 0 inside the turn). The several `tool_result`s of one turn should be
several content blocks of **one and the same** user message; now each writes its own row and uses `partOf` to state "which logical message I am a piece of".

The write side (`erix-agent/src/loop/orchestrator.js`) appends the pieces in **overwrite** style:

```js
// every piece appended overwrites once more ⇒ from the 3rd parallel tool call on, partOf points at **the previous piece row**
const persistedRowKey = await appendMessageRowToTranscript(
  { role: "user", content: [toolResult] },
  round,
  toolResultRowKey === undefined ? {} : { partOf: toolResultRowKey },
);
if (persistedRowKey !== undefined) toolResultRowKey = persistedRowKey;
```

So the ledger ends up with a **chained** `partOf`: `msg:1:3 → msg:1:2 → msg:1:1` (instead of all of them pointing at `msg:1:1`).

**The consequences cut two ways**:

| Side | Current state |
|---|---|
| the in-site display projection (`portal/src/session-view.js#projectSessionMessages`) | **un-chained since #341** (`portal/src/transcript-fold.js#planFold` lets a piece row register its own key as well) ⇒ folds back into 1 aggregated `tool_result`, the same shape as 0.22 |
| **the engine's resume** (`foldLedgerMessages` + `validateMessages`) | **still breaks**: upstream `foldMessageRows` / `foldLedgerMessages` only understand **one hop**, so from the 2nd piece of a chain on the target is not found ⇒ one aggregated `tool_result` is split into several user messages ⇒ `invalid_messages`, the session is stuck permanently. ⚠ **"this site cannot fix it, only the data can be repaired" was voided on 2026-10-24**: this site's `transcript-fold.js` is a **superset** of the upstream read side (it unwinds chains too); the only thing missing was wiring it into the **engine-facing** `store.load()` ⇒ **#351 has implemented it** (`runner/lib/store.js#load` + `runner/lib/transcript-fold.js`): once wired, both kinds become immune on the engine side at once, and existing rows heal on the read side |

> **⚠ Rule correction (2026-10-24, #351)**: the old sentence "the engine's resume side cannot be fixed here, only the data can be repaired (waiting for upstream #415)" **is voided**.
> On the same chained `partOf` fixture, [measured]: upstream `foldMessageRows` **FAIL** (`tool_result ids do not match…`, the user message split into 2),
> this site's `transcript-fold` **OK** (1 message) ⇒ this site's fold is a **superset** of the upstream read side. The engine's resume reads through `store.load()`,
> and this site's `runner/lib/store.js` passes the portal's raw rows straight through ⇒ **the engine never went through any folding**.
> Contract basis: `host-consumer-contract.md:2405-2409` (`foldMessageRows` is called by the built-in store's `load()`) and `:2442` (a host must read the ledger through `load()`);
> the `seq` seeding in `src/loop/resume-manager.js:239-241` was already designed for the output of a **post-fold** `load()`.
> The fix landed in #351 (`runner/lib/store.js#load` wires the fold); the data repair of §2 is since then a fallback, and already-bricked sessions heal on the read side. The upstream twin issue is [#458](https://github.com/ErixWong/erix-agent/issues/458).

> ⚠ Another boundary that is [measured] (do not take it as evidence of "not broken"): the in-site projection shows **no symptom** for a chained `partOf` ——
> upstream `src/display/projection.js#toolResultsOf(messages)` scans every message of the whole record and builds a Map by
> `tool_use_id`, so the `tool_result` inside that split-off user message still pairs up. So **"the page looks normal"
> does not mean the ledger is un-chained**; the judgement can only rest on the inspection SQL below.

---

## 1. Inspection (read-only)

### 1.1 Count: how many rows have "the row their `partOf` points at also carries `partOf`"

```sql
SELECT count(*) AS chained_partof_rows
  FROM transcript_rounds a
 WHERE a.record ? 'partOf'
   AND EXISTS (SELECT 1 FROM transcript_rounds b
               WHERE b.transcript_key = a.transcript_key
                 AND b.record->>'dedupKey' = a.record->>'partOf'
                 AND b.record ? 'partOf');
```

**Expected value: `0`.**
`> 0` ⇒ these sessions **break in the engine-side resume** (`invalid_messages`). The in-site projection has been able to unwind chains since #341 (after a refresh the text and the tool
lines all look normal), but **the engine's resume still needs the data repaired** (§2).

### 1.2 Locate: which sessions, which turns

```sql
SELECT a.transcript_key,
       a.round,
       a.record->>'dedupKey' AS dedup_key,
       a.record->>'partOf'   AS part_of,
       a.append_seq,
       a.created_at
  FROM transcript_rounds a
 WHERE a.record ? 'partOf'
   AND EXISTS (SELECT 1 FROM transcript_rounds b
               WHERE b.transcript_key = a.transcript_key
                 AND b.record->>'dedupKey' = a.record->>'partOf'
                 AND b.record ? 'partOf')
 ORDER BY a.transcript_key, a.round, a.append_seq;
```

Aggregated per session (for the "blast radius"; `transcript_key` is the text form of the session id, see migration `0015`):

```sql
SELECT a.transcript_key,
       count(*)      AS chained_rows,
       min(a.round)  AS first_round,
       max(a.round)  AS last_round,
       max(a.created_at) AS last_seen
  FROM transcript_rounds a
 WHERE a.record ? 'partOf'
   AND EXISTS (SELECT 1 FROM transcript_rounds b
               WHERE b.transcript_key = a.transcript_key
                 AND b.record->>'dedupKey' = a.record->>'partOf'
                 AND b.record ? 'partOf')
 GROUP BY a.transcript_key
 ORDER BY chained_rows DESC;
```

要人话（会话标题 / 归属 FDE）就再 join 一次（`transcript_key` 是 text，`chat_sessions.id` 是 uuid）：

```sql
SELECT s.id AS session_id, s.title, s.user_id, agg.chained_rows, agg.first_round, agg.last_round
  FROM (/* the per-session aggregation above */) agg
  LEFT JOIN chat_sessions s ON s.id::text = agg.transcript_key
 ORDER BY agg.chained_rows DESC;
```

### 1.3 Single-turn shape self-check (re-verify after a repair / sample what "one aggregated message" looks like)

```sql
-- how many piece rows this turn has and what their partOf points at (after a repair they should all point at the **same** first piece's dedupKey)
SELECT a.round,
       a.record->>'dedupKey' AS dedup_key,
       a.record->>'partOf'   AS part_of
  FROM transcript_rounds a
 WHERE a.transcript_key = $1
   AND a.record ? 'partOf'
 ORDER BY a.round, a.append_seq;
```

---

## 2. The data-repair rules (recursively unwind each chain to its head)

> **Positioning (2026-10-24)**: this section is a **fallback measure** (it only treats the chained `partOf` kind). The fold wiring of #351 has landed ⇒ new sessions no longer need a data repair,
> and already-bricked sessions heal on the read side; before that this was the only repair usable on the engine side. See §5 for the data repair run on the real machine today.

**There is only one thing to change**: set every **piece row**'s `record.partOf` to the `dedupKey` of the **chain head**
(= that turn's first piece row, the one that carries no `partOf` of its own). Once changed, the chain degrades to "one hop", and upstream `foldMessageRows` /
`foldLedgerMessages` can fold it back into a single aggregated message immediately. **No row added, no row deleted, the `messages` derived column untouched, zero DDL.**

### 2.0 Do these three things first (the order cannot change)

1. **Backup** (an in-place snapshot; snapshot only the rows carrying `partOf`, which is enough to roll back):
   ```sql
   CREATE TABLE transcript_rounds_partof_backup_20261023 AS
   SELECT id, transcript_key, round, record
     FROM transcript_rounds
    WHERE record ? 'partOf';
   ```
2. **Rehearse it once on a scratch database** (`createdb station_rehearsal` → `psql -f docs/data/schema.sql` + `deploy/migrations/*`
   or `pg_dump | pg_restore` a copy straight from the backup database), and confirm that the `SELECT` of §2.1 and the `UPDATE` of §2.2 agree on the row count and that a
   second `UPDATE` affects **0 rows**.
3. **Read the diff before touching anything**: §2.1 is the read-only version of the same logic, and its output is exactly "which row changes from which key to which key".

> This text **executes no SQL against any real database as part of this delivery** (the dev database is managed by the main agent).

### 2.1 Rehearsal (read-only): the target values after unwinding

```sql
WITH RECURSIVE hop AS (
  -- start: every piece row that carries partOf
  SELECT a.id            AS start_id,
         a.transcript_key,
         a.record->>'partOf' AS target_key,
         1               AS depth
    FROM transcript_rounds a
   WHERE a.record ? 'partOf'
  UNION ALL
  -- walk down one hop at a time: if the target row itself still carries partOf ⇒ keep following its partOf
  SELECT hop.start_id,
         hop.transcript_key,
         b.record->>'partOf',
         hop.depth + 1
    FROM hop
    JOIN transcript_rounds b
      ON b.transcript_key = hop.transcript_key
     AND b.record->>'dedupKey' = hop.target_key
   WHERE b.record ? 'partOf'
     AND hop.depth < 32          -- loop guard (the longest real chain = the number of parallel tools in that turn, 32 is plenty)
),
resolved AS (
  SELECT DISTINCT ON (start_id)
         start_id,
         target_key AS head_key,   -- the last hop's target = the dedupKey of the chain head (the row that carries no partOf itself)
         depth
    FROM hop
   ORDER BY start_id, depth DESC
)
SELECT t.transcript_key,
       t.round,
       t.record->>'dedupKey' AS dedup_key,
       t.record->>'partOf'   AS part_of_now,
       r.head_key            AS part_of_after,
       r.depth               AS chain_depth
  FROM transcript_rounds t
  JOIN resolved r ON r.start_id = t.id
 WHERE t.record->>'partOf' IS DISTINCT FROM r.head_key
 ORDER BY t.transcript_key, t.round, t.append_seq;
```

**Idempotence, self-proving**: for a row that already points at the chain head, the last hop's `target_key` is exactly its current `partOf` ⇒ it gets
`IS DISTINCT FROM`-filtered out and never shows up in the result (a replay = 0 rows).

### 2.2 Repair the data (replayable, idempotent)

```sql
WITH RECURSIVE hop AS (
  SELECT a.id AS start_id, a.transcript_key, a.record->>'partOf' AS target_key, 1 AS depth
    FROM transcript_rounds a
   WHERE a.record ? 'partOf'
  UNION ALL
  SELECT hop.start_id, hop.transcript_key, b.record->>'partOf', hop.depth + 1
    FROM hop
    JOIN transcript_rounds b
      ON b.transcript_key = hop.transcript_key
     AND b.record->>'dedupKey' = hop.target_key
   WHERE b.record ? 'partOf'
     AND hop.depth < 32
),
resolved AS (
  SELECT DISTINCT ON (start_id) start_id, target_key AS head_key
    FROM hop
   ORDER BY start_id, depth DESC
)
UPDATE transcript_rounds t
   SET record = jsonb_set(t.record, '{partOf}', to_jsonb(r.head_key))
  FROM resolved r
 WHERE t.id = r.start_id
   AND t.record->>'partOf' IS DISTINCT FROM r.head_key;
```

Key points:

- **Only `record.partOf` changes** (a single-key `jsonb_set`); every other field inside record and the
  `messages` / `folded` / `folded_payload` derived columns do not move by a single byte.
- **Idempotent**: the second run reports `UPDATE 0`. It **cannot** break rows that are already correct, and it does not depend on how many times it runs.
- A **dangling `partOf`** (its target row is not in the hit set, e.g. a page boundary cut in the middle of a turn) **is left alone**: `hop` has only its depth-1 hop,
  so `head_key` is its original `partOf` ⇒ excluded by `IS DISTINCT FROM`.
- **`record->>'dedupKey'` is equivalent to the `dedup_key` column** (write-side derivation: `dedup_key = record.dedupKey ?? record.roundKey`;
  the partial unique index `(transcript_key, dedup_key)` of migration `0006` guarantees a single row per key). The inspection SQL keeps
  `record->>'dedupKey'` (consistent with §1, and it is also the criterion the engine's `foldMessageRows` uses).

### 2.3 Re-verification

1. Re-run §1.1 ⇒ **it must be `0`**.
2. Re-run §2.2 ⇒ **`UPDATE 0`** (the idempotence self-proof).
3. Spot-check §1.3: for some turn, every piece row's `part_of` equals the `dedupKey` of one and the same first piece.
4. On a real machine: send one message in a repaired session (which triggers resume reading the context) ⇒ no more `invalid_messages`.
   **A run that already failed with `invalid_messages` must be sent again** (the data repair fixes only the ledger; it does not re-run anything on its own).

### 2.4 Rollback

```sql
UPDATE transcript_rounds t
   SET record = b.record
  FROM transcript_rounds_partof_backup_20261023 b
 WHERE t.id = b.id;
```

⚠ The rollback **overwrites the whole record**, and it is only safe if nothing else has written those rows since the backup (on a rehearsal database it does not matter; on a real database
first confirm that no new rows have grown past `created_at`/`append_seq`). Once the rollback is done, `DROP TABLE` the backup table — do not keep it around as a second source of truth.

---

## 3. Things not to do

- **Do not** run any write statement during the inspection stage (§1 of this text is entirely read-only).
- **Do not** add a migration file or change `docs/data/schema.sql`: this data repair is an **operations action**, not a schema change (zero DDL).
- **Do not** casually "rewrite the whole record" or "merge the piece rows into one row": that breaks the idempotence of `dedup_key` and the order that `append_seq` preserves,
  while re-pointing `partOf` at the chain head is already enough for the read side to fold back into one aggregated message.
- **Do not** treat "the page looks normal" as evidence that the ledger is fine (the boundary note in §0).

---

## 4. The relation to the code side (who owns what)

| Step | Owner | Status |
|---|---|---|
| the write side writes `partOf` as a chain | erix-agent (`orchestrator.js`) | the 0.23.x status quo |
| the read-side fold only understands one hop | erix-agent (`store/message-rows.js#foldMessageRows` / `#foldLedgerMessages`) | upstream **#415**, not fixed |
| the in-site display projection unwinds chains | erix-station (`portal/src/transcript-fold.js#planFold`, a **temporary gate**) | **#341 delivered**; the gate comes off once upstream lands and the pin is raised (the source-level sentinel turns red to remind you) |
| **unwinding chains on the engine's resume surface** | erix-station (the same fold wired into `runner/lib/store.js#load`, after the agentd cursor aggregation) | **#351 delivered**: both bricked shapes are immune on the engine side at once, and existing sessions heal on the read side (no data repair needed) |
| ledger data repair for the engine's resume | operations (§2 of this text) | after every upgrade / inspection, judge by §1 and repair by §2 |

---

## 5. 第二种砖化形状：`:input:` 行插队（2026-10-24 真机记录，#351）

**§1 的巡检 SQL 测不到这一类**（当天全库链式 `partOf` = **0 行**，手册判「干净」的会话照样砖了 4 个 run）。

真因不是链：被**手动停止**那一轮的 `tool_result` 要到**下一次 run resume** 才补落盘，而宿主 `:input:` 行是发消息**当场**写的（#162 顺序红线）⇒ 同一轮内 `append_seq` 顺序反了，`tool_use` 与它的结果之间夹了一条 user text：

```text
1122  msg:28:0                assistant + tool_use#…964e9a6c
1123  input:092e8586-…        user text（发消息时预写）       ← 插在中队
1124  msg:28:1                user tool_result → …964e9a6c   ← resume 时才补落盘
1125  engine:round:28:resume  崩溃轮载体行（messages: []）
```

上游 `host-consumer-contract.md:2432-2437` **逐字**描述的就是这个形状，并说它「由折叠消化」——前提是宿主 `load()` 做了折叠（§0 更正）。

### 5.1 新增巡检项（与 §1.1 并列，两条都要跑）

```sql
-- 被同轮引擎消息行「超车」的 :input: 行 = 会砖化的插队；期望 0 行
SELECT t.transcript_key, t.round, t.dedup_key, t.append_seq
  FROM transcript_rounds t
 WHERE t.dedup_key LIKE '%:input:%'
   AND EXISTS (SELECT 1 FROM transcript_rounds y
                WHERE y.transcript_key = t.transcript_key AND y.round = t.round
                  AND y.record ? 'seq' AND y.append_seq > t.append_seq);
```

> **两条谓词是一套，必须一起跑**（§1.1 查链、§5.1 查插队）——它们是同一类后果的两种形状。
> 清掉一种，另一种就会在下一次 resume 显形：2026-10-24 实测，`index 56`（插队）用 §5.2 清掉后同会话
> **成功跑了一轮**（rounds 37–43；其间 3 个并行工具调用又被上游写成链），**8 分钟**后下一次 resume 报
> `index 81`（链，只有 §2.2 能清）。⇒ **修一条 ≠ 这个会话干净**，修完必须两条谓词都归 0。
> 想一次性免疫两类：把折叠接到引擎面向的 `store.load()`（#351）；根治在上游 #415（别再写链）。

### 5.2 修数据（只动排序键；`record` 逐字节不变、零增删行、零 DDL、幂等）

`append_seq` 走 `nextval` ⇒ 后续新行仍排在被改行之后（**不要**手填一个中间值，会撞既有行）。

```sql
BEGIN;
CREATE TABLE IF NOT EXISTS transcript_rounds_input_seq_bak_20261024 (
  id uuid PRIMARY KEY, transcript_key text, round int, dedup_key text, append_seq bigint);
INSERT INTO transcript_rounds_input_seq_bak_20261024
SELECT t.id, t.transcript_key, t.round, t.dedup_key, t.append_seq FROM transcript_rounds t
 WHERE t.dedup_key LIKE '%:input:%'
   AND EXISTS (SELECT 1 FROM transcript_rounds y
                WHERE y.transcript_key = t.transcript_key AND y.round = t.round
                  AND y.record ? 'seq' AND y.append_seq > t.append_seq)
   AND NOT EXISTS (SELECT 1 FROM transcript_rounds_input_seq_bak_20261024 b WHERE b.id = t.id);

WITH need AS (
  SELECT t.id FROM transcript_rounds t
   WHERE t.dedup_key LIKE '%:input:%'
     AND EXISTS (SELECT 1 FROM transcript_rounds y
                  WHERE y.transcript_key = t.transcript_key AND y.round = t.round
                    AND y.record ? 'seq' AND y.append_seq > t.append_seq))
UPDATE transcript_rounds t SET append_seq = nextval('transcript_rounds_append_seq_seq')
  FROM need WHERE t.id = need.id;
COMMIT;
```

### 5.3 当天取证与复验（手法值得复用：**把真账本行喂进引擎自己的折叠/校验**）

| 步骤 | 结果 |
|---|---|
| 修前：真 124 行按生产读序（`round, append_seq`）喂 `foldLedgerMessages` + `validateMessages` | **FAIL `index 56`**，与界面文案逐字一致 |
| 同一批行先过上游 `foldMessageRows` | **OK**（76 条逻辑消息，124 行 → 44 行）⇒ **同一账本装进上游内置 store 不砖** = 「宿主侧修、不等上游」的定案依据 |
| 修后：dev 库 14 个账本会话逐个跑 | **0 失败** |
| 谓词复验 | **0 行**（幂等自证）；被改的行恰 1 行（`1123 → 1159`） |

- 回滚（比 §2.4 的整条 record 覆盖更窄，只回滚排序键）：
  `UPDATE transcript_rounds t SET append_seq = b.append_seq FROM transcript_rounds_input_seq_bak_20261024 b WHERE t.id = b.id;`
- ⚠ 修数据**不会**重跑已失败的 run（当天 4 次 `failed` 需用户重发一次消息）。
- ⚠ 失败的每次发消息都在账本里留下一条**没被回答的 `:input:` 行**（当天 3 条），下一次 resume 会把它们一起喂给模型——既有口径，不是新缺陷。

---

## 6. 第三种砖化形状：**写侧**单轮记录超 1 MiB（2026-10-24 真机，#371 / #375 / erix-agent #460）

前两类（§1 链式 `partOf`、§5 `:input:` 插队）都是**读侧**砖：账本装得下，但引擎 `load()` 出来的序列
过不了 `validate_messages` ⇒ `invalid_messages`。这一类完全不同，发生在**写**上：

- 症状：run 以 **`persistence_failed`** 终局（界面红色分隔条），`termination.detail` / 事件里是
  portal 的那句 **`round 请求体超过 1MB 上限`**（#371-B 之后文案改成报真值 `… 超过 <N> 字节上限`）。
- 机制：erix-agent 0.23.x 的滑动窗口每次折叠把 `from:1` 起的**全部被折叠消息**重新塞进那一条轮记录的
  `record.foldedPayload`（`src/compact/sliding-window.js`），体积随会话长度**线性增长**，
  而 `POST /internal/sessions/:id/transcript` 的单条记录有 **1 MiB** 闸（`portal.md` §9.7；HTTP 层放行
  1.5 MB，是 §9.7 的校验先撞到）。**400 不在 runner 的重试集合里** ⇒ 一次都不重试，直接终止。
- ⚠ **§1/§5 的两条巡检都判不出这一类**：链式 `partOf` 0 行、`:input:` 插队 0 行，会话照样砖。
  必须量**字节**。

### 6.1 巡检项（只读；判据是字节，不是字符）

> ⚠ **必须用 `octet_length()`，不能用 `length()`**：`length()` 数的是**字符**，CJK 一字 3 字节，
> 真机上系统性低估约 20%（同一批折叠记录：`length` 判「还有余量」，`octet_length` 已越界）。
> 这是本手册第三条「量错单位就看不见」的坑，与前两条的「测错维度」同族。

```sql
-- 单个会话的折叠记录体积走势（阈值 1 MiB = 1048576 字节；只看 folded 行）
SELECT round,
       octet_length(record::text)        AS record_bytes,
       octet_length(COALESCE(folded_payload::text, '')) AS folded_payload_bytes
FROM transcript_rounds
WHERE transcript_key = '<session-id>' AND folded
ORDER BY round;
```

判据与真机标本（会话 `9e0c8a17-13c6-41d2-b637-ddc28665ce52`，2026-10-24）：

| 折叠轮 | `record` 字节 | 说明 |
|---|---|---|
| 100 | 569 518 | 已过一半 |
| 121 | 742 771 | |
| 137 | 960 703 | 距 1 MiB 只剩 8 % |
| 162 | ≈1 130 000 | **越界** ⇒ 该轮 `400` ⇒ run `persistence_failed` |

同一会话汇总：`record` 列 6 105 745 B + `folded_payload` 列 2 214 280 B = **8 320 025 B**，其中
**3 行折叠记录占 53 %**（单行最大 1 900 981 B —— 双列各存一份：`record` 存整条记录，`folded_payload`
又单列存一遍，见 #371-C）。

```sql
-- 谁下一个撞闸（按最大折叠记录字节排序；>800 KB 就该盯）
SELECT transcript_key, count(*) AS rounds,
       max(octet_length(record::text)) AS max_record_bytes,
       sum(octet_length(record::text) + octet_length(COALESCE(folded_payload::text,''))) AS total_bytes
FROM transcript_rounds
GROUP BY transcript_key ORDER BY max_record_bytes DESC LIMIT 10;
```

### 6.2 为什么不能「把闸调大」了事（算术要一起看）

单条折叠记录的峰值 = 归档 + 非归档部分 + `messages`：
`256 KiB`（erix-agent #461 的默认 `ERIX_FOLD_ARCHIVE_MAX_BYTES`）+ ≈`20 KiB`（真机稳定值，#460 标本）
+ ≈`565 KiB`（满预算 `messages`：203 161 估算 token × 实测 2.78 B/估算 token）≈ **840 KiB < 1 MiB**。
⇒ 契约值 1 MiB **够用**，前提是上游那份归档上限也生效。两个数是**配套的**：改
`portal/src/transcript-limits.js` 的 `MAX_ROUND_BYTES` 就得同时把上游归档上限调小，否则正常折叠也会天天碰闸（这条算术钉在
`portal/test/internal-round-size-cap.test.js`，`docs/api/portal.md` §9.7；它原先可由 env 覆盖，但那个 env 从未接进
compose、是假旋钮，已随 issue #677 删除——调小就改上面那个常量）。

### 6.3 与修数据的关系：这一类**不修数据**

- 上游 erix-agent **#461**（0.25.0，`src/compact/fold-archive.js`）已把归档改成「本轮新增的有界差分 +
  会话级 sha256 去重 + 256 KiB 夹断」⇒ 写侧不再线性增长。升 pin 即根治，**不需要 UPDATE**。
- 本站配套：#375（「查看原文」不再依赖那条归档，改按 `foldedRoundRange` 从轮行重建）、
  #371-A（落盘失败要看得见）、#371-B（闸可调，便于真机复现）。
- 存量已砖会话（如 `9e0c8a17…`）**在升 pin 之前依旧写不进新折叠**——不要试图用「删掉折叠行」救它：
  折叠行是别处重建原文的指针来源（#375 靠它），删了才是真丢数据。

---

## 7. 第四种砖化形状：**`:resume` 载体裸重放「已在别的轮结清的 `tool_use`」**（2026-10-27 真机，v0.1.43 上发现并修数据）

前三类里，§1/§5 是读侧形状问题（#351 之后由折叠在 `store.load()` 兜住），§6 是写侧体积问题（升 pin 根治）。
这一类**折叠救不了**：账本里有一条 assistant 消息带着一个 `tool_use`，而它的 `tool_result` **在同轮的任何行里都不存在**
——结果在**早先的另一轮**里就结清过了。引擎 `validate_messages` 要求 `assistant.tool_use` 后面**紧跟** user `tool_result`，
所以这条裸发的 turn 直接把序列卡死。

```text
1ead0b1a… 的 round 25 `:engine:round:25:resume`（修前，3 条消息）
  msg#0 assistant  reasoning,text,reasoning, use:Bz7323(shell)   ← 结果在 round 10 的 :resume 里，早就结清了
  msg#1 assistant  reasoning,               use:ur9809(shell)
  msg#2 user       res:ur9809
⇒ 折叠后 msg#0 与 msg#1 相邻（两条 assistant），msg#0 的 tool_use 没有紧随的结果
⇒ Invalid message at index 36: assistant tool_use has no immediately following user tool_result
```

- ⚠ **按 id 查孤儿查不出来**：`tool_use` 17 个 / `tool_result` 16 个，但「有 use 无 result」= **0**——
  因为那个 id 在**别的轮**有结果。⇒ 判据必须**带轮**，只看 id 集合会得出「账本干净」的假结论（我第一次就跑成这样）。
- ⚠ **0.23+ 的正常形状本身就是「use 与 result 分行」**（`:msg:N:0` 装 assistant、`:msg:N:1..k` 装结果），
  所以「同一条记录里没有对应结果」在 0.23+ 上**是常态**：按记录判会得到 9 个会话 / 几十行误报。
  **必须按 `(transcript_key, round)` 判**。

### 7.1 巡检项（只读）

```sql
-- 结果不在同轮任何行里、却在别的轮结清过的 tool_use = 这一类；期望 0 行
WITH blocks AS (
  SELECT t.transcript_key, t.round, t.dedup_key, b
    FROM transcript_rounds t
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.record->'messages')='array' THEN t.record->'messages' ELSE '[]'::jsonb END) m
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m->'content')='array' THEN m->'content' ELSE '[]'::jsonb END) b),
uses AS (SELECT transcript_key, round, dedup_key, b->>'id' AS id FROM blocks WHERE b->>'type'='tool_use'),
res  AS (SELECT DISTINCT transcript_key, round, b->>'tool_use_id' AS id FROM blocks WHERE b->>'type'='tool_result')
SELECT u.transcript_key, u.round, u.dedup_key, left(u.id, 20) AS stale_tool_use
  FROM uses u
 WHERE NOT EXISTS (SELECT 1 FROM res r WHERE r.transcript_key=u.transcript_key AND r.round=u.round AND r.id=u.id)
   AND EXISTS     (SELECT 1 FROM res r WHERE r.transcript_key=u.transcript_key AND r.id=u.id AND r.round <> u.round)
 ORDER BY u.transcript_key, u.round;
```

两个 `EXISTS` 缺一个就废：去掉第一个 ⇒ 0.23+ 的正常分行形状全进来了；去掉第二个 ⇒ 变成「结果从未落账本」（那是另一类，见 §7.4）。

### 7.2 现状与定性（这台部署 2026-10-27 实测）

| 会话 | 位置 | 载体写入时间 | 当时在跑的引擎 | 修前状态 |
|---|---|---|---|---|
| `1ead0b1a…` | `:engine:round:25:resume` | 2026-10-15 07:59 | 0.18.x 时代 | `failed / invalid_messages`（10-23 起连吃 4 次，**10-27 在 v0.1.43 上仍红**） |
| `3dcab38b…` | `:engine:round:56:resume` | 2026-10-08 12:17 | 0.14/0.16 时代 | 未引爆（10-08 之后没人再发消息） |

⇒ **是历史化石，不是现行写侧还在产的形状**：同一天在 v0.1.43（引擎 0.26.0）上现跑「起长命令 → 点停止 → 再发一条」，
新会话 `3fe993c7…` 的 `:engine:round:1:resume` **不带 `messages`**（只有 `:msg:1:*` 分片行），
且第二条消息 `finished / judge_done`——写侧这个形状在新引擎上产不出来。
⚠ 但**别拿 0.23/0.26 的源码去推断老数据**：`:resume` 载体的内容口径跨版本变过（§8.40 那条「0.22/0.23 只写引擎控制文本」的判断，对 10-08/10-15 那两条老行就不成立）。**判据以本手册这条 SQL 为准。**

### 7.3 修数据（删陈旧 assistant turn；`append_seq` 不动、零增删行、零 DDL、幂等）

规则（保守，混合情况不动手）：**只删**「`role=assistant` 且它的 `tool_use` **全部**已在别的轮结清」的整条消息。
一条 assistant 消息若同时含陈旧与未陈旧的 `tool_use`，本规则**不删它**，留人工看（本机两例都不含混合）。

先算后写（本地跑，用引擎自己的校验器做前后判据；`<repo>` = 仓库根，需已 `npm ci`）：

```js
// node ./repair.mjs  —— 读导出的行，按上面的规则重算 messages，并用引擎 validateMessages 判前后
// 前置：psql 导出（record 用 ::text，-A -t 不转义；COPY 会转义，别用）
//   psql -At -F $'\x1f' -c "SELECT transcript_key, round::text, dedup_key, append_seq::text, record::text
//                            FROM transcript_rounds WHERE transcript_key='<sid>' ORDER BY round, append_seq"
const { validateMessages } = await import('erix-agent/src/messages/rounds.js');   // 深路径不在 exports 面里 ⇒ 用绝对路径 import
const { foldLedgerRecords } = await import('<repo>/runner/lib/transcript-fold.js');
const usesOf    = (m) => (Array.isArray(m?.content) ? m.content : []).filter((b) => b?.type === 'tool_use').map((b) => b.id);
const resultsOf = (m) => (Array.isArray(m?.content) ? m.content : []).filter((b) => b?.type === 'tool_result').map((b) => b.tool_use_id);
// settledByRound: Map<round, Set<id>>；settledAnywhere: 全部结果 id 的并集
// 逐行：if (!/:resume$/.test(dedup_key)) 跳过；
//   keep = messages.filter(m => !(m.role === 'assistant' && usesOf(m).length
//            && usesOf(m).every((id) => settledAnywhere.has(id) && !settledByRound.get(round).has(id))))
// 前判：validateMessages(foldLedgerRecords(原 records).flatMap(r => r.messages ?? []))  ⇒ 应 FAIL（文案与界面逐字同）
// 后判：同一条调用换成交改后的 records                                        ⇒ 必须 PASS，否则别写库
```

写库（备份 + 幂等；`record <> 新值` 是幂等守卫，第二遍 `UPDATE 0`）：

```sql
BEGIN;
CREATE TABLE IF NOT EXISTS transcript_rounds_shape4_bak_YYYYMMDD (
  id uuid PRIMARY KEY, transcript_key text, round int, dedup_key text, append_seq bigint,
  record_before jsonb, record_after jsonb);
INSERT INTO transcript_rounds_shape4_bak_YYYYMMDD
  SELECT id, transcript_key, round, dedup_key, append_seq, record, '<新 record>::jsonb'
    FROM transcript_rounds WHERE transcript_key='<sid>' AND dedup_key='<那条 :resume 行>'
     AND NOT EXISTS (SELECT 1 FROM transcript_rounds_shape4_bak_YYYYMMDD b WHERE b.dedup_key = transcript_rounds.dedup_key);
UPDATE transcript_rounds SET record = '<新 record>::jsonb'
  WHERE transcript_key='<sid>' AND dedup_key='<那条 :resume 行>' AND record <> '<新 record>::jsonb';
COMMIT;
```

⚠ **`UPDATE 0` 有两种成因**：真幂等，或者 **WHERE 根本没匹配上**（本站第一次落库就是这个——脚本里字段名打错，
`dedup_key = 'undefined'` 两遍都 `UPDATE 0`，看着像幂等证明其实是空操作）。⇒ **首跑必须看到 `UPDATE 1`**，
并用 `INSERT` 行数与备份表的 `jsonb_array_length(record_before/after)` 双向对一次。

### 7.4 当天取证与复验（每一步都是亲手跑的）

| 步骤 | 结果 |
|---|---|
| §1 链式 `partOf` 巡检 | **0 行**（这台机器没有那一类） |
| §5.1 `:input:` 插队巡检 | 2 行（`ec8a77b3…` round 6/7）——但两条 run 都正常，见下方「代码已兜住」 |
| §6.1 单条记录 > 1 MiB | **0 行** |
| §7.1 本类巡检（改判据前） | 按**记录**判 = 9 会话 / 几十行（误报，见 §7 顶部） |
| §7.1 本类巡检（按**轮**判） | 6 行 / 2 会话（`1ead0b1a…` r25、`3dcab38b…` r56）——全在 `:resume` 载体里 |
| 引擎校验器前后判 | `1ead0b1a`：FAIL `index 36` → 删 1 条 → **PASS**；`3dcab38b`：FAIL `index 73` → 删 5 条 → **PASS** |
| 落库 | `INSERT 0 1 / UPDATE 1` ×2；备份表 3→2 与 7→2 条消息；重放第二遍 `UPDATE 0` ×2 |
| §7.1 复跑 | **0 行** |
| 真机复活 | 两个会话各发一条消息 ⇒ `finished / judge_done`（`1ead0b1a…` 是 10-23 起连砖 4 次的那个标本） |
| 回滚 | `UPDATE transcript_rounds SET record = b.record_before FROM transcript_rounds_shape4_bak_20261027 b WHERE b.dedup_key = transcript_rounds.dedup_key`（本次未用） |

> **现状（2026-11-13，issue #503 / 迁移 `0032`）——只补现状，上面那段过程叙事一字未改**：
> 本节的备份夹具 `transcript_rounds_shape4_bak_20261027` **已由 `deploy/migrations/0032-drop-retired-tables.sql` 撤除**
> （同批撤掉 0010 改名留下的 `llm_providers_retired` / `llm_models_retired`）。⇒ 上面那条**回滚 SQL 在已应用 0032 的库上会直接 `42P01`**：
> 要回滚就得先把表导回来——按迁移头注释的要求取那份**撤前 `pg_dump`**（落在各部署的部署记录里）`psql -1 -f` 回去再跑。
> 两个附带事实：这张表**不在任何迁移文件里**（手工建的），所以**全新库里本来就没有它**（⇒ `0032` 里那句 `DROP TABLE` 必须带 `IF EXISTS`）；
> 而真正的修数据结论不依赖它（§7.1 复跑 0 行 + 真机复活已成立），探不到表 ≠ 没修过。

### 7.5 「代码已兜住」与「必须修数据」的边界（别修多，也别修少）

- **§5 的 `:input:` 插队：现在有代码兜底，巡检计数 > 0 不等于会话坏**。2026-10-27 在 v0.1.43 上现跑
  「起 `sleep 120` → 点停止 → 再发一条」，新会话留下 1 条插队行（全库计数 2→3），而第二条消息
  `finished / judge_done`（修复前这个动作会把会话永久砖掉，#351）。⇒ §5.2 的修数据在 #351 之后是**兜底/清账**，
  不是「计数不为 0 就得动手」的硬前置。
- **本类（§7）代码兜不住**：折叠只能把分行拼回，**造不出**缺失的那条 `tool_result`。要么按 §7.3 删陈旧 turn，
  要么（不推荐）给它补一条合成 `tool_result`——后者是把「不知道」写成「有结果」，与 #283/#282 那条
  「不许把未知伪装成已知」的口径相反。
- **另一种「结果从未落账本」**：本类判据的第二个 `EXISTS` 为假（哪个轮都没有结果）时，是「停止时结果行没写、
  而 resume 也没补记」——先确认它不是 §7（跑一次判据即可分辨），再谈怎么修（删该 turn 同样成立，但要意识到
  删的是**唯一一次**工具调用的记录）。
