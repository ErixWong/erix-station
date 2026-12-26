-- 0071-git-light-snapshots.sql —— 「收工灯」快照落库：容器内低权限扫描上报的**事实**（issue #1274，方案 B 第 1 张）
--
-- 背景（决策 D9 → 方案 B）：旧实现在 portal **宿主**以 uid=0 spawn `git status`，而 git 会执行**用户仓库**
--   `.git/config` 里的 `core.fsmonitor` ⇒ 用户可控代码在宿主以 root 执行（#1272 已把这条路径整条摘掉，
--   `GET /api/git-light` 现恒返 ⚪ `snapshot_unavailable`）。方案 B 把「量仓库」搬进容器：容器内低权限
--   扫描 → agentd 经 L3 内部通道上报 → **本迁移**落库 → 读侧（#1276）从库里读事实再算颜色。
--   本单只做**存储与入口**，不含读侧、采集、前端。
--
-- 语义（一条 = 一个 (FDE, 目录) 的「当下事实」）：
--   ① `fde_id uuid REFERENCES users (id) ON DELETE CASCADE`：`fde_id` **就是** `users.id`——本仓既有约定
--      （`port_allocations.fde_id`、`fde_networks` 同口径），不是另一套 id 空间。写侧的值**只能**从容器
--      token 推导（`internal.authenticateContainer`），body 里带 `fde_id`/`user_id` 一律 400，所以这列
--      没有「客户端自称是谁」的入口。`ON DELETE CASCADE`：注销 FDE 后这颗灯再没有读者，留着就是垃圾行。
--   ② `cwd text`：被扫描的目录，形态 `~/projects/<name>`（与 `chat_sessions.cwd` 同一形状、同一校验
--      `sessions.validateSessionCwd`）。存**相对形式**而不是宿主绝对路径：绝对路径会把「宿主目录布局」
--      泄进数据，而且 #890 的教训正是「库里存宿主路径 ⇒ 界面与 runner 各看一份」（三层不一致）。
--      不用外键指 `chat_sessions`：一个目录可以没有会话（新建还没发过消息），也可以被多个会话共用。
--   ③ `version bigint` + PRIMARY KEY (fde_id, cwd)：**每个 (FDE, 目录) 只有一行**，`version` 是这条快照的
--      CAS 计数器（评审 2026-12-25 修订：**保留** CAS，**不要** report_id）。为什么非要有它——上报走的是
--      「尽力而为」的通道，两次上报可能乱序到达（agentd 重试、上一轮扫描慢了一拍）。没有版本时
--      **旧事实会盖掉新事实**，而症状是「灯明明该红却绿了」：这类错没人会去查数据库。有了它，乱序的
--      第二次落在 `WHERE version = EXCLUDED.version - 1` 上 ⇒ 0 行 ⇒ 409 `version_conflict`，采集侧下一轮
--      自然覆盖。⚠ 它是**并发/时序**的正确性闸门，不是幂等台账——上报方不重放同一个 version，
--      所以不需要（本单也**没有**）单独的 `report_id` 幂等表。
--   ④ `facts jsonb CHECK (jsonb_typeof(facts) = 'object')`：扫描结果本体——`partial` / `git_available` /
--      `outer_repo_covered` / `truncated_repos` / `repos[]`（每仓库：`rel`、`branch`、`no_commits`、
--      `has_content`、`nested_count`、`tracked_count`、`untracked_count`、`status_truncated`、`check_state`、
--      `push_state`）。**只装事实，不装颜色**：颜色是「事实 + 用户旋钮」的推导结果，落在库里就会有两份
--      真相（改了旋钮而快照里还写着旧颜色）。值域与白名单在写侧（`portal/src/internal.js`）校验，
--      DB 只保证「是个 object」——与 0036/0046/0048 同一分层理由：**CHECK 一旦写进库，「库里是脏值 ⇒
--      读侧回落」这条判据在真机上再也走不到**。jsonb 而不是逐列展开：`repos` 是变长数组，展开成子表
--      就要为「一次上报 = 一次整体替换」写删旧插新的多语句事务，而 CAS 必须是**单语句**才没有中间态。
--      也不装文件名列表 / diff / remote URL / stderr：那些是别的存储的职责（#359 的既有口径），
--      本表单条目标题 ≤20 仓库 × ~200 B，够不上下限流（请求体上限 64 KiB）。
--   ⑤ `received_at timestamptz`：**服务端**时钟写的「服务器收到这一份的时刻」（`statement_timestamp()`），
--      不接受客户端值——扫描端的时间可能整体偏掉，而「这盏灯多久没更新了」必须是可信的。
--
-- 数据处置：**零存量数据**（新表），不回填、不改任何既有列。易失状态：这一行随时可以被下一轮上报整体
--   覆盖，删掉也只是让灯回到 ⚪「没判」，**不产生错误承诺**（D9 硬口径：绿是承诺，没判就不能承诺）。
--
-- 回滚（`DROP TABLE`，零数据损失）：
--     DROP TABLE IF EXISTS git_light_snapshots;
--   顺序上没有依赖需要处理：`facts` 是 jsonb（无表达式索引依赖），FK 在**本表这一侧**（指向 `users`），
--   删本表不会碰 `users` 任何东西；全仓没有任何视图/物化视图/函数引用本表（新表，尚不存在读者）。
--   代价 = 上报侧（#1275）与读侧（#1276）在回滚后各自失败一次：`PUT /api/internal/git-light` 500（表不存在），
--   `GET /api/git-light` 维持 ⚪ 不变（它现在根本不读库）。两者都不需要人工介入。
--
-- 幂等可重放（deploy/migrations/README.md 单文件约定）：
--   * `CREATE TABLE IF NOT EXISTS` 第二遍是零 DDL 空操作；主键与 CHECK 都随建表语句内联（同一条语句，
--     跳过建表 = 连约束一起跳过，不存在「表在但约束缺」的中间态）。
--   * 事务边界归 `portal/src/migrate.js`（每个迁移文件跑在一个 `BEGIN` … `COMMIT` 里），故本文件**不写**
--     BEGIN/COMMIT；超时用 **`SET LOCAL`**（裸 `SET` 是会话级，池化连接带着它回池会影响别人的 DDL）。
--     末尾 DO 块只读，打印重放证据。
--
-- 为什么不动 baseline `docs/data/schema.sql`：`portal/src/migrate.js` 对整份 schema.sql 文本算 sha256 做
--   `0000_baseline` 校验，改一个字节 = 现存库全部 `refusing to start`（AGENTS §8.7/§8.8；先例 0003/0041/0057/0069/0070）。

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS git_light_snapshots (
  fde_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  cwd         text NOT NULL,
  version     bigint NOT NULL,
  facts       jsonb NOT NULL CHECK (jsonb_typeof(facts) = 'object'),
  received_at timestamptz NOT NULL,
  PRIMARY KEY (fde_id, cwd)
);

-- 重放证据（纯读）：第二遍应与第一遍一致（本迁移不动数据）。
DO $$
DECLARE has_tbl boolean; has_pk boolean; has_fk boolean; n bigint;
BEGIN
  SELECT EXISTS (SELECT 1 FROM information_schema.tables
                  WHERE table_schema = 'public' AND table_name = 'git_light_snapshots') INTO has_tbl;
  SELECT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'git_light_snapshots'::regclass AND contype = 'p') INTO has_pk;
  SELECT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'git_light_snapshots'::regclass AND contype = 'f') INTO has_fk;
  SELECT COUNT(*) INTO n FROM git_light_snapshots;
  RAISE NOTICE '0071: git_light_snapshots 存在 = % / 主键 = % / FK = % / 快照 % 行', has_tbl, has_pk, has_fk, n;
END $$;
