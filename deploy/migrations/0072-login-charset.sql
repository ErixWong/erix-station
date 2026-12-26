-- 0072-login-charset.sql —— `users.login` 字符集限制（issue #1295）
--
-- 干什么：给 `users.login` 加 CHECK 约束 `users_login_charset_ck`：
--   **只允许 ASCII 字母 / 数字，加上 `.` `_` `-` `@` `+`，且必须以字母或数字开头**
--   （login 允许是邮箱地址 ⇒ `@` `+` 要放行；`fde_name` 与角色名早有各自的字符集限制，
--   只有 login 一直只校验「非空 + 长度 ≤128」）。
--
-- 为什么（两条，都不是「好看」）：
--   ① 用户心智模型就是「用户名 = 字母数字（可带邮箱符号）」；现在 `张三` / `İsmail` /
--      带空格的都能建进库，写进审计与 otpauth label 之后也没人拦。
--   ② 只收 ASCII 之后，**PG 的 `lower()` 与 JS 的 `toLowerCase()` 在合法 login 上完全一致**：
--      前者用 Unicode 简单映射、后者用完整映射，实测在 1166 个大写字母里有 4 个结果不同
--      （`İ`：PG → `i`（1 码点），JS → `i` + 组合点（2 码点））。#1011 那套
--      `lower(col) = lower($1)` 与登录限流键的 JS 近似归一，因此不再有任何分歧面。
--
-- fail closed：存量若已有不合规的 login，DO 预检直接 RAISE 中止并点名，绝不静默改名/删号。
--
-- 排序规则固定 `COLLATE "C"`：PG 的 `[A-Za-z]` 范围按 collation 解释（文档明写 bracket expression 受排序规则影响），
--   不固定的话「是不是只收 ASCII」取决于库的 locale；`COLLATE "C"` 让它跨 locale 确定（与 JS 正则逐字等价）。
--
-- 幂等：预检 + `DROP CONSTRAINT IF EXISTS` + `ADD CONSTRAINT`；事务边界归 migrate.js runner，
--   故本文件不写 BEGIN/COMMIT。baseline `docs/data/schema.sql` 已冻结、不回写。
DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(login, ', ' ORDER BY login) INTO bad
    FROM users
   WHERE (login COLLATE "C") !~ '^[A-Za-z0-9][A-Za-z0-9._@+-]*$';
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '0072 中止：login 含非法字符（只允许 ASCII 字母/数字与 . _ - @ +，且必须以字母或数字开头）：% —— 需人工改名后重跑', bad;
  END IF;
END $$;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_login_charset_ck;
ALTER TABLE users ADD CONSTRAINT users_login_charset_ck
  CHECK ((login COLLATE "C") ~ '^[A-Za-z0-9][A-Za-z0-9._@+-]*$');
