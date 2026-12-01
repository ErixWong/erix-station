-- 0052-audit-indexes.sql —— `audit_log` 的 `action` / `target` 前缀查询索引（issue #986 片 C，设计 §7）
--
-- 干什么：给 `audit_log` 补两条按「动作 / 目标」筛读的索引，支撑 §4.1 读面的
--   `action LIKE 'admin.%'`（按命名空间前缀筛）与 `target` 精确/前缀筛。
--   现网 4 千行、日增 ~10 行量级，全表扫还扛得住，但读面（片 B）已经把 action/target
--   摆成管理员的主筛选项，索引是给「查得对」兜底、不是给「查得快」抢跑（§7）。
--
-- 为什么是 `text_pattern_ops`（而不是裸 `text`）：
--   默认 collation（非 C）下，`text` 的 btree 按 collation 规则排序，**对 `LIKE 'prefix%'`
--   这种前缀匹配给不出可用的有序区间**，planner 只能退回全表扫（`~`/`LIKE` 的 text_pattern_ops
--   例外）。`text_pattern_ops` 按**字节序**建 btree，前缀 LIKE 才能走成 range scan。
--   精确等值（`action = 'x'`）也能用这条索引（字节序等值 = 全序等值），故 `target` 精确筛同样受益。
--
-- 为什么**不**给 `details`（jsonb）加 GIN：
--   现网没有任何读面按 `details` 里的键查（§4.1 的筛选参数只有 action/target/actor/from/to）。
--   没人查的列加 GIN = 每次 INSERT 多写一份倒排、多一份 pending list 压力 ⇒ **纯写放大**。
--   真要按 details 查了再加（届时拿查询形状说话，不预支）。
--
-- 为什么**不做** reaper（保留期清理）/ 不分区：
--   保留期**永久**——规格 §14（`model.md:1344`）+ 合规口径「审计至少 10 年」（`fde-platform.md:359`）。
--   4 千行 + 日增 ~10 的量级远没到需要清理；真到需要，先拿 `pg_total_relation_size('audit_log')`
--   与日增斜率说话（§7）。预先造 reaper 会引入「谁有权删账」的权限问题，属独立单（§8）。
--
-- 幂等：两条都 `IF NOT EXISTS`（单事务重放安全，口径同 0006/其余迁移；闸见 migrations.test.js）。
--   baseline `docs/data/schema.sql` 已冻结、不可回改，故新索引一律走本增量文件。
--   既有 `audit_log_ts_idx(ts)` / `audit_log_actor_idx(actor_id, ts)`（baseline）保留不动。

-- 按动作命名空间前缀筛（§4.1 `action LIKE 'admin.%'`）：只服务前缀筛选（`text_pattern_ops` 字节序 btree
--   给 LIKE 'x%' 一个有序区间）。排序**不**指望本索引：读面是 `ORDER BY a.id DESC`（http.js 的
--   handleAdminAudit），而前缀 range scan 给不出全局 id 序；加 `ts DESC` 第二列既对不上 `ORDER BY a.id`
--   、又多背一列写入，故只留单列。（旧注释曾声称 `ts DESC` 能「免再排序」——与真实查询不符，已改。）
CREATE INDEX IF NOT EXISTS audit_log_action_ts_idx
    ON audit_log (action text_pattern_ops);

-- 按目标筛（§4.1 的 `target`：精确优先、传前缀时 `target LIKE 'x%'`）：同上，单列 text_pattern_ops；
--   同样只服务前缀/等值筛选，排序仍由查询自身的 `ORDER BY a.id` + 主键完成。
CREATE INDEX IF NOT EXISTS audit_log_target_ts_idx
    ON audit_log (target text_pattern_ops);
