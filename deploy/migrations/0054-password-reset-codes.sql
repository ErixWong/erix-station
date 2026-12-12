-- 0054-password-reset-codes.sql —— 自助重设口令（忘记口令）的「邮箱 6 位验证码」（issue #1034 后端）
--
-- 要解决的问题：口令忘了只能找管理员重置（`admin.user_password_reset`），而管理面本身也要口令——
--   一个把自己锁在门外的用户没有任何自助出路。本迁移给「本人持邮箱」这条路径提供载体：
--   `POST /api/auth/password-reset/request` 铸一枚 6 位码发到该账号的邮箱，
--   `POST /api/auth/password-reset/verify` 凭码直接设新口令（不需要旧口令、不需要会话）。
--
-- 为什么是「另起一张表」而不是复用 `login_email_codes`（迁移 0026）：
--   那张表的主键语义是**一枚码挂在一个 pending 上**（`pending_token_hash` NOT NULL），而重设口令
--   发生在**还没有任何 pending**的时候（用户连第一步都走不了：他不知道口令）。
--   更硬的理由是**两种码会同时存在**：账号可以同时有一枚登录第二因素码和一枚重设码，
--   塞进同一张表就要加一列「这是哪一种」，于是每一条既有 SQL 都要补谓词——漏一处就是
--   「用登录码把口令改了」或「用重设码把登录登进去了」。分表让两条链路互不改一行（本单纪律）。
--
-- 与 0026 同口径的三点：
--   * 只存 `sha256(code)` hex，**绝不存明文**（明文只出现在发出去的邮件正文里）；
--   * `attempts / max_attempts` 钳爆破（6 位码只有 100 万种，无上限可试穿）；
--   * `consumed_at` 表达单次消费（成功校验、重发作废旧码、尝试用尽都写这里）。
--   不同点：定位键是 `user_id`（重设是**账号维度**的动作，没有 pending 可挂），
--   因此「同一账号最新一条未消费」就是当前有效码，重发 = 插新行 + 作废旧行（与 0026 同族语义）。
--
-- 为什么不建外键：`user_id` 指向 `users.id`，但既有纪律是「凭据/审计类行不建 FK」
--   （`login_email_codes.pending_token_hash`、`mail_settings.updated_by` 同一理由）——
--   账号被删除后这些行还是「谁在什么时候动过什么」的证据，建 FK 会让删人被历史行拦住。
--
-- 为什么不动 baseline `docs/data/schema.sql`：`portal/src/migrate.js` 对整个 schema.sql 文本算
--   sha256 做 `0000_baseline` 校验，改一个字节 = 现存库全部 `refusing to start`（AGENTS §8.7/§8.8）。
--
-- 幂等可重放（deploy/migrations/README.md 单文件约定）：`CREATE TABLE/INDEX IF NOT EXISTS`，
--   第二遍是零 DDL 空操作；事务边界归 `portal/src/migrate.js`，故本文件**不写** BEGIN/COMMIT；
--   `SET lock_timeout` 让「被长事务挡住」变成可重试的错误，而不是无限期占着启动；
--   末尾 DO 块只读，打印重放证据。

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS password_reset_codes (
  id           bigserial PRIMARY KEY,
  -- 目标账号。不建 FK（理由见头注释）。
  user_id      uuid NOT NULL,
  -- sha256(6 位数字码) hex；绝不存明文（审计只记 `{login, sent, reason}`，连哈希前缀都不记）。
  code_hash    text NOT NULL,
  created_at   timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  attempts     int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL,
  -- 同一账号的重发次数（冷却与「今天已经发了几封」的判据在应用侧的限流器，这里留作事后取证）。
  resend_count int NOT NULL DEFAULT 0,
  -- 单次消费：校验成功、重发时作废旧码、尝试次数用尽，都写这里。
  consumed_at  timestamptz,
  created_ip   text,
  created_ua   text
);

-- 读路径只有一条：按账号取「最新一条未消费」的码（校验、重发作废都从它出发）。
-- `created_at DESC` 让"最新"落在索引上，不必排序。
CREATE INDEX IF NOT EXISTS password_reset_codes_user_idx
  ON password_reset_codes (user_id, created_at DESC);

-- 重放证据（纯读）：打印本表规模，第二遍应与第一遍一致（本迁移不动数据）。
DO $$
DECLARE n bigint; m bigint;
BEGIN
  SELECT COUNT(*) INTO n FROM password_reset_codes;
  SELECT COUNT(*) INTO m FROM password_reset_codes WHERE consumed_at IS NULL;
  RAISE NOTICE '0054: password_reset_codes 共 % 行 / 其中未消费 % 行', n, m;
END $$;
