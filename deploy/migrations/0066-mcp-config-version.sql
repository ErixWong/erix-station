-- 0066-mcp-config-version.sql —— MCP 平台切片 6：配置版本号（config_version）用于 test/refresh 的 CAS 写闸
-- （issue #1237 设计契约 §3 Config invalidation / §6.5）
--
-- 语义：
--   * `mcp_servers.config_version bigint NOT NULL DEFAULT 1`：服务器的**配置代际**。
--   * `updateServer`（url / protocol / timeout_ms / 凭据声明变化时）、`setCredentialValue`、
--     `clearCredentialValue` 在重置启用闸（`last_check_ok=false` / `tools_cache='[]'`）的同时
--     `config_version = config_version + 1`。
--   * `testServer` / `refreshTools` 在发网络请求**之前**读一次 `config_version`，拿到结果后用
--     `UPDATE ... WHERE id = $1 AND config_version = $2` 做 CAS 写入；0 行命中 ⇒ 测试期间配置变过
--     ⇒ 旧结果被丢弃（不写 `last_check_ok` / `tools_cache`），返回 `mcp_config_changed`。
--     这样「改配置与并发 test/refresh 竞态」下，旧结果不可能重新满足启用闸。
--
-- 回滚：`ALTER TABLE mcp_servers DROP COLUMN IF EXISTS config_version;`（列只是代际计数器，
--   丢掉它不影响其余数据；回滚前请停掉运行中的 test/refresh）。回滚 = 从备份恢复亦可。
--
-- 幂等：`ADD COLUMN IF NOT EXISTS`；第二遍是零变更（migrate.js runner 也会跳过已落账版本）。
-- 本文件**不写 BEGIN/COMMIT**：事务边界归 `portal/src/migrate.js` runner（每个迁移文件一个事务）。
-- `SET lock_timeout` 让「被长事务挡住」变成可重试错误，而不是无限期占着启动。
--
-- ⚠ `docs/data/schema.sql` 是**冻结 baseline**，本迁移的痕迹一律不回写它（AGENTS §8.7/§8.8）。

SET lock_timeout = '5s';

ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS config_version bigint NOT NULL DEFAULT 1;
