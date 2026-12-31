/**
 * issue #986 片 A3：用户管理审计写侧的**真库腿**（`admin.user_updated` 的 `changes` + 建用户同事务）。
 *
 * 为什么要有这个文件（口径同 `audit-writes-real-db.test.js` / `upload-settings-real-db.test.js`）：
 * `admin.test.js` 的记录型假池能钉住「发出去的 SQL 与参数」，但钉不住两件事——
 * ① `admin.user_updated` 的 `details.changes` 在**真 PG 的 jsonb** 上是否真的落成 `{from:false,to:true}`
 *    （假池只回放参数，jsonb 往返、`undefined` 被 `JSON.stringify` 丢弃这类失真只有真库能暴露）；
 * ② 「建用户审计挪进 COMMIT 前」的**原子性**在真 PG 上是否真的成立——假池里「审计 INSERT 抛」是人为
 *    建模，真库里让审计 INSERT 必然失败（`CHECK` 约束）才能证明「用户行确实随 `ROLLBACK` 一起消失」。
 *
 * ⚠ **无 `TEST_DATABASE_URL` 时整文件 skip（`SKIP_WITHOUT_PG`），不是假通过**：
 *    口径见 `docs/testing.md` §2.2.1 与本目录 `pg-fixture.js`；随手跑：`./scripts/real-db-legs.sh`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createPgFixture, SKIP_WITHOUT_PG } from './pg-fixture.js';
import { deleteUser, updateUser, writeUserCreatedAudit, createUser } from '../src/admin.js';

const URL_VALUE = (process.env.TEST_DATABASE_URL || '').trim();
const SKIP = URL_VALUE ? false : SKIP_WITHOUT_PG;
const fixture = URL_VALUE ? createPgFixture(URL_VALUE, { prefix: 'audu986' }) : null;

const withFreshDb = (fn) => fixture.withFreshDatabase(({ pool }) => fn(pool), { log: () => {} });

/** 真 `users` 行（audit_log.actor_id 是 FK ⇒ 假池里随便编的 uuid 在这里过不了）。 */
async function seedUser(pool, tag, role = 'admin') {
  const res = await pool.query(
    `INSERT INTO users (login, role_id) VALUES ($1, (SELECT id FROM roles WHERE name = $2)) RETURNING id`,
    [`au986${tag}`, role],
  );
  return res.rows[0].id;
}

/** 按 action+target 取审计行（details 是 jsonb，pg 驱动已解析为对象）。 */
async function auditRows(pool, action, target) {
  const res = await pool.query(
    `SELECT actor_id, action, target, details FROM audit_log WHERE action = $1 AND target = $2 ORDER BY id`,
    [action, target],
  );
  return res.rows;
}

test('真库：updateUser 改 mail_otp_enabled ⇒ audit_log 里 changes.mail_otp_enabled 是 {from:false,to:true}',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const actorId = await seedUser(pool, 'act');
      // 目标用户：显式把 mail_otp_enabled 落成 false（不靠 DEFAULT），from 侧才是铁板钉钉的 false；
      // 带 email ⇒ 通过 updateUser「开开关须先有邮箱」的交叉校验（admin.js:567 那条守卫）。
      const targetId = (await pool.query(
        `INSERT INTO users (login, role_id, email, mail_otp_enabled) VALUES ($1, (SELECT id FROM roles WHERE name = 'fde'), $2, false) RETURNING id`,
        ['au986tgt', 'tgt@erix.test'],
      )).rows[0].id;

      await updateUser(pool, targetId, { mail_otp_enabled: true }, { actorId });

      const rows = await auditRows(pool, 'admin.user_updated', 'au986tgt');
      assert.equal(rows.length, 1, `admin.user_updated 恰好一行，实得 ${rows.length}`);
      const details = rows[0].details;
      assert.ok(!('fields' in details), 'details 不再含 fields 键');
      // 真 jsonb 往返后：changes 只有真正改动的 mail_otp_enabled，且读得出 false→true。
      assert.deepEqual(
        Object.keys(details.changes), ['mail_otp_enabled'],
        '只收录真正改动的字段，没改的一律不出现',
      );
      assert.deepEqual(
        details.changes.mail_otp_enabled, { from: false, to: true },
        `真库读得出「开关从 false 变成 true」，实得 ${JSON.stringify(details.changes.mail_otp_enabled)}`,
      );
    });
  });

test('真库：建用户审计与用户 INSERT 同事务、审计 INSERT 失败 ⇒ ROLLBACK ⇒ 用户行不存在',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const actorId = await seedUser(pool, 'ct');
      // 让 admin.user_created 的审计 INSERT 在**真库**必然失败（CHECK 违反，SQLSTATE 23514）。
      await pool.query(
        `ALTER TABLE audit_log ADD CONSTRAINT aud986_fail_user_created CHECK (action <> 'admin.user_created')`,
      );

      // 复刻 http.js 建用户的顺序：BEGIN → createUser(deferAudit) → 同一 client 上写审计（COMMIT 之前）。
      const client = await pool.connect();
      let committed = false;
      try {
        await client.query('BEGIN');
        const created = await createUser(client, {
          actorId, login: 'au986zoe', display_name: 'Zoe', password: 'correct-horse-battery-staple-9',
          email: 'zoe@erix.test', fde_name: 'au986zoe', deferAudit: true,
        });
        await writeUserCreatedAudit(client, {
          actorId, login: created.user.login, fde_name: created.user.fde_name, reactivated: created.reactivated,
        });
        await client.query('COMMIT');
        committed = true;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        assert.equal(committed, false, '审计写失败后不应走到 COMMIT');
        assert.ok(err && (err.code === '23514' || /check constraint/i.test(String(err.message))),
          `应因 CHECK 违反（23514）抛错，实得 code=${err?.code} msg=${err?.message}`);
      } finally {
        client.release();
      }

      assert.equal(committed, false, '审计 INSERT 必须失败 ⇒ committed 恒为 false');
      const still = await pool.query(`SELECT 1 FROM users WHERE login = 'au986zoe'`);
      assert.equal(still.rows.length, 0, '审计失败 ⇒ 用户不得落库（同事务 ROLLBACK，真库实证）');
      const audits = await pool.query(`SELECT 1 FROM audit_log WHERE action = 'admin.user_created'`);
      assert.equal(audits.rows.length, 0, '审计写失败 ⇒ 不得有 admin.user_created 行');
    });
  });

test('真库：updateUser 审计 INSERT 失败 ⇒ ROLLBACK ⇒ mail_otp_enabled 仍是旧值（同事务实证，评审必修）',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const actorId = await seedUser(pool, 'rb');
      // 目标用户：显式把 mail_otp_enabled 落成 false（不靠 DEFAULT），旧值铁板钉钉；
      // 带 email ⇒ 通过 updateUser「开开关须先有邮箱」的交叉校验。
      const targetId = (await pool.query(
        `INSERT INTO users (login, role_id, email, mail_otp_enabled) VALUES ($1, (SELECT id FROM roles WHERE name = 'fde'), $2, false) RETURNING id`,
        ['au986rbtgt', 'rbtgt@erix.test'],
      )).rows[0].id;

      // 让 admin.user_updated 的审计 INSERT 在**真库**必然失败（CHECK 违反，SQLSTATE 23514）。
      await pool.query(
        `ALTER TABLE audit_log ADD CONSTRAINT aud986_fail_user_updated CHECK (action <> 'admin.user_updated')`,
      );

      // updateUser 现在自开事务：BEGIN → SELECT … FOR UPDATE → UPDATE → 严格审计（此处必爆）→ COMMIT。
      // 审计爆 ⇒ 函数必须向上抛，且 UPDATE 随 ROLLBACK 一起撤销。
      await assert.rejects(
        () => updateUser(pool, targetId, { mail_otp_enabled: true }, { actorId }),
        (err) => err && (err.code === '23514' || /check constraint/i.test(String(err.message))),
        '审计写失败必须抛（不再吞错），实得应为 23514 CHECK 违反',
      );

      // 真库实证同事务：用户修改必须随审计一起回滚，mail_otp_enabled 仍是旧值 false。
      const after = await pool.query(`SELECT mail_otp_enabled FROM users WHERE id = $1`, [targetId]);
      assert.equal(after.rows[0].mail_otp_enabled, false,
        `审计失败 ⇒ mail_otp_enabled 必须仍是旧值 false（同事务 ROLLBACK），实得 ${after.rows[0].mail_otp_enabled}`);
      const audits = await pool.query(
        `SELECT 1 FROM audit_log WHERE action = 'admin.user_updated' AND target = 'au986rbtgt'`,
      );
      assert.equal(audits.rows.length, 0, '审计失败 ⇒ 不得有 admin.user_updated 行');
    });
  });

test('真库（#986 片 A4 四轮评审必修3）：deleteUser 审计 INSERT 失败 ⇒ ROLLBACK ⇒ 用户 status 仍是 active（同事务实证）',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const actorId = await seedUser(pool, 'delf', 'fde');
      // 目标：fde、无 fde_name、无资源 ⇒ deleteUser 走「立即禁用」分支（非 offboarding），写 admin.user_disabled。
      const targetId = (await pool.query(
        `INSERT INTO users (login, role_id, status) VALUES ($1, (SELECT id FROM roles WHERE name = 'fde'), 'active') RETURNING id`,
        ['au986deltgt'],
      )).rows[0].id;

      // 让 admin.user_disabled 的审计 INSERT 在**真库**必然失败（CHECK 违反，SQLSTATE 23514）。
      await pool.query(
        `ALTER TABLE audit_log ADD CONSTRAINT aud986_fail_user_disabled CHECK (action <> 'admin.user_disabled')`,
      );

      // deleteUser 现在自开事务：BEGIN → SELECT…FOR UPDATE → UPDATE disabled → 撤会话/令牌 → 严格审计（此处必爆）→ COMMIT。
      // 审计爆 ⇒ 函数必须向上抛，且停用 UPDATE 随 ROLLBACK 一起撤销。
      await assert.rejects(
        () => deleteUser(pool, {
          actorId, userId: targetId, config: { userSpaceRoot: '/nonexistent-delf-legs' }, log: { warn() {} },
        }),
        (err) => err && (err.code === '23514' || /check constraint/i.test(String(err.message))),
        '审计写失败必须抛（不再吞错），实得应为 23514 CHECK 违反',
      );

      const after = await pool.query(`SELECT status FROM users WHERE id = $1`, [targetId]);
      assert.equal(after.rows[0].status, 'active',
        `审计失败 ⇒ status 必须仍是 active（同事务 ROLLBACK），实得 ${after.rows[0].status}`);
      const audits = await pool.query(
        `SELECT 1 FROM audit_log WHERE action = 'admin.user_disabled' AND target = 'au986deltgt'`,
      );
      assert.equal(audits.rows.length, 0, '审计失败 ⇒ 不得有 admin.user_disabled 行');
    });
  });

test('真库（#986 A4 必修2）：两名 active admin 被并发各降级一个 ⇒ 恰一个成功、一个 409 last_admin（invariant 不破）',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      // actor 必须是**非 admin**（seedUser 缺省 role='admin' ⇒ 会把 actor 也变成 active admin，
      // 那就变成「三名 admin 里降级两名、还剩 actor」⇒ 两条都合法成功）。这里把库里 active admin
      // 集合**恰好**锁成下面要并发降级的那两名。
      const actorId = await seedUser(pool, 'adv', 'fde');
      // 仅剩的两名 active admin（显式写 status='active'，不靠 DEFAULT）。
      const adminCols = `INSERT INTO users (login, role_id, status) VALUES ($1, (SELECT id FROM roles WHERE name = 'admin'), 'active') RETURNING id`;
      const admin1 = (await pool.query(adminCols, ['au986ad1'])).rows[0].id;
      const admin2 = (await pool.query(adminCols, ['au986ad2'])).rows[0].id;

      // 两个连接同时各把一名 admin 降级。updateUser 各自 pool.connect() 自开事务；
      // 事务级 advisory lock（LAST_ADMIN_LOCK_KEY）由 PG 强制串行：拿到锁者先提交，
      // 另一个的 UPDATE 语句快照读到「已没别的 active admin」⇒ WHERE 过滤 ⇒ 0 行 ⇒ 409 last_admin。
      //
      // ⚠ 诚实口径（三轮评审建议2）：**这条只验「该时序下的结果」，不是「锁机制必要性的证明」**。
      //   并发调度不可控：去掉 advisory lock 后，updateUser 的 lastAdminGuard（EXISTS 写在 UPDATE 的
      //   WHERE 里、共用语句快照）在该时序下也**可能**恰好拦住第二个（上一轮实测就是这种「仍绿」）——
      //   那只能说明「这个具体交错下不变量没破」，不能反证锁可省。锁的**必要性**由**单测的顺序断言**
      //   覆盖（`admin.test.js` #986 A4：advisory lock 必须出现在 UPDATE 之前、且带固定键位参数）；
      //   本条的真库价值是「在真 PG 的 MVCC/行锁下，不变量确实不会被并发清空」这条端到端兜底。
      const settled = await Promise.allSettled([
        updateUser(pool, admin1, { role: 'fde' }, { actorId }),
        updateUser(pool, admin2, { role: 'fde' }, { actorId }),
      ]);
      const rejected = settled.filter((r) => r.status === 'rejected');
      const fulfilled = settled.filter((r) => r.status === 'fulfilled');
      assert.equal(fulfilled.length, 1, `应恰一个成功，实成 ${fulfilled.length}`);
      assert.equal(rejected.length, 1, `应恰一个被拒，实拒 ${rejected.length}`);
      assert.equal(rejected[0].reason?.code, 'last_admin',
        `被拒的那个必须是 409 last_admin，实得 code=${rejected[0].reason?.code}`);
      assert.equal(rejected[0].reason?.httpStatus, 409, 'last_admin 应是 409');

      // 不变量的终极判据：库里 active admin 至少还剩一名。
      const stillAdmin = await pool.query(
        `SELECT count(*)::int AS n FROM users WHERE role_id = (SELECT id FROM roles WHERE name = 'admin') AND status = 'active'`,
      );
      assert.ok(stillAdmin.rows[0].n >= 1,
        `active admin 集合不得被并发清空（最后一名 admin 不变量），实剩 ${stillAdmin.rows[0].n}`);
    });
  });

test('真库（#986 A4 必修）：两名 active admin 被并发各 deleteUser 对方 ⇒ 恰一个成功、一个 409 last_admin（deleteUser 与 updateUser 共用同一把锁）',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      // actor 必须是**非 admin**（否则 actor 自己也是 active admin ⇒ 库里剩三人、两条都合法成功）。
      const actorId = await seedUser(pool, 'dlv', 'fde');
      // 仅剩的两名 active admin：无 fde_name / 无资源 ⇒ deleteUser 走直接停用分支（非 offboarding）。
      const adminCols = `INSERT INTO users (login, role_id, status) VALUES ($1, (SELECT id FROM roles WHERE name = 'admin'), 'active') RETURNING id`;
      const admin1 = (await pool.query(adminCols, ['au986dl1'])).rows[0].id;
      const admin2 = (await pool.query(adminCols, ['au986dl2'])).rows[0].id;

      // 两个连接同时各把一名 admin 停用。deleteUser 各自 pool.connect() 自开事务；目标行 FOR UPDATE
      // 锁的是**不同**行（互不阻塞）、self_delete 因 actor≠target 拦不住 ⇒ 靠复用 updateUser 那把
      // 事务级 advisory lock（LAST_ADMIN_LOCK_KEY）串行：拿到锁者先提交，另一个锁内 count 除自己外
      // active admin 归 0 ⇒ 抛 last_admin ⇒ ROLLBACK，目标仍是 active。
      //
      // ⚠ 诚实口径（四轮评审建议2，与上面 updateUser 并发用例同口径）：**这条只验「该时序下的结果」，
      //   不是「锁机制必要性的证明」**。并发调度不可控：去掉 advisory lock 后，两条 deleteUser 也
      //   **可能**恰好一提交一回滚而仍是「一成功一被拒」——那只能说明这个具体交错下不变量没破，不能
      //   反证锁可省（无同步屏障 ⇒ 去掉锁也可能绿）。锁的**必要性**由**单测的顺序断言**覆盖
      //   （`admin.test.js` #986 A4：advisory lock 必须出现在停用之前、且带固定键位 74452313）；本条的
      //   真库价值是「在真 PG 的 MVCC/行锁下，不变量确实不会被并发清空」这条端到端兜底。
      const dl = (userId) => deleteUser(pool, {
        actorId, userId, config: { userSpaceRoot: '/nonexistent-dl-legs' }, log: { warn() {} },
      });
      const settled = await Promise.allSettled([dl(admin1), dl(admin2)]);
      const rejected = settled.filter((r) => r.status === 'rejected');
      const fulfilled = settled.filter((r) => r.status === 'fulfilled');
      assert.equal(fulfilled.length, 1, `应恰一个成功，实成 ${fulfilled.length}`);
      assert.equal(rejected.length, 1, `应恰一个被拒，实拒 ${rejected.length}`);
      assert.equal(rejected[0].reason?.code, 'last_admin',
        `被拒的那个必须是 409 last_admin，实得 code=${rejected[0].reason?.code}`);
      assert.equal(rejected[0].reason?.httpStatus, 409, 'last_admin 应是 409');

      const stillAdmin = await pool.query(
        `SELECT count(*)::int AS n FROM users WHERE role_id = (SELECT id FROM roles WHERE name = 'admin') AND status = 'active'`,
      );
      assert.ok(stillAdmin.rows[0].n >= 1,
        `active admin 集合不得被并发清空（deleteUser 侧），实剩 ${stillAdmin.rows[0].n}`);
    });
  });
