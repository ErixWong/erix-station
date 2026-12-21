-- 0063-login-auth-methods.sql —— 登录认证「三开关」（issue #1214 片 1a：后端地基）
--
-- 语义（把「口令恒开 + 第二因素二选一」改成三个**可独立勾选**的方式，**合取**）：
--   管理员对每个账号勾选若干种登录认证方式——`密码认证` / `邮箱验证码` / `TOTP 认证`；
--   登录时**勾选的每一项都必须通过**（合取，不是任选其一）。口令这一项没勾 ⇒ 免口令登录
--   （前提：另两项至少勾一项且**当下可用**——可用性在运行时算，本迁移不落快照）。
--
--   * `users.password_login_enabled boolean NOT NULL DEFAULT true`
--       「该账号允许用口令登录」这一开关。`false` ⇒ 口令那一步不再是必经（免口令登录）。
--       注意：它**不是**「有没有口令」——`password_hash` 照旧存在，只是不再作为登录必经项。
--   * `users.auth_policy_epoch bigint NOT NULL DEFAULT 0`
--       认证**策略**版本号（与 0055 的 `users.auth_epoch` 同构、但盯的是另一件事）：
--       `auth_epoch` 在「口令被换掉」时 +1（作废基于旧口令的凭据证明）；本列在「认证策略被管理员改掉」
--       时 +1（勾选项增删 ⇒ 已走完的那一半登录是被旧策略判过的，不许换出会话）。
--       两者分开：换口令与改策略是两类事件，混一个计数器会让「改策略顺手也踢掉所有基于旧口令的会话」。
--   * `login_pending.verified_factors text NOT NULL DEFAULT ''`
--       待决登录行上携带「**已经通过的因素**」，逗号分隔（如 `password,totp`、`email_code`）。
--       合取判定要求「逐项都要过」，所以第一步过后必须记住过了哪几项、第二/三步接着往上并；
--       空串 = 一项都没过。用逗号分隔的小字符串而不是 `text[]`：读写都在一条 SQL 里做（见
--       `auth.js#recordVerifiedFactor` 的单条原子 UPDATE），数组 ↔ 文本的往返没必要。
--   * `login_pending.auth_policy_epoch bigint NOT NULL DEFAULT 0`
--       第一步「算有效因素那一刻」的 `users.auth_policy_epoch`，随 pending 行**携带**到建会话那一步
--       （与 0056 的 `login_pending.auth_epoch` 完全同构、同一理由：不许在建会话前现读，否则
--       落在两步之间的策略变更会被当成新版 ⇒ 用旧策略走完的登录照样换出会话）。
--
-- 为什么默认值这么取：
--   * `password_login_enabled` 默认 **true** ⇒ 零行为变化、零回填：所有存量账号照旧必须过口令，
--     本文件不写 UPDATE，大表上也只做 catalog 级加列（不锁数据）。
--   * 两个 `auth_policy_epoch` 默认 **0** ⇒ 与「从未改过策略」同义：存量行与存量 pending 读到 0，
--     条件插入命中，行为不变（同 0055/0056 的口径）。
--   * `verified_factors` 默认 `''` ⇒ 空串 = 一项都没通过；存量 pending 行只能是空串，
--     而空串在合取判据下不可能被当成「都过了」（保守方向）。
--
-- 为什么用 `bigint` 而不是 `integer`：与 `auth_epoch` 同一个理由——每账号每次改策略 +1，永不回绕。
--
-- 幂等：四条都是 `ADD COLUMN IF NOT EXISTS` ⇒ 第二遍是零 DDL 空操作（PG 直接跳过，0 变更）；
--   本文件不写 BEGIN/COMMIT（事务边界归 `portal/src/migrate.js` runner）；
--   `SET lock_timeout` 让「被长事务挡住加列」变成可重试的错误，而不是无限期占着启动；
--   末尾 DO 块只读，打印重放证据（第二遍与第一遍一致）。
--
-- ⚠ `docs/data/schema.sql` 是**冻结 baseline**（runner 对整个文件算 sha256 做 0000_baseline 校验），
--   本迁移的痕迹一律不回写它（AGENTS §8.7/§8.8）。

SET lock_timeout = '5s';

ALTER TABLE users ADD COLUMN IF NOT EXISTS password_login_enabled boolean NOT NULL DEFAULT true;

ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_policy_epoch bigint NOT NULL DEFAULT 0;

ALTER TABLE login_pending ADD COLUMN IF NOT EXISTS verified_factors text NOT NULL DEFAULT '';

ALTER TABLE login_pending ADD COLUMN IF NOT EXISTS auth_policy_epoch bigint NOT NULL DEFAULT 0;

-- 重放证据（纯读）：打印两张表的行数与「非默认值」的行数——本迁移不动任何数据、只补列，
--   重放第二遍这些计数都不变。
DO $$
DECLARE u bigint; ub bigint; p bigint; pv bigint;
BEGIN
  SELECT COUNT(*) INTO u FROM users;
  SELECT COUNT(*) INTO ub FROM users WHERE password_login_enabled = false;
  SELECT COUNT(*) INTO p FROM login_pending;
  SELECT COUNT(*) INTO pv FROM login_pending WHERE verified_factors <> '';
  RAISE NOTICE '0063: users 共 % 行 / 其中 password_login_enabled=false 的 % 行；login_pending 共 % 行 / 其中 verified_factors 非空 % 行', u, ub, p, pv;
END $$;
