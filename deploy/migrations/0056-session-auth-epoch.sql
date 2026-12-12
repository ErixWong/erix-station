-- 0056-session-auth-epoch.sql —— 把认证版本号带进会话行与待决登录（issue #1087：#1082 那套 auth_epoch 的三条返修）
--
-- 前置：`0055-users-auth-epoch.sql` 已经给了 `users.auth_epoch`（账号级认证版本号），并把建会话改成了
--   「带期望版本号的条件插入」。本迁移把那枚版本号**落到凭证行上**，让三条各自独立成立的缺陷一次修掉。
--   三列都是 `bigint NOT NULL DEFAULT 0`：存量行 = 0，与「从未重设过口令」同义（存量账号 auth_epoch 也是 0）。
--
-- 用途 #1（**携带**：`login_pending.auth_epoch`）——「口令验过、二因素还没走完」这半程的凭据证明要带上版本号。
--   登录第二步是三个不在一个事务里的 await（verifyTotp / consumePendingToken / createSession）。
--   此前版本是**建会话前现读** `users.auth_epoch`：重设只要落在「口令验证之后、读 epoch 之前」，
--   登录路径读到的就是**重设后的新 epoch** ⇒ 条件插入按新版比对、照样命中 ⇒ 签出一枚**基于旧口令证明**的会话。
--   两步验证同理：重设落在「第一步验证之后、pending 创建之前」，那枚新 pending 不会被重设清除（重设只清它当时的存量）。
--   ⇒ 版本号必须在**凭据验证那一刻**取得并写进 pending 行，第二步消费时原样带回，建会话只认这一枚。
--
-- 用途 #2（**作废**的落点）：口令变更路径（管理员 `resetUserPassword`、自助 `POST /api/me/password`）此前
--   既不 bump epoch、也不作废 `login_pending` ⇒ 账号被盗后管理员重设口令，攻击者手上**未完成**的 pending
--   仍能走完第二步换出会话。本迁移给 `login_pending` 一列，使「作废 pending」与「bump 版本号」能成对落地：
--   作废挡掉尚未消费的 pending，版本号兜住**已经消费、正卡在窗口里**的那次登录（作废那条 UPDATE 看不见它）。
--   （此前只有 `password-reset.js#completePasswordReset` 会 bump，是「只有重设链有防线」的根因。）
--
-- 用途 #3（**读取时兜底**：`login_sessions.auth_epoch`）——挡写偏斜（write skew），这是插入条件挡不住的那一半：
--   `INSERT … SELECT … WHERE auth_epoch = $n` 在 READ COMMITTED 下，插入语句的**快照**取在重设提交之前 ⇒
--   它看到的还是旧 epoch ⇒ 插得进去；而重设那条 `UPDATE login_sessions … WHERE revoked_at IS NULL` 又看不见
--   这笔**未提交**的插入行 ⇒ 两笔都提交后，那枚基于旧凭据的会话活了下来。
--   ⇒ 会话行自己记下「我是按哪一版认证状态签的」，`findSessionUser` 每次读会话都比一次
--   `s.auth_epoch = u.auth_epoch`：版本对不上就是 401。插入条件是**第一道闸**（正常竞态），读取校验是
--   **第二道闸**（快照偏斜），两道都要在，不许以「已有条件插入」为由省掉任何一道。
--
-- 代价与兼容（部署必读）：
--   * 存量会话行落 0。若该账号 `auth_epoch` 也是 0（绝大多数：从未被重设过口令）⇒ 逐字不受影响；
--     若该账号此前已因口令重设而 auth_epoch > 0 ⇒ 它**在 0056 之前**签出的存量会话会在读取时对不上版本 ⇒
--     这些人需要重新登录一次。这些会话本就该在重设时被吊销，被兜底闸挡下是**纠正**而非回归。
--   * 读路径的代价：`findSessionUser` 多加一个已存在列的等值比较（无新增查表、无索引需求，点查本身按
--     `token_hash` 走既有索引）。
--
-- 为什么不动 baseline `docs/data/schema.sql`：`portal/src/migrate.js` 对整个 schema.sql 文本算 sha256
--   做 `0000_baseline` 校验，改一个字节 = 现存库全部 `refusing to start`（AGENTS §8.7/§8.8）。
--
-- 幂等可重放（deploy/migrations/README.md 单文件约定）：两条 `ALTER TABLE … ADD COLUMN IF NOT EXISTS`，
--   第二遍是零 DDL 空操作；事务边界归 `portal/src/migrate.js`，故本文件**不写** BEGIN/COMMIT；
--   `SET lock_timeout` 让「被长事务挡住加列」变成可重试的错误，而不是无限期占着启动；
--   末尾 DO 块只读，打印重放证据。

SET lock_timeout = '5s';

-- #1 携带：待决登录记住「第一步口令验证那一刻」的版本号，第二步消费时原样带回给 createSession。
ALTER TABLE login_pending ADD COLUMN IF NOT EXISTS auth_epoch bigint NOT NULL DEFAULT 0;

-- #3 兜底：会话行记住「我是按哪一版认证状态签的」，findSessionUser 据此在读取时拒掉写偏斜建出的会话。
ALTER TABLE login_sessions ADD COLUMN IF NOT EXISTS auth_epoch bigint NOT NULL DEFAULT 0;

-- ⚠ 存量会话必须**回填**到属主当前的版本号，不能停在默认 0（#1087 复审应修）。
--   反例（真会发生）：某用户在本迁移之前用旧代码自助改过口令 ⇒ `users.auth_epoch` 已是 N>0，
--   之后又用新口令登录、拿到一枚合法会话（旧代码没这列，落库无版本号）。迁移后这枚会话变成 0，
--   而账号是 N ⇒ `findSessionUser` 的 `s.auth_epoch = u.auth_epoch` 判不过 ⇒ **改密后本来活得好好的
--   会话被登出**，直到用户重新登录。那不是我想要的「只拦本该已吊销的会话」。
--   口径：迁移那一刻**还活着**的会话（`revoked_at IS NULL`），一律视为「按属主当前认证状态签发」。
--   历史漏洞（改密时没吊销到的旧会话）本就不因这列而变好或变坏——回填 0 与回填 N 都不改变它的处境，
--   而回填 0 会额外误杀合法会话。
UPDATE login_sessions s
   SET auth_epoch = u.auth_epoch
  FROM users u
 WHERE s.user_id = u.id
   AND s.revoked_at IS NULL
   AND s.auth_epoch <> u.auth_epoch;

-- `login_pending` 反过来：**故意不回填**（保持 0 = fail-closed）。
--   理由：pending 的 TTL 只有几分钟，回填 0 的代价是「部署瞬间正在登录的人要重登一次」；
--   而回填 N 会复活「改密之前建、但旧代码没作废」的 pending —— 那正是 #1082/#1087 要堵的口子。
--   两害相权：让极少数人重登一次，也不让一枚该死的 pending 复活。
--   （新代码写 pending 时自带版本号；这条只影响迁移前遗留的行。）

-- 重放证据（纯读、**不扫业务表**）：#1087 复审应修——原来这里对两表各做两次全表 COUNT(*)，
--   而本迁移的 ALTER 表锁会一直持有到扫描结束（`lock_timeout` 只管「等锁」，不管「持锁后扫多久」），
--   表一大就会把在线实例对这些表的请求长时间阻塞。改用 `pg_class.reltuples`（规划器估算，不扫表）。
DO $$
DECLARE p bigint; q bigint; s bigint; t bigint;
BEGIN
  SELECT reltuples::bigint INTO p FROM pg_class WHERE oid = 'login_pending'::regclass;
  SELECT reltuples::bigint INTO s FROM pg_class WHERE oid = 'login_sessions'::regclass;
  SELECT COUNT(*) INTO q FROM login_pending WHERE auth_epoch > 0;
  SELECT COUNT(*) INTO t FROM login_sessions WHERE auth_epoch > 0;
  RAISE NOTICE '0056: login_pending 约 % 行（auth_epoch > 0 的 % 行）/ login_sessions 约 % 行（auth_epoch > 0 的 % 行）', p, q, s, t;
END $$;
