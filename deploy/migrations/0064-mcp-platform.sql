-- 0064-mcp-platform.sql —— MCP 平台切片 1：roles 表 + 单角色鉴权 + MCP 平台四张表（issue #1237 设计契约）
--
-- 语义（docs/design/mcp-platform.md §3/§4）：
--   * 新建 `roles` 表（id/name/display_name/description/is_admin/created_at/updated_at），
--     种两条**普通数据行**：`admin`（is_admin=true）与 `fde`（is_admin=false）。不是代码里的「内置」概念，
--     只是数据；管理员可以改名、改显示名、改 is_admin（受最后管理员不变量约束）、在无用户引用时删除。
--   * `users.role`（旧枚举 'admin' / 'fde'）改成 `users.role_id uuid REFERENCES roles(id)`：
--     从旧列**回填**（'admin' → admin 角色 id，其余（含 'fde' / 空 / 其它存量值，保守方向）→ fde 角色 id），
--     然后 `SET NOT NULL`，再 `DROP COLUMN role`。代码从此不再按角色名判断，只认 `roles.is_admin`。
--   * 同时建 MCP 平台四张表（本切片只建表，不实现业务）：
--     `mcp_servers` / `mcp_server_credentials` / `mcp_role_grants` / `mcp_call_logs`，字段与索引
--     严格照 docs/design/mcp-platform.md §3。
--
-- 回填口径：
--   * 每种旧值都必须落到一个真实存在的角色上：'admin' ⇒ admin 角色；其余（'fde' / NULL / 其它历史脏值）
--     ⇒ fde 角色。宁可把历史脏值当普通用户（非管理员），也不许把任何人意外升级成管理员。
--   * `SET NOT NULL` 放在回填之后、DROP 之前：如果还有漏网的行，本迁移在事务里整体失败并回滚（不留半成品）。
--
-- 回滚注意：
--   * `DROP COLUMN role` **不可逆**（旧列值只能从 role_id 反推角色名）。回滚需要重建 `users.role`
--     并按 role_id 关联 roles.name 回填（`admin`/`fde` 两行仍可还原；管理员若改过角色名则按现存 name 还原）。
--   * MCP 四张表删除会连带删除其数据（`mcp_server_credentials`/`mcp_role_grants` 有 ON DELETE CASCADE）；
--     `mcp_call_logs` 是历史快照（server_id 无 FK），删表即丢历史。
--   * 本切片不写数据回滚脚本：回滚 = 从备份恢复。
--
-- 幂等：
--   * `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS` /
--     `DROP COLUMN IF EXISTS`；roles 种子用 `ON CONFLICT (name) DO NOTHING`。
--   * 回填与 SET NOT NULL 包在 DO 块里：旧列已不存在时退化为「只补 role_id IS NULL 的行」，
--     第二遍是零变更（migrate.js runner 会跳过已落账的版本，这里只是纵深防御）。
--   * 本文件**不写 BEGIN/COMMIT**：事务边界归 `portal/src/migrate.js` runner（每个迁移文件一个事务）。
--   * `SET lock_timeout` 让「被长事务挡住」变成可重试错误，而不是无限期占着启动。
--
-- ⚠ `docs/data/schema.sql` 是**冻结 baseline**（runner 对整个文件算 sha256 做 0000_baseline 校验），
--   本迁移的痕迹一律不回写它（AGENTS §8.7/§8.8）。

SET lock_timeout = '5s';

-- ── roles ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS roles (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL UNIQUE,
  display_name text NOT NULL,
  description  text NOT NULL DEFAULT '',
  is_admin     boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- 两条普通数据行（幂等）：admin 是管理员角色，fde 是普通角色。
INSERT INTO roles (name, display_name, description, is_admin) VALUES
  ('admin', '管理员', '', true),
  ('fde',   'FDE',    '', false)
ON CONFLICT (name) DO NOTHING;

-- ── users.role_id：加列 → 回填 → NOT NULL → 删旧列 ─────────────────────────
ALTER TABLE users ADD COLUMN IF NOT EXISTS role_id uuid REFERENCES roles (id);

DO $$
DECLARE
  admin_id  uuid;
  fde_id    uuid;
  has_role  boolean;
BEGIN
  SELECT id INTO admin_id FROM roles WHERE name = 'admin';
  SELECT id INTO fde_id   FROM roles WHERE name = 'fde';
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'role'
  ) INTO has_role;

  IF has_role THEN
    -- 旧列还在：按旧值回填（'admin' → admin，其余一律 → fde，保守方向不升级）。
    EXECUTE 'UPDATE users SET role_id = CASE WHEN role = ''admin'' THEN $1 ELSE $2 END WHERE role_id IS NULL'
      USING admin_id, fde_id;
  ELSE
    -- 旧列已删（重放防御）：只补仍为 NULL 的行（正常情况下 0 行）。
    UPDATE users SET role_id = fde_id WHERE role_id IS NULL;
  END IF;
END $$;

ALTER TABLE users ALTER COLUMN role_id SET NOT NULL;

ALTER TABLE users DROP COLUMN IF EXISTS role;

-- ── MCP 平台四张表（切片 1 只建表）────────────────────────────────────────
-- 远端 MCP 服务器定义
CREATE TABLE IF NOT EXISTS mcp_servers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mark            text NOT NULL UNIQUE,
  name            text NOT NULL,
  description     text NOT NULL,
  url             text NOT NULL,
  protocol        text NOT NULL DEFAULT 'auto',
  timeout_ms      int  NOT NULL DEFAULT 60000,
  enabled         boolean NOT NULL DEFAULT false,
  last_check_at   timestamptz,
  last_check_ok   boolean NOT NULL DEFAULT false,
  last_error_code text,
  tools_cache     jsonb NOT NULL DEFAULT '[]',
  tools_cache_at  timestamptz,
  created_by      uuid REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- 凭据槽位：声明 + 明文值（NULL = 未设置）。值永不外泄（写侧 API 只回 has_value）。
CREATE TABLE IF NOT EXISTS mcp_server_credentials (
  server_id   uuid NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  name        text NOT NULL,
  target      text NOT NULL,
  required    boolean NOT NULL DEFAULT true,
  description text NOT NULL DEFAULT '',
  value_plain text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES users (id),
  PRIMARY KEY (server_id, name)
);

-- 角色 ↔ 服务器 授权
CREATE TABLE IF NOT EXISTS mcp_role_grants (
  server_id  uuid NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  role_id    uuid NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  tools      text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (server_id, role_id)
);

-- 调用历史（完整原始 request/response 文本，仅管理员可见）
CREATE TABLE IF NOT EXISTS mcp_call_logs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  server_id   uuid NOT NULL,
  server_mark text NOT NULL,
  role_id     uuid,
  role_name   text,
  user_id     uuid,
  user_login  text,
  kind        text NOT NULL CHECK (kind IN ('call', 'tools_list', 'test')),
  tool        text,
  outcome     text NOT NULL CHECK (outcome IN ('ok', 'error')),
  error_code  text,
  duration_ms int,
  request     text,
  response    text,
  bytes       int  NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mcp_call_logs_server_ts_idx ON mcp_call_logs (server_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mcp_call_logs_created_idx   ON mcp_call_logs (created_at);

-- 重放证据（纯读）：打印角色行数 / users 中管理员与非管理员行数 / 四张 MCP 表是否就位。
DO $$
DECLARE r bigint; u bigint; ua bigint; mc bigint;
BEGIN
  SELECT COUNT(*) INTO r  FROM roles;
  SELECT COUNT(*) INTO u  FROM users;
  SELECT COUNT(*) INTO ua FROM users u JOIN roles r ON r.id = u.role_id WHERE r.is_admin;
  SELECT COUNT(*) INTO mc FROM mcp_call_logs;
  RAISE NOTICE '0064: roles 共 % 行；users 共 % 行（其中 is_admin 角色 % 行）；mcp_call_logs 共 % 行', r, u, ua, mc;
END $$;
