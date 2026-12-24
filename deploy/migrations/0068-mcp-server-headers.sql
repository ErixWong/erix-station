-- 0068-mcp-server-headers.sql —— MCP 服务器参数简化为 HTTP 请求头 key-value + 敏感标记
-- （issue #1250，fix-261223-04：删「凭据槽」模型（槽名/内部 id/required/description/独立写值弹窗），
--   参数就是一组 HTTP 请求头 key-value，每行 key（头名）/ value（值）/ sensitive（敏感标记）。）
--
-- 语义（docs/design/mcp-platform.md §3/§4）：
--   * 新表 `mcp_server_headers`：
--       - `server_id` FK → mcp_servers(id) ON DELETE CASCADE；
--       - `key`：HTTP header 名（人读、可编辑；大小写不敏感唯一）；
--       - `value_plain`：明文值（NOT NULL——header 值恒存在，不再有「未设置」态）；
--       - `sensitive`：勾选 = 敏感值（接口不回显、只写；未勾 = 明文可回显）；
--       - `updated_at` / `updated_by`：最后修改时间与操作者（沿用凭据表的审计口径）。
--     PK `(server_id, key)`（原样大小写唯一）+ 唯一索引 `(server_id, lower(key))`（大小写不敏感唯一，
--     杜绝 `Authorization` / `authorization` 两行注入同一个头）。
--   * 迁移现有 `mcp_server_credentials`（0064 建、0067 改名后形状：server_id / id / target / required /
--     description / value_plain / updated_at / updated_by）：
--       - 只搬 `value_plain` **非空**的行（旧模型里 value_plain NULL = 未设置的声明，简化后无「空 header」概念，丢弃）；
--       - `key = target`、`value_plain` 原样、`sensitive = true`（旧凭据值本就是秘密，全部标敏感）、
--         保留 `updated_at` / `updated_by`。
--     搬完后 `DROP TABLE mcp_server_credentials`。searxng 的既有凭据值因此继续可用（仍是注入头 + 敏感）。
--
-- 幂等 / 半状态安全（全部包在 DO 块里，用 information_schema 判存在性）：
--   * `CREATE TABLE IF NOT EXISTS` / `CREATE UNIQUE INDEX IF NOT EXISTS`；
--   * 数据搬迁只在 `mcp_server_credentials` **仍在**时执行（搬完即 DROP ⇒ 第二遍跳过）；
--     搬迁用 `ON CONFLICT (server_id, lower(key)) DO NOTHING`：即使半状态（表建了、搬迁做了一半、DROP 失败）
--     重放也不会撞唯一索引，且已有行原样保留（不覆盖）。
--   * `DROP TABLE IF EXISTS mcp_server_credentials`：第二遍已不存在 ⇒ no-op。
--   * 本文件**不写 BEGIN/COMMIT**：事务边界归 `portal/src/migrate.js` runner（每迁移一个事务）。
--   * `SET lock_timeout` 让「被长事务挡住」变成可重试错误。
--
-- 回滚：本迁移不可逆（DROP 掉了 mcp_server_credentials，且 required/description/槽 id 语义已消失）。
--   回滚需从备份恢复。
--
-- ⚠ `docs/data/schema.sql` 是**冻结 baseline**（runner 对整个文件算 sha256 做 0000_baseline 校验），
--   本迁移的痕迹一律不回写它（AGENTS §8.7/§8.8）：baseline 里没有 `mcp_server_headers`，
--   `mcp_server_credentials` 只是历史基线形状，不是现势。

SET lock_timeout = '5s';

-- ① 新表：HTTP 请求头 key-value + 敏感标记（幂等）。
CREATE TABLE IF NOT EXISTS mcp_server_headers (
  server_id   uuid NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  key         text NOT NULL,
  value_plain text NOT NULL,
  sensitive   boolean NOT NULL DEFAULT false,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES users (id),
  PRIMARY KEY (server_id, key)
);

-- 大小写不敏感唯一：同一服务器内 lower(key) 唯一（`Authorization` 与 `authorization` 不能并存）。
CREATE UNIQUE INDEX IF NOT EXISTS mcp_server_headers_server_lower_key
  ON mcp_server_headers (server_id, lower(key));

-- ② 搬迁：`mcp_server_credentials` → `mcp_server_headers`（仅当旧表仍在；搬完即 DROP ⇒ 重放跳过）。
--    key = target、value_plain 原样、sensitive = true、保留 updated_at / updated_by。
--    只搬 value_plain 非空行；ON CONFLICT DO NOTHING 让半状态重放既不撞索引也不覆盖已有行。
DO $$
BEGIN
  IF EXISTS (
        SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'mcp_server_credentials'
      )
  THEN
    INSERT INTO mcp_server_headers (server_id, key, value_plain, sensitive, updated_at, updated_by)
    SELECT c.server_id, c.target, c.value_plain, true, c.updated_at, c.updated_by
      FROM mcp_server_credentials c
     WHERE c.value_plain IS NOT NULL
    ON CONFLICT (server_id, lower(key)) DO NOTHING;
  END IF;
END $$;

-- ③ 旧表退役（幂等：第二遍已不存在 ⇒ no-op）。
DROP TABLE IF EXISTS mcp_server_credentials;

-- ④ 重放证据（纯读）：打印新表行数、敏感行数、旧表是否仍在（应为 0）。
DO $$
DECLARE total bigint; sensitive_count bigint; legacy bigint;
BEGIN
  SELECT COUNT(*) INTO total FROM mcp_server_headers;
  SELECT COUNT(*) INTO sensitive_count FROM mcp_server_headers WHERE sensitive;
  SELECT COUNT(*) INTO legacy FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'mcp_server_credentials';
  RAISE NOTICE '0068: mcp_server_headers 共 % 行（其中敏感 % 行）；残留 mcp_server_credentials 表 % ', total, sensitive_count, legacy;
END $$;
