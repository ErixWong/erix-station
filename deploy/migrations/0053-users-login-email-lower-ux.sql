-- 0053-users-login-email-lower-ux.sql —— `users.login` / `users.email` 大小写无关唯一（issue #1011，fix-261202-03）
--
-- 干什么：把 `login` / `email` 的唯一性载体从「按原样大小写」的列唯一约束
--   （baseline 的 `users_login_key` / `users_email_key`）换成「按 `lower(col)` 归一」的表达式
--   唯一索引 `users_login_lower_ux` / `users_email_lower_ux`。库里**保留输入的原始大小写**
--   （显示保真），唯一性与所有按名查找走 SQL 侧 `lower(col) = lower($1)`。
--
-- 为什么不在 JS 侧小写化后入库（实测，别改回这条）：
--   PG `lower('İ')` = `i`（长 1），JS `'İ'.toLowerCase()` = `i̇`（i + 组合点，长 2）。
--   写侧 JS 归一、读侧 SQL 归一 ⇒ 两侧各归一一次、结果不同，会造出「建了号却永远登不进去」的账号。
--   归一化必须只有 PG 一份实现，JS 只在拿不到 PG 的地方（如查库前的限流键）做**近似**归一。
--
-- 为什么不用 `citext`：
--   迁移身份 `station_platform` 无库级 CREATE 权
--   （`has_database_privilege('station_platform','station','CREATE')` = `f`），
--   装扩展要给迁移身份单开超级用户连接，代价大且不必要——表达式索引即够用。
--
-- `email` 语义：同批修；「不同人共用同一 email」仍**不允许**（唯一性保留，只是变成大小写无关）。
--   `email` 为 NULL 可多行（PG 唯一约束/唯一索引都不管 NULL，现状即如此，本迁移不改）。
--
-- fail closed：历史数据里若已存在大小写变体重复，DO 预检块直接 RAISE 中止并要求人工合并，
--   绝不静默改数据。现网实测 0 行受影响，判据留着给别的部署。
--
-- 幂等：预检 + 两条 `DROP CONSTRAINT IF EXISTS` + 两条 `CREATE UNIQUE INDEX IF EXISTS`，
--   单事务重放安全（事务边界归 `portal/src/migrate.js:352`，故本文件**不写** BEGIN/COMMIT）。
--   baseline `docs/data/schema.sql` 已冻结、不可回改，故新索引一律走本增量文件。

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT lower(login) AS k, string_agg(login, ', ' ORDER BY login) AS vals
      FROM users GROUP BY 1 HAVING count(*) > 1
  LOOP
    RAISE EXCEPTION '0053 中止：login 大小写变体重复 [%]：% —— 需人工合并后重跑', r.k, r.vals;
  END LOOP;
  FOR r IN
    SELECT lower(email) AS k, string_agg(email, ', ' ORDER BY email) AS vals
      FROM users WHERE email IS NOT NULL GROUP BY 1 HAVING count(*) > 1
  LOOP
    RAISE EXCEPTION '0053 中止：email 大小写变体重复 [%]：% —— 需人工合并后重跑', r.k, r.vals;
  END LOOP;
END $$;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_login_key;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_key;

CREATE UNIQUE INDEX IF NOT EXISTS users_login_lower_ux ON users (lower(login));
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_ux ON users (lower(email));
