# 会话账本砖化：巡检判据与修数据顺序

> **语言：** [English](ledger-brick-inspection.md) · 简体中文

面向：需要回答「这个会话卡住了，是不是账本形状坏了、我能不能动它」的人。本页是**活文档**：只承载**方法与判据**——版本号、镜像 digest、字节数与一切「当日结论」都留在带日期快照 [`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) 里，那是它写下那几天的证据，**不是现状**。版本一律现查（`package.json` / `runner/package.json`），别信本页出现的任何数字。

所有形状反复踩的三个坑，就是本页真正的内容：**别拿第二份实现当读取口径、别量错单位、别拿界面当证据。**

## 1. 三种形状与识别判据

| 形状 | 咬在哪 | 识别判据 | 期望值 |
|---|---|---|---|
| 链式 `partOf` | 读侧：**#351 之前**，`store.load()` 交给引擎的序列过不了 `validate_messages` ⇒ `invalid_messages`，每次 resume 都失败。折叠接线进 `store.load()`（#351）之后存量在读侧自愈 ⇒ 命中说明的是**账本里有这个形状**，不是这个会话现在就是坏的 |
| `:input:` 行插队 | 读侧，症状同上，且对链式 `partOf` 那条查询**完全隐形** | 某条 `…:input:…` 行**在同轮内被超车**：同 `transcript_key` + `round` 里带 `record->>'seq'` 的行有更大的 `append_seq`。宿主在发消息时预写 user 行（那条预写是 #162），而该轮的 `tool_result` 要到下一次 resume 才补落盘 ⇒ 轮内排序键倒置 | **0 行** |
| **写侧**单轮记录超 `1 MiB` | 咬在**写**上：run 以 `persistence_failed` 终局，portal 报轮记录超 `1 MiB` 上限（#371 / #375 / erix-agent #460） | 用 `octet_length()` 量 `record` 的**字节**，绝不能用 `length()`——它数的是**字符**，CJK 一字 3 字节，会系统性低估约五分之一，在字节已越界后仍报「还有余量」。这个 `400` 不在 runner 的重试集合里 ⇒ 一次都不重试，直接终止 | 每会话最大的折叠 `record` 保持在闸内 |

- 读侧那两条谓词是**一套，必须一起跑**——它们是同一类后果的两种形状，清掉一种，另一种会在下一次 resume 显形（快照里记着：某会话清掉插队后正常跑了一轮，几分钟后被第二种形状再砖）。修掉一行**不等于**「这个会话干净」；干净的定义是两条都归 0。
- 两条读侧谓词都判不出写侧那一类：它们可以都返回 0 而会话照样砖——那一类要靠**体积**，在读侧之外判。
- 还有第四种形状（`:resume` 载体裸重放「已在别的轮结清的 `tool_use`」）：判据**只读账本行**——`transcript_rounds.record->'messages'` 里拿 `tool_use` 对 `tool_result`，**两个 `EXISTS` 一个都不能少**（去掉第一个，0.23+ 正常的分行形状全进来；去掉第二个就变成「结果从未落账本」，是另一种故障）。期望 **0 行**。原快照把它定为**历史化石**，不是现行写侧还在产的形状。

当日取证与细节：[`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) §0、§1.1、§5、§5.1、§6、§7.1。

## 2. 只读巡检怎么跑

- **链式 `partOf`**：查 `record ? 'partOf'` 成立、且它指向的那一行（在**同一 `transcript_key`** 内按 `b.record->>'dedupKey' = a.record->>'partOf'` 对上）本身也带 `partOf`。注意期望的**形状**：**计数**形式返回一行、值是 `0`；**明细**形式才返回零行——别把 `count(*)` 那条写成「期望 0 行」。计数非零说的是形状，不是健康度：#351 把折叠接进 `store.load()` 之后，链式行在读侧是被容忍的。
- **被超车的 `:input:` 行**：原文 §5.1 那条谓词——同 `transcript_key` 且同 `round`、`record ? 'seq'` 成立且 `append_seq` 更大；期望 **0 行**。
- **体积超标**：按会话列出 `folded` 行的 `round`、`octet_length(record::text)` 与折叠载荷字节数，按 `round` 排序（契约闸是 `1 MiB`，**量的是字节，不是字符**——所以用 `octet_length`）；再跑全库变体，按 `max(octet_length(record::text))` 给会话排序，看谁下一个撞闸——最大折叠记录已过 `800 KB` 的会话就是下一个候选。
- **再定位**：是哪些会话、哪些轮（`round` + `append_seq`），并读那条单轮形状自检，看清「一条健康的聚合消息」长什么样——修完抽样复验比的就是它。
- **绝不拿界面替这些查询**：站内自己投影账本、自己解链，所以「页面正常」正是一只砖账本从外面看到的样子。

当日取证与细节：[`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) §1.1、§1.2、§1.3、§6.1。

## 3. 修数据：顺序是固定的

动账本之前的三件前置事（原文 §2.0，顺序不能变）：

1. **备份**：建一张专用备份表，装定位列 + **该形状真正会改的那一列**：链式形状改 `record`（原快照的备份就是 `SELECT id, transcript_key, round, record … WHERE record ? 'partOf'`），插队形状只改 `append_seq`，`record` 逐字节不变（§5.2）。**没有哪种修法会重写 `dedup_key`**——它是幂等键，把「待恢复列」写成它反而看不出你跑的是哪种修法。`IF NOT EXISTS` 建表，并按 `NOT EXISTS … WHERE b.id = t.id` 保护填充：正是这个保护让重跑不会覆盖第一次的备份，回滚才还活着。
2. **先在隔离的一次性副本上预演**：`createdb station_rehearsal` + `docs/data/schema.sql` 与 `deploy/migrations/*`，或直接从备份 `pg_dump | pg_restore` 一份；修数据与同一套复验都在那里跑，预演没绿之前不碰真库。⚠ `pg_dump` 给的是**时点一致**的导出，它**不会**阻止线上库继续写入。「巡检期间不写入」是靠巡检本身只 `SELECT`（§2）做到的；修数据前要不要停写（或开维护窗口）是**另一个独立决定**，不是 `pg_dump` 替你办掉的事。
3. **先读差异**：预演脚本必须把「会改几行」**和**真实的前后值 print 出来（每个链式分片、它现在的 `partOf`、本该指向的链头，以及那个链头的 `dedup_key` + `append_seq`，好与 §2 定位出的行互校）。「脚本跑完了」不是预演结果。

然后是四步，各自职责不同：

- **预演（只读）**——只算目标、不改数据：用 `WITH RECURSIVE` 沿 `partOf` 一跳一跳走（一跳的 join 不够），**并保留防环条件** `AND hop.depth < 32`（PostgreSQL 没有 `UNBOUNDABLE` 这种语法；真链最长 = 该轮并行工具数，32 足够，去掉防环遇到环就永不终止）。然后列出各行与其目标值——原快照 §2.1 就是这条查询的只读版。
- **修（可重放、幂等）**——只改该形状要求改的部分：把链式行的 `record.partOf` **就地**改写为链头的 `dedupKey`；或者对插队那一类只动排序键 `append_seq = nextval('transcript_rounds_append_seq_seq')`。不增行、不删行、零 DDL。找出这些行的谓词同时就是幂等守卫，所以第二次跑必须报 `UPDATE 0`。
- **复验**——重跑巡检谓词（期望 0 行）、重跑修数据语句（期望 `UPDATE 0`，这就是幂等的自证）、拿修好的一轮与健康形状抽样比对，最后才在那个会话真发一条消息并确认 run 跑完。修数据**不会**重跑已失败的 run：得用户再发一次，而且每次失败的发送都会留下一条没被回答的 `:input:` 行，下一次 resume 会把它一并喂给模型。
- **回滚**——从备份表整条覆盖 `record`；只动排序键的那次修数据有更窄的变体（只还原 `append_seq`）。备份表只在复验通过之后才删。

当日取证与细节：[`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) §2.0、§2.1、§2.2、§2.3、§2.4、§5.2。

## 4. 别做的事

- **巡检期间不写入**：写侧一直在写链，跨过写窗口取到的计数没有意义——巡检的定义就是只读。
- **不新增 migration、不改表结构**：修数据是**零 DDL**；把数据形状包进 migration，会对下一个需要判断「账本是不是还是链」的人隐掉它。
- **不整条重写 `record`、不「整理」JSON，也不把分片行合并成一行或删行**：那会同时破坏 `dedup_key` 幂等键与 `append_seq` 排序。
- **不要手填一个中间的 `append_seq`**去把顺序「修好看」——`append_seq` 来自 `nextval`，手填会撞既有行。
- **不要把「页面渲染正常」当证据**，也不要只跑了一条谓词返 0 就下结论。

当日取证与细节：[`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) §3、§5.2。

## 5. 与代码侧的责任边界

| 谁的事 | 归谁 |
|---|---|
| 谁写出这个形状（为什么会有链） | 上游引擎的写侧，erix-agent `src/loop/orchestrator.js` |
| 读回这个形状（只解一跳的折叠） | 上游引擎 `foldMessageRows`，在上游记作 erix-agent #415 |
| 站内的展示投影 | erix-station `portal/src/display-projection.js`（`projectTranscriptForDisplay`）——读侧文本 / blocks / reasoning / 折叠推导的投影；现行口径在 [`conversation-state.md`](../design/conversation-state.md) |
| 账本的载体选择 | erix-station `portal/src/transcript-fold.js`（`isRoundCarrier` + `planFold`）——「哪一行承载一个轮」的**唯一落点**。引擎读路径是要成为它的**第二个消费者**，不是上游落地后就把这块删掉 |
| 引擎自己的 resume 路径 | erix-station `runner/lib/store.js`（`load`），复用那份展开，所以已在账本里的行读侧自愈（#351） |
| 账本行本身 | 运维：上面那套巡检与修数据；存量行不需要任何代码改动 |

当日取证与细节：[`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) §4。

## 6. 一条值得复用的取证手法

把某一个砖会话的**真**账本行按生产读取顺序（`round`、`append_seq`）重放进引擎自己的 `foldLedgerMessages` + `validateMessages`：故障就会在本地重现成与界面同款的报错。再把**同一批**行喂进上游的读侧折叠（`foldMessageRows`）作对照——它过了就说明账本本身没问题、问题在宿主读路径，这正是「就地修、不等上游」的定案依据。修完之后，在临时副本上把每个会话都跑一遍这条夹具：逐会话 0 失败才是复验，不是截图。

当日取证与细节：[`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) §5.3。
