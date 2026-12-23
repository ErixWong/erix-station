-- 0067-mcp-credential-id.sql —— MCP 凭据槽主键改造：`name`（管理员手填槽名）→ `id`（后端生成的不可变 ID）
-- （issue #1248，fix-261223-03：槽名隐藏，界面不再手填；内部主键改为 `mcpc_<16位小写hex>`）
--
-- 语义（docs/design/mcp-platform.md §3/§4）：
--   * `mcp_server_credentials.name` 这一列是「管理员手填的稳定键」，与「注入头」target 极易混淆，
--     对使用者没有价值——它只是 PK `(server_id, name)` 的一截。本迁移把它**改名**为 `id`，语义从
--     「人读的槽名」变成「后端生成的不透明 ID」：`mcpc_<16位小写hex>`（总长 21，前缀 `mcpc_`）。
--   * 现有行回填：把每一行的 id 重新生成为 `mcpc_<16hex>`，**保留** value_plain / target / required /
--     description / updated_at / updated_by（值不动，只换主键标签）。只改**不匹配**
--     `^mcpc_[0-9a-f]{16}$` 的行 ⇒ 重放第二遍是零变更。
--   * 唯一性：PK 是 `(server_id, id)`，同服务器内 id 唯一；新 id 由 `gen_random_uuid()` 截 16 位 hex，
--     全局碰撞概率可忽略，回填后 PK 约束天然保证唯一。
--   * 列改名后 PK 自动跟随（PG 会同步索引定义），无需重建约束。
--
-- 回滚：`ALTER TABLE mcp_server_credentials RENAME COLUMN id TO name;`（列名可逆；但已生成的随机 id
--   不可还原成原槽名——原槽名是本迁移改名后随即被随机值覆盖的，回滚需从备份恢复）。
--
-- 幂等：
--   * 改名包在 DO 块里，用 information_schema 判列是否还叫 `name`：第二遍 `name` 已不在 ⇒ 跳过改名。
--   * 回填的 WHERE 只挑不匹配新形状的行 ⇒ 第二遍零变更（migrate.js runner 也会跳过已落账版本）。
--   * 本文件**不写 BEGIN/COMMIT**：事务边界归 `portal/src/migrate.js` runner（每迁移一个事务）。
--   * `SET lock_timeout` 让「被长事务挡住」变成可重试错误。
--
-- ⚠ `docs/data/schema.sql` 是**冻结 baseline**（runner 对整个文件算 sha256 做 0000_baseline 校验），
--   本迁移的痕迹一律不回写它（AGENTS §8.7/§8.8）：baseline 里 `mcp_server_credentials` 仍是
--   `name text NOT NULL` + `PRIMARY KEY (server_id, name)`，这是**历史基线**，不是现势形状。

SET lock_timeout = '5s';

-- ① 改名：`name` → `id`（幂等：仅当 `name` 仍在且 `id` 尚未存在时执行）。
DO $$
BEGIN
  IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'mcp_server_credentials' AND column_name = 'name'
      )
     AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'mcp_server_credentials' AND column_name = 'id'
      )
  THEN
    ALTER TABLE mcp_server_credentials RENAME COLUMN name TO id;
  END IF;
END $$;

-- ② 回填：把仍不是新形状（`mcpc_<16hex>`）的 id 重新生成为 `mcpc_<16hex>`。
--    只换 id，其余列（value_plain / target / required / description / updated_at / updated_by）原样保留。
--    gen_random_uuid() 去横线取前 16 位小写 hex；重放第二遍 WHERE 命中 0 行。
UPDATE mcp_server_credentials
   SET id = 'mcpc_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 16)
 WHERE id !~ '^mcpc_[0-9a-f]{16}$';

-- ③ 重放证据（纯读）：打印行数、仍是旧形状的行数（应为 0）、以及是否仍有叫 `name` 的列（应为 0）。
DO $$
DECLARE total bigint; legacy bigint; has_name bigint;
BEGIN
  SELECT COUNT(*) INTO total FROM mcp_server_credentials;
  SELECT COUNT(*) INTO legacy FROM mcp_server_credentials WHERE id !~ '^mcpc_[0-9a-f]{16}$';
  SELECT COUNT(*) INTO has_name FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'mcp_server_credentials' AND column_name = 'name';
  RAISE NOTICE '0067: mcp_server_credentials 共 % 行；仍是旧形状 % 行；残留 name 列 % ', total, legacy, has_name;
END $$;
