/**
 * issue #986 片 A / PR #989 返修（建议 2）：管理台审计写侧的**真库腿**。
 *
 * 为什么要有这个文件：`audit-coverage-writes.test.js` 用的是记录型假池——它能钉住
 * 「发出去的 SQL 与参数」，但钉不住两件事（评审原话，已核属实）：
 * ① git-hosts 三动作的审计在**真 PG** 上是否真的落库（假池只回放参数）；
 * ② 单语句 CTE 的原子性在**真 PG** 上的表现——假池里「审计 INSERT 抛」是人为建模，
 *    真库里让审计 INSERT 必然失败（CHECK 约束）才能证明「业务行确实没落库」。
 * 另含 macro-template delete 三分支的审计行数（1/1/0）与 update 的 params 键序假账判据
 * （必修 1 的回归位：键序不同、值相同 ⇒ details 里不许出现 `params`）。
 *
 * ⚠ **无 `TEST_DATABASE_URL` 时整文件 skip（`SKIP_WITHOUT_PG`），不是假通过**：
 *    口径见 `docs/testing.md` §2.2.1 与本目录 `pg-fixture.js`；随手跑：`./scripts/real-db-legs.sh`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createPgFixture, SKIP_WITHOUT_PG } from './pg-fixture.js';
import { createGitHost, updateGitHost, deleteGitHost } from '../src/git-hosts.js';
import { createTemplate, updateTemplate, deleteTemplate, assignTemplate } from '../src/macros.js';
import { ACTIONS } from '../shared/audit-actions.js';

const URL_VALUE = (process.env.TEST_DATABASE_URL || '').trim();
const SKIP = URL_VALUE ? false : SKIP_WITHOUT_PG;
const fixture = URL_VALUE ? createPgFixture(URL_VALUE, { prefix: 'aud986' }) : null;

/** 夹具包一层：用例体只拿 pool（`withFreshDatabase` 跑完整链：baseline → bootstrap → 全部增量）。 */
const withFreshDb = (fn) => fixture.withFreshDatabase(({ pool }) => fn(pool), { log: () => {} });

/** `scheduled-task` 的必填参数（同 `macros.test.js` 的夹具口径；可缺字段不带 ⇒ 由服务端补默认值）。 */
const SCHEDULED_PARAMS = Object.freeze({ at: '09:00', cwd: '/p', task: 't' });

/** 真 `users` 行（audit_log.actor_id 是 FK ⇒ 假池里随便编的 uuid 在这里过不了）。 */
async function seedUser(pool, tag, role = 'admin') {
  const res = await pool.query(
    `INSERT INTO users (login, role_id) VALUES ($1, (SELECT id FROM roles WHERE name = $2)) RETURNING id`,
    [`a986${tag}`, role],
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

test('真库：git-hosts 三动作各写恰好一条审计，actor_id 落库、target/details 形状正确、admin_key 明文不入账',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const actorId = await seedUser(pool, 'gh');
      const KEY_CREATED = 'plain-secret-key-created-986';
      const KEY_UPDATED = 'plain-secret-key-updated-987';

      // ── created：target = 名字（git-hosts 口径是 name，不是 id）
      const created = await createGitHost(pool, {
        name: 'gh-a', provider: 'gitea', base_url: 'https://gitea.example.com', admin_key: KEY_CREATED,
      }, { actorId });
      assert.equal(created.mode, 'minted');
      let rows = await auditRows(pool, ACTIONS.ADMIN_GIT_HOST_CREATED, 'gh-a');
      assert.equal(rows.length, 1, 'created 恰好一行');
      assert.equal(rows[0].actor_id, actorId, 'actor_id 真 users 行落库（FK 过得了）');
      assert.deepEqual(rows[0].details, {
        name: 'gh-a', provider: 'gitea', base_url: 'https://gitea.example.com', mode: 'minted', enabled: true,
      });
      assert.ok(!JSON.stringify(rows[0].details).includes(KEY_CREATED), 'admin_key 明文不出现在 details');

      // ── updated：只记变化的键；admin_key 换值只记 admin_key_replaced 形状
      await updateGitHost(pool, created.id, { name: 'gh-b', enabled: false, admin_key: KEY_UPDATED }, { actorId });
      rows = await auditRows(pool, ACTIONS.ADMIN_GIT_HOST_UPDATED, 'gh-b');
      assert.equal(rows.length, 1, 'updated 恰好一行（target 取 RETURNING 的新名）');
      assert.equal(rows[0].actor_id, actorId);
      assert.deepEqual(rows[0].details, {
        name: { from: 'gh-a', to: 'gh-b' },
        enabled: { from: true, to: false },
        admin_key_replaced: true,
      }, '只记变化的键；mode/provider/base_url 没改不出现');
      const updJson = JSON.stringify(rows[0].details);
      assert.ok(!updJson.includes(KEY_CREATED) && !updJson.includes(KEY_UPDATED), '新旧 admin_key 明文都不入账');
      assert.ok(!('admin_key' in rows[0].details), 'details 里没有 admin_key 键');

      // ── deleted：details 由同一条语句的 jsonb_build_object 从 w 拼出
      await deleteGitHost(pool, created.id, { actorId });
      rows = await auditRows(pool, ACTIONS.ADMIN_GIT_HOST_DELETED, 'gh-b');
      assert.equal(rows.length, 1, 'deleted 恰好一行');
      assert.equal(rows[0].actor_id, actorId);
      assert.deepEqual(rows[0].details, { name: 'gh-b', provider: 'gitea' });

      // 三个动作在账上各一行，一条不多（target 口径：create 记旧名、update/delete 记现名）。
      const total = await pool.query(
        `SELECT action, COUNT(*)::int AS n FROM audit_log GROUP BY action ORDER BY action`);
      assert.deepEqual(total.rows, [
        { action: ACTIONS.ADMIN_GIT_HOST_CREATED, n: 1 },
        { action: ACTIONS.ADMIN_GIT_HOST_DELETED, n: 1 },
        { action: ACTIONS.ADMIN_GIT_HOST_UPDATED, n: 1 },
      ]);
    });
  });

test('真库原子性（评审指假池验不了的那条）：让审计 INSERT 必失败 ⇒ createGitHost 抛、业务行未落库',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const actorId = await seedUser(pool, 'at');
      // 审计 INSERT 必失败：CHECK 约束只禁这个动作（表里既有行不受影响，建约束本身必成）。
      await pool.query(
        `ALTER TABLE audit_log ADD CONSTRAINT audit_legs_boom CHECK (action <> '${ACTIONS.ADMIN_GIT_HOST_CREATED}')`);
      await assert.rejects(
        createGitHost(pool, { name: 'boom', provider: 'gitea', base_url: 'https://boom.example.com' }, { actorId }),
        /audit_legs_boom/,
      );
      const hosts = await pool.query(`SELECT 1 FROM git_hosts WHERE name = 'boom'`);
      assert.equal(hosts.rowCount, 0, '单语句 CTE：审计 INSERT 失败 ⇒ 业务 INSERT 一并回滚，业务行未落库');
      const audits = await pool.query(`SELECT 1 FROM audit_log WHERE action = '${ACTIONS.ADMIN_GIT_HOST_CREATED}'`);
      assert.equal(audits.rowCount, 0, '审计行也确实没进去');
    });
  });

test('真库：macro-template delete 三分支的审计行数 1/1/0（零引用物理删 / 只有订阅物理删 / 已软删再删不写审计）',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const actorId = await seedUser(pool, 'dl');
      const userId = await seedUser(pool, 'dw', 'fde');

      // ── 分支一：零引用 ⇒ 物理删 + 一条审计（夹具构造同 macros.test.js §软删三分支）
      const t1 = await createTemplate(pool, { kind: 'run-review', name: '零引用', scope: 'session' }, { actorId });
      const r1 = await deleteTemplate(pool, { templateId: t1.id, actorId });
      assert.equal(r1.mode, 'deleted');
      assert.equal((await pool.query('SELECT 1 FROM macro_templates WHERE id = $1', [t1.id])).rowCount, 0);
      let rows = await auditRows(pool, ACTIONS.ADMIN_MACRO_TEMPLATE_DELETED, t1.id);
      assert.equal(rows.length, 1, '分支一：物理删 ⇒ 恰好一条审计');
      assert.equal(rows[0].actor_id, actorId);
      assert.deepEqual(rows[0].details, { kind: 'run-review', name: '零引用' });

      // ── 分支二：只有订阅 ⇒ 物理删 + 级联删订阅 + 一条审计
      const t2 = await createTemplate(
        pool, { kind: 'scheduled-task', name: '只有订阅', scope: 'user', params: SCHEDULED_PARAMS }, { actorId });
      const asg = await assignTemplate(pool, { templateId: t2.id, userId });
      const r2 = await deleteTemplate(pool, { templateId: t2.id, actorId });
      assert.equal(r2.mode, 'deleted_with_assignments');
      assert.equal((await pool.query('SELECT 1 FROM macro_templates WHERE id = $1', [t2.id])).rowCount, 0);
      assert.equal((await pool.query('SELECT 1 FROM macro_assignments WHERE id = $1', [asg.id])).rowCount, 0,
        '订阅随 ON DELETE CASCADE 级联消失');
      rows = await auditRows(pool, ACTIONS.ADMIN_MACRO_TEMPLATE_DELETED, t2.id);
      assert.equal(rows.length, 1, '分支二：级联物理删 ⇒ 恰好一条审计');
      assert.equal(rows[0].actor_id, actorId);
      assert.deepEqual(rows[0].details, { kind: 'scheduled-task', name: '只有订阅' });

      // ── 分支三：已软删后再删（no-op）⇒ 不写审计。
      // 软删状态直接 UPDATE deleted_at 造出（不走 deleteTemplate ⇒ 不掺入第一次软删自己的审计，
      // 让「这次删除调用写没写审计」= 该 target 的审计总行数，判读最干净）。
      const t3 = await createTemplate(pool, { kind: 'run-review', name: '已软删', scope: 'session' }, { actorId });
      await pool.query('UPDATE macro_templates SET deleted_at = now() WHERE id = $1', [t3.id]);
      const r3 = await deleteTemplate(pool, { templateId: t3.id, actorId });
      assert.equal(r3.mode, 'soft');
      assert.equal(r3.alreadyDeleted, true, '重复删除幂等 no-op');
      rows = await auditRows(pool, ACTIONS.ADMIN_MACRO_TEMPLATE_DELETED, t3.id);
      assert.equal(rows.length, 0, 'no-op 分支不写审计（no-op 分支与 ROLLBACK 分支都不写，见 deleteTemplate）');
    });
  });

test('真库：update 把 params 写成键序不同、值相同的对象 ⇒ 审计 details 里没有 params（必修 1 假账判据）',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const actorId = await seedUser(pool, 'pm');
      const tpl = await createTemplate(
        pool, { kind: 'scheduled-task', name: '键序假账', scope: 'user', params: SCHEDULED_PARAMS }, { actorId });
      // 库里读回的 params 是 PG jsonb 的键序；`validateKindParams` 保留输入的 JS 键插入序
      // （filled = {...params}，默认值只补缺的）⇒ 把读回值**倒序**回写：值全同、朴素 JSON.stringify 必不同。
      const stored = (await pool.query('SELECT params FROM macro_templates WHERE id = $1', [tpl.id])).rows[0].params;
      const reordered = Object.fromEntries(Object.keys(stored).reverse().map((k) => [k, stored[k]]));
      assert.ok(Object.keys(stored).length >= 2, '前提：params 至少两键');
      assert.deepEqual(stored, reordered, '前提：键序不同、值相同');
      assert.notEqual(JSON.stringify(stored), JSON.stringify(reordered),
        '前提：朴素 JSON.stringify 判「改了」（旧口径正是这样记出假账的）');

      await updateTemplate(pool, { templateId: tpl.id, patch: { params: reordered }, actorId });
      let rows = await auditRows(pool, ACTIONS.ADMIN_MACRO_TEMPLATE_UPDATED, tpl.id);
      assert.equal(rows.length, 1, 'update 恒写一条审计（哪怕 details 是空的 {}）');
      assert.equal(rows[0].actor_id, actorId);
      assert.ok(!('params' in rows[0].details),
        `键序不同、值相同 ⇒ details 里不许出现 params（实际：${JSON.stringify(rows[0].details)}）`);

      // 对照组：真改了值 ⇒ params 必须出现，且 from/to 存**原对象**（不是序列化串）。
      await updateTemplate(pool, { templateId: tpl.id, patch: { params: { ...reordered, at: '10:00' } }, actorId });
      rows = await auditRows(pool, ACTIONS.ADMIN_MACRO_TEMPLATE_UPDATED, tpl.id);
      assert.equal(rows.length, 2);
      const changed = rows[1].details.params;
      assert.ok(changed, '真改了值 ⇒ params 入账');
      assert.equal(typeof changed.to, 'object', 'to 是原对象而非字符串');
      assert.equal(changed.to.at, '10:00');
      assert.equal(changed.from.at, stored.at);
    });
  });
