-- 0074-api-tokens-kind.sql —— 凭证统一 expand（issue #1339 / #1324 切片 0a）
--
-- 干什么：把两套 Bearer 凭证（容器 per-container token 与休眠的 api_tokens）统一到 `api_tokens` 一张表。
--   本迁移只做 **expand**：加 `kind`（'container' | 'agent_api'）与 `container_id` 两列、
--   把 `UNIQUE(user_id, name)` 换成只约束 `kind='agent_api'` 的部分唯一索引、
--   `name` 解除 NOT NULL（容器令牌没有 name）、
--   并把既有 `containers.runner_token_hash` 回填成 `kind='container'` 的 api_tokens 行。
--   旧列 `containers.runner_token_hash` / `token_generation` / `rotated_at` **不删**（留给后续 contract 迁移），
--   应用侧「双写双认」保持旧列继续可用。
--
-- 为什么这样切（都不是「好看」）：
--   ① 统一前先扩表不删旧，任何时刻新旧两条路都能认证 ⇒ 可灰度、可回退，不会「改一半就 401」。
--   ② `container_id` 外键默认 NO ACTION：吊销容器令牌**永不删行**（吊销 = 置 revoked_at），
--      删容器也不该级联删掉这条历史令牌行 ⇒ 不要 ON DELETE CASCADE。
--   ③ 部分唯一索引只约束 agent_api：容器令牌 name 恒 NULL，Postgres 的部分唯一索引对
--      NULL 与不在谓词内的行都不拦 ⇒ 一个 FDE 轮换多少次都不会撞 agent_api 的重名约束。
--
-- 幂等（可重放）：全部 `IF NOT EXISTS` / `DROP ... IF EXISTS` / `ON CONFLICT DO NOTHING`；
--   回填第二次跑同一 token_hash 已存在 ⇒ ON CONFLICT (token_hash) DO NOTHING 直接跳过。
--   事务边界归 migrate.js runner ⇒ 本文件不写 BEGIN/COMMIT。
--   baseline `docs/data/schema.sql` 已冻结、不回写（改它会让所有既有部署拒绝启动，见 #977）。

-- ① kind 列：值域两值 CHECK，默认 agent_api（存量 agent_api 令牌零改写即归位）。
ALTER TABLE api_tokens DROP CONSTRAINT IF EXISTS api_tokens_kind_ck;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'agent_api';
ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_kind_ck CHECK (kind IN ('container', 'agent_api'));

-- ② container_id 列：外键默认 NO ACTION（吊销不删行，见上文 ②）。
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS container_id uuid REFERENCES containers (id);

-- ③ kind 与 container_id 的一致性 CHECK：是容器 ⟺ 有 container_id（agent_api 恒 container_id IS NULL）。
ALTER TABLE api_tokens DROP CONSTRAINT IF EXISTS api_tokens_kind_container_ck;
ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_kind_container_ck
  CHECK ((kind = 'container') = (container_id IS NOT NULL));

-- ④ name 解除 NOT NULL：容器令牌没有可读的名字（agent_api 仍由调用方保证有名字）。
ALTER TABLE api_tokens ALTER COLUMN name DROP NOT NULL;

-- ⑤ 去掉 baseline 的 UNIQUE(user_id, name)（它会把 name=NULL 的容器令牌当成彼此重复、
--    也会拦住「吊销后同名重签」之外的形状），换成只约束 agent_api 的部分唯一索引。
ALTER TABLE api_tokens DROP CONSTRAINT IF EXISTS api_tokens_user_id_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS api_tokens_user_name_agent_api_uidx
  ON api_tokens (user_id, name) WHERE kind = 'agent_api';

-- ⑥ 回填：把每个已有 runner_token_hash 的容器搬成一条 kind='container' 的令牌行。
--    值 = c.user_id / 'container' / c.id / c.runner_token_hash / c.created_at / c.revoked_at。
--    可重放：token_hash 有 UNIQUE ⇒ 第二次同一 hash 已存在 ⇒ ON CONFLICT DO NOTHING 跳过；
--    只捞 runner_token_hash IS NOT NULL 的行（已吊销到 NULL 的容器不回填，保持「未知 token」语义）。
INSERT INTO api_tokens (user_id, kind, container_id, token_hash, created_at, revoked_at)
SELECT c.user_id, 'container', c.id, c.runner_token_hash, c.created_at, c.revoked_at
  FROM containers c
 WHERE c.runner_token_hash IS NOT NULL
ON CONFLICT (token_hash) DO NOTHING;

-- 回滚面（后续 contract 迁移才删旧列，这里只描述本 expand 的可回退动作，不自动执行）：
--   ALTER TABLE api_tokens DROP CONSTRAINT IF EXISTS api_tokens_kind_container_ck;
--   ALTER TABLE api_tokens DROP CONSTRAINT IF EXISTS api_tokens_kind_ck;
--   DROP INDEX IF EXISTS api_tokens_user_name_agent_api_uidx;
--   ALTER TABLE api_tokens ALTER COLUMN name SET NOT NULL;
--   ALTER TABLE api_tokens DROP COLUMN IF EXISTS container_id;
--   ALTER TABLE api_tokens DROP COLUMN IF EXISTS kind;
--   （DROP COLUMN kind 前须先删掉引用它的两个约束与部分索引；回填出来的 container 行也随之消失。）
