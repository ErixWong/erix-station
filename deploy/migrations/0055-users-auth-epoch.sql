-- 0055-users-auth-epoch.sql —— 认证版本号 `users.auth_epoch`（issue #1082：口令重设后仍可能签发新会话）
--
-- 要解决的问题（竞态，issue #1082）：登录第二因素那一步是**三个独立 await、不在一个事务里**
--   （portal/src/http.js）：
--     verifyTotpForUser(pool, ...)      // 只校验，不消费 pending
--     consumePendingToken(pool, token)  // 把 login_pending.used_at 置上
--     createSession(pool, userId, ...)  // 建会话
--   窗口就在「pending 已消费（used_at 非 NULL）」与「会话还没建出来」之间：此刻口令重设事务里那条
--   `UPDATE login_pending SET used_at = now() WHERE used_at IS NULL`（见 0054 配套的
--   completePasswordReset ③b）**命中不到这枚已被本次登录消费掉的 pending**，于是重设照常提交、
--   会话随后照样建出来 ⇒ **重设之后仍留有一枚有效会话**：刚改完口令的人，被一个「用旧凭据走到一半」
--   的登录换出了新会话，吊销形同虚设。
--
-- 为什么用「认证版本号（auth_epoch）」而不是行锁：
--   * 方案是「给每个账号一个单调版本号，重设口令时 +1；签发会话时把'我校验凭据那一刻看到的版本号'
--     作为条件带进那条 INSERT，版本号已变 ⇒ 插不进去 ⇒ 这次会话不签发」。这把「凭据是否已被撤销」
--     变成一个**读路径零成本**的谓词：登录读一次 auth_epoch，建会话在同一条语句里比对，不加锁。
--   * 行锁（在登录关键路径上 SELECT ... FOR UPDATE users 那一行，直到会话建出来）会让**登录关键路径
--     多一次锁**，且同一账号的并发登录会**在这把锁上排队**（第二步的三次 await 被串起来）；而本表要守
--     的恰恰是「凭据被撤销」这种极少发生的事件，用一把常态化压在登录热路径上的锁去防它，代价与收益不对等。
--   * 版本号的代价只有：users 多一个大整数列、重设那条 UPDATE 多一个自增、建会话那条 INSERT 多一个
--     `WHERE auth_epoch = $n` 谓词；**读路径（每个 API 请求的 findSessionUser）逐字不动、零新增查表**。
--
-- 语义约定（落在应用侧，见 portal/src/auth.js#createSession / password-reset.js#completePasswordReset）：
--   * `completePasswordReset` 换口令那条 UPDATE 里 `auth_epoch = auth_epoch + 1`（与 password_hash、
--     must_change_password 同一条语句、同一个事务），使重设**同时**作废此前所有已校验但未落会话的凭据。
--   * `createSession` 收到 `expectedAuthEpoch` 时，用一条 `INSERT ... SELECT ... WHERE auth_epoch=$n
--     RETURNING id` 做成条件插入：认证状态在「读到版本号」与「插入」之间又变了 ⇒ 命中 0 行 ⇒ 返回 null，
--     由登录路径按认证失败（401）处理，不写会话 cookie。**不带该参数时行为逐字不变**（内部签发会话的
--     调用点不受影响）。
--
-- 为什么存量行默认 0：`DEFAULT 0 NOT NULL`，不给任何既有账号造出 NULL；`bigint` 足够（每账号每重设 +1，
--   永不回绕）。存量账号 auth_epoch=0 与「从未重设」同义，首次登录读到 0、带 0 建会话即命中，行为不变。
--
-- 为什么不动 baseline `docs/data/schema.sql`：`portal/src/migrate.js` 对整个 schema.sql 文本算 sha256
--   做 `0000_baseline` 校验，改一个字节 = 现存库全部 `refusing to start`（AGENTS §8.7/§8.8、README）。
--
-- 幂等可重放（deploy/migrations/README.md 单文件约定）：`ALTER TABLE ... ADD COLUMN IF NOT EXISTS`，
--   第二遍是零 DDL 空操作；事务边界归 `portal/src/migrate.js`，故本文件**不写** BEGIN/COMMIT；
--   `SET lock_timeout` 让「被长事务挡住加列」变成可重试的错误，而不是无限期占着启动；
--   末尾 DO 块只读，打印重放证据。

SET lock_timeout = '5s';

ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_epoch bigint NOT NULL DEFAULT 0;

-- 重放证据（纯读）：打印账号总数与已重设过口令（auth_epoch > 0）的账号数；第二遍应与第一遍一致
--   （本迁移不动任何数据，只补一列，重放时两者都不变）。
DO $$
DECLARE n bigint; m bigint;
BEGIN
  SELECT COUNT(*) INTO n FROM users;
  SELECT COUNT(*) INTO m FROM users WHERE auth_epoch > 0;
  RAISE NOTICE '0055: users 共 % 行 / 其中 auth_epoch > 0 的 % 行', n, m;
END $$;
