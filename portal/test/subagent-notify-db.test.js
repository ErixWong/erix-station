/**
 * issue #1303 T10：`subagent-notify.js` 的**真库**用例（评审四轮的教训：假池只做字符串匹配，
 * 整条投递路径的 SQL 参数错位/类型复用在假池里全绿、在真库 16 上直接报错）。
 *
 * ⚠ **无 `TEST_DATABASE_URL` 时整文件 skip（`SKIP_WITHOUT_PG`），不是假通过**：
 *   `TEST_DATABASE_URL=postgres://user:pw@127.0.0.1:5432/postgres node --test portal/test/subagent-notify-db.test.js`
 * 夹具 `createPgFixture` 会建一次性库并跑完整链（baseline → bootstrap → 全部增量），所以这里的
 * 表结构、CHECK、部分索引、FK 与生产同源——不是我在测试里手抄的简化版。
 *
 * 分工：`subagent-notify.test.js` 钉「形状与分支」（假池、快、无 PG 也能跑，并带 `$n` ↔ 参数自检）；
 * 本文件钉「真 PG 上真的能执行、锁与唯一约束真的是那个行为」。
 */
import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPgFixture, SKIP_WITHOUT_PG } from './pg-fixture.js';
import {
  recordSubagentTerminalNotification, deliverPendingNotifications, listPendingParentSessions,
  discardPendingNotifications, buildNotificationPrompt, NOTIFY_PROMPT_MAX_CHARS, measureUnits,
} from '../src/subagent-notify.js';

const URL_VALUE = (process.env.TEST_DATABASE_URL || '').trim();
const SKIP = URL_VALUE ? false : SKIP_WITHOUT_PG;
const fixture = URL_VALUE ? createPgFixture(URL_VALUE, { prefix: 't10n' }) : null;
const withFreshDb = (fn) => fixture.withFreshDatabase(({ pool }) => fn(pool), { log: () => {} });

/** 收集 warn：投递器会把意外吞成 `{blocked:'deliver_error'}`，不收集就看不见真库报的是什么。 */
function collectLog() {
  const warns = [];
  return { log: { info: () => {}, warn: (m) => warns.push(String(m)), error: (m) => warns.push(String(m)) }, warns };
}

/** 投递侧的最小 deps：`postMessage` 与正文读取是真库外的东西（建 run 走 agentd claim，本文件不测那段）。 */
function okDeps({ boomTimes = 0, texts = new Map(), realText = false } = {}) {
  const posted = [];
  let left = boomTimes;
  return {
    posted,
    deps: {
      postMessage: async (_pool, args) => {
        posted.push(args);
        if (left > 0) {
          left -= 1;
          throw Object.assign(new Error('connection reset'), { code: 'connection_reset' });
        }
        // 真库里 `delivered_run_id` 是 **FK → runs(id)**：桩必须建一条真的 run 行，不能凭空给 uuid
        // （假池里 'run-1' 也能过，正是本文件存在的理由）。这一条同时验了「synthetic run 能落库」。
        const runId = (await _pool.query(
          `INSERT INTO runs (id, session_id, status, trigger_kind)
           VALUES (gen_random_uuid(), $1, 'queued', 'synthetic') RETURNING id`,
          [args.sessionId])).rows[0].id;
        return { run: { id: runId }, message: { id: crypto.randomUUID() } };
      },
      // 默认注入桩；`realText: true` 时不注入 ⇒ 走模块默认的 `session-text.fetchRunAssistantText`（真读库）
      ...(realText ? {} : { fetchRunAssistantText: async (_pool, { runId }) => ({ text: texts.get(runId) ?? '子正文' }) }),
      notifyQueueUpdate: async () => {},
      // 幂等台账自己有测试；这里只把它当「同事务记账」的黑洞，避免把 ledger 的表结构牵扯进来
      executeWithIdempotency: async (_p, _meta, fn) => {
        const fresh = await fn(async () => {});
        return { replayed: false, statusCode: fresh.statusCode, response: fresh.response };
      },
    },
  };
}

/** 一条完整的父子链：用户 + 容器 + 父会话与父 run + 后台子会话与子 run。 */
async function seedFamily(pool, { background = true, childStatus = 'finished', blockedAt = null, container = { status: 'running', token: 'tok-1' } } = {}) {
  // 0064 起 `users.role_id` 是 NOT NULL 的 FK（角色表）⇒ 造行必须带角色（仓内 *-db 测试同口径）
  const uid = (await pool.query(
    `INSERT INTO users (login, role_id)
     VALUES ($1, (SELECT id FROM roles WHERE name = 'user'
                  UNION ALL SELECT id FROM roles WHERE name = 'fde' LIMIT 1))
     RETURNING id`,
    [`t10n${Math.random().toString(36).slice(2, 10)}`])).rows[0].id;
  const containerId = (await pool.query(
    `INSERT INTO containers (user_id, fde_name, container_name, image, agent_version, status)
     VALUES ($1, $2, $3, $4, 'v1', $5) RETURNING id`,
    [uid, `fde-${Math.random().toString(36).slice(2, 9)}`, `c-${Math.random().toString(36).slice(2, 9)}`,
      `img-${Math.random().toString(36).slice(2, 8)}`, container.status],
  )).rows[0].id;
  // #1345：投递就绪判据的“有令牌”那半 = api_tokens(kind='container', 未吊销)。token 为 null ⇒ 不插（不算就绪）。
  if (container.token != null) {
    await pool.query(
      `INSERT INTO api_tokens (user_id, name, token_hash, kind, container_id)
       VALUES ($1, NULL, $2, 'container', $3)`,
      [uid, crypto.randomUUID(), containerId],
    );
  }
  const parent = (await pool.query(
    `INSERT INTO chat_sessions (user_id, kind, status, title, notify_blocked_at)
     VALUES ($1, 'main', 'active', '父会话', $2) RETURNING id`, [uid, blockedAt])).rows[0].id;
  const parentRun = (await pool.query(
    `INSERT INTO runs (id, session_id, status) VALUES (gen_random_uuid(), $1, 'finished') RETURNING id`,
    [parent])).rows[0].id;
  const child = (await pool.query(
    `INSERT INTO chat_sessions (user_id, kind, status, title, parent_session_id, parent_run_id)
     VALUES ($1, 'subagent', 'active', '后台子会话', $2, $3) RETURNING id`, [uid, parent, parentRun])).rows[0].id;
  // `runs.id` 无默认（迁移里是 uuid 主键由应用给），`background` 由 0073 加列 ⇒ 都显式写
  const childRun = (await pool.query(
    `INSERT INTO runs (id, session_id, status, trigger_kind, background)
     VALUES (gen_random_uuid(), $1, $2, 'subagent', $3) RETURNING id`,
    [child, childStatus, background])).rows[0].id;
  return { uid, containerId, parent, parentRun, child, childRun };
}

const noticeRow = async (pool, childRunId) => (await pool.query(
  `SELECT status, outcome, delivery_nonce, delivery_batch_id, delivery_key, delivery_prompt, delivered_run_id
     FROM subagent_run_notifications WHERE child_run_id = $1`, [childRunId])).rows[0];

test('真库：终态同事务落 pending、重复终态幂等、非后台子与前台子都不落', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const bg = await seedFamily(pool);
    assert.equal(await recordSubagentTerminalNotification(pool, bg.childRun), true, '后台子终态要落一条');
    assert.equal(await recordSubagentTerminalNotification(pool, bg.childRun), false, '同一次终态第二次调用不重复插（主键幂等）');
    const row = await noticeRow(pool, bg.childRun);
    assert.equal(row.status, 'pending');
    assert.equal(row.outcome.status, 'finished', 'outcome 是库内事实的摘要');

    const fg = await seedFamily(pool, { background: false });
    assert.equal(await recordSubagentTerminalNotification(pool, fg.childRun), false, '前台子的结果在 delegate 里，不再通知第二遍');
    assert.equal((await pool.query(`SELECT 1 FROM subagent_run_notifications WHERE child_run_id = $1`, [fg.childRun])).rowCount, 0);

    // 终态产出点与通知落点同事务：回滚 ⇒ 不留通知（这里用显式事务演「终态写入被回滚」）
    const rb = await seedFamily(pool);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE runs SET status = 'failed', termination = $2::jsonb WHERE id = $1`,
        [rb.childRun, JSON.stringify({ reason: 'errored' })]);
      await recordSubagentTerminalNotification(client, rb.childRun);
      await client.query('ROLLBACK');
    } finally { client.release(); }
    assert.equal((await pool.query(`SELECT 1 FROM subagent_run_notifications WHERE child_run_id = $1`, [rb.childRun])).rowCount, 0,
      '回滚后不得留下通知行');
  });
});

test('真库：写侧 INSERT 在父会话行上加锁，并行的停父赢（EPQ 重判 ⇒ 不落 pending）', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const f = await seedFamily(pool);
    const blocker = await pool.connect();
    let settled = 'pending';
    try {
      await blocker.query('BEGIN');
      // 与 stopSessionOnce 同一把锁：父会话行
      await blocker.query('SELECT id FROM chat_sessions WHERE id = $1 FOR UPDATE', [f.parent]);
      const inflight = recordSubagentTerminalNotification(pool, f.childRun).then((v) => { settled = v; return v; });
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(settled, 'pending', '父行被锁住时写侧必须等待，而不是先插了再说');
      // 停父在这期间提交：丢弃 + 写下 notify_blocked_at
      await blocker.query(`UPDATE chat_sessions SET notify_blocked_at = now() WHERE id = $1`, [f.parent]);
      await blocker.query('COMMIT');
      assert.equal(await inflight, false, '拿到锁后按最新行版本重判 ⇒ 这条本应丢弃的旧通知不落库');
      assert.equal((await pool.query(`SELECT 1 FROM subagent_run_notifications WHERE child_run_id = $1`, [f.childRun])).rowCount, 0);
    } finally {
      try { await blocker.query('ROLLBACK'); } catch { /* 已 COMMIT */ }
      blocker.release();
    }
  });
});

test('真库：定批 → 认领 → 记账四条语句真能执行；过期认领重投；可重试失败退回 pending 且批次保留', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const f = await seedFamily(pool);
    const { log, warns } = collectLog();

    // ① 正常投递：定批用 $1..$6、认领用 $1..$2（四轮 BLOCKER 1/2 的编号就钉在这两条的真实执行上）
    assert.equal(await recordSubagentTerminalNotification(pool, f.childRun), true, '先要有一条待投通知');
    const d1 = okDeps();
    const out1 = await deliverPendingNotifications(pool, { sessionId: f.parent, deps: d1.deps, log });
    assert.deepEqual(warns, [], '投递路径不该有被吞掉的意外：' + warns.join(' | '));
    assert.equal(out1?.delivered, 1, JSON.stringify(out1));
    assert.ok(out1.runId, '回的就是 postMessage 建的 run id');
    const synth = (await pool.query(
      `SELECT count(*)::int AS c FROM runs WHERE session_id = $1 AND trigger_kind = 'synthetic'`, [f.parent])).rows[0].c;
    assert.equal(synth, 1, '一批通知只起一个 synthetic run');
    let row = await noticeRow(pool, f.childRun);
    assert.equal(row.status, 'delivered');
    assert.equal(row.delivery_batch_id, null, '投递成功要清批次');
    assert.equal(row.delivery_key, null);
    assert.ok(row.delivered_run_id, 'delivered_run_id 落库');

    // ② 过期认领重投：把行改回「delivering + claimed_at 很旧 + 没定批」的形状（崩在定批之前）
    await recordSubagentTerminalNotification(pool, f.childRun);   // 已被 delivered ⇒ 主键冲突不再插，用第二条子终态代替
    const f2 = await seedFamily(pool);
    await recordSubagentTerminalNotification(pool, f2.childRun);
    await pool.query(
      `UPDATE subagent_run_notifications
          SET status = 'delivering', claimed_at = now() - interval '3 hours',
              delivery_batch_id = NULL, delivery_key = NULL, delivery_prompt = NULL, delivery_nonce = NULL
        WHERE child_run_id = $1`, [f2.childRun]);
    const d2 = okDeps();
    const out2 = await deliverPendingNotifications(pool, { sessionId: f2.parent, deps: d2.deps, log });
    assert.deepEqual(warns, [], warns.join(' | '));
    assert.equal(out2?.delivered, 1, JSON.stringify(out2), '过期认领要能被重投');
    assert.ok(d2.posted[0].content.includes(`sub-${f2.child}`), '重投的正文里要有这条子（模型面 id = sub-<childSessionId>）');

    // ③ 可重试失败：退回 pending 且**批次保留**（重投才谈得上逐字复现）
    const f3 = await seedFamily(pool);
    await recordSubagentTerminalNotification(pool, f3.childRun);
    const d3 = okDeps({ boomTimes: 1 });
    const out3 = await deliverPendingNotifications(pool, { sessionId: f3.parent, deps: d3.deps, log });
    assert.equal(out3?.blocked, 'connection_reset', JSON.stringify(out3));
    let kept = await noticeRow(pool, f3.childRun);
    assert.equal(kept.status, 'pending', '可重试的失败要退回 pending');
    assert.ok(kept.delivery_batch_id && kept.delivery_key && kept.delivery_prompt, '批次定义必须留住');
    const firstPrompt = kept.delivery_prompt;
    // 用户在子的会话里改了标题：重投必须用库里那份正文（同键同体才命中回放）
    await pool.query(`UPDATE chat_sessions SET title = '被改掉的标题' WHERE id = $1`, [f3.child]);
    const d3b = okDeps();
    const out3b = await deliverPendingNotifications(pool, { sessionId: f3.parent, deps: d3b.deps, log });
    assert.equal(out3b?.delivered, 1, JSON.stringify(out3b));
    assert.equal(d3b.posted[0].content, firstPrompt, '重投逐字复用库里的 prompt，不重读可改的标题');
  });
});

test('真库：候选 SQL 按「容器现在能被领走」筛；停父丢弃后零新 run；满额批次落库不超长', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { log, warns } = collectLog();

    // 容器 stopped ⇒ 候选集为空（周期扫与投递闸用同一条谓词，这是它的真库面）
    const stopped = await seedFamily(pool, { container: { status: 'stopped', token: 'tok-2' } });
    await recordSubagentTerminalNotification(pool, stopped.childRun);
    assert.deepEqual(await listPendingParentSessions(pool, 20), [], 'stopped 容器不该占候选名额');
    const d0 = okDeps();
    const out0 = await deliverPendingNotifications(pool, { sessionId: stopped.parent, deps: d0.deps, log });
    assert.equal(out0?.blocked, 'container_not_running', JSON.stringify(out0));

    // 换成能领走的容器 ⇒ 候选出现、投递成功
    await pool.query(`UPDATE containers SET status = 'running' WHERE user_id = $1`, [stopped.uid]);
    assert.deepEqual(await listPendingParentSessions(pool, 20), [stopped.parent]);
    const d1 = okDeps();
    assert.equal((await deliverPendingNotifications(pool, { sessionId: stopped.parent, deps: d1.deps, log }))?.delivered, 1);

    // 无 token 的容器同样不算就绪（谓词的两半都要真生效）
    const noTok = await seedFamily(pool, { container: { status: 'running', token: null } });
    await recordSubagentTerminalNotification(pool, noTok.childRun);
    // stopped 那条已经投递完（不再是开放态），noTok 这条因为容器没有有效 api_tokens 容器令牌也不算就绪
    const after = await listPendingParentSessions(pool, 20);
    assert.ok(!after.includes(noTok.parent), '无有效容器令牌的容器不算就绪：' + JSON.stringify(after));
    assert.deepEqual(after, [], JSON.stringify(after));

    // 停父 ⇒ 丢弃；此后即便条件全好也零新 run
    const n = await pool.query(
      `SELECT count(*)::int AS c FROM subagent_run_notifications WHERE parent_session_id = $1 AND status = 'pending'`,
      [noTok.parent]);
    assert.equal(n.rows[0].c, 1);
    const discarded = await discardPendingNotifications(pool, [noTok.parent]);
    assert.equal(discarded.length, 1, JSON.stringify(discarded));   // 返回被丢弃的 child_run_id 列表
    await pool.query(`UPDATE containers SET status = 'running' WHERE user_id = $1`, [noTok.uid]);
    // #1345：补一条有效容器令牌 ⇒ 条件全好（但已停父/丢弃 ⇒ 仍零新 run）。
    await pool.query(
      `INSERT INTO api_tokens (user_id, name, token_hash, kind, container_id)
       VALUES ($1, NULL, $2, 'container', $3)`,
      [noTok.uid, crypto.randomUUID(), noTok.containerId],
    );
    const d2 = okDeps();
    const out2 = await deliverPendingNotifications(pool, { sessionId: noTok.parent, deps: d2.deps, log });
    assert.ok(out2 === null || out2?.blocked, '丢弃后没有可投的了：' + JSON.stringify(out2));
    assert.equal(d2.posted.length, 0, '停父后零新 run');
    assert.deepEqual(warns, [], warns.join(' | '));

    // 一批 20 条满额通知真的写进库里、prompt 不超长（MEDIUM-4 的真库侧：jsonb/text 长度与 CHECK）
    const big = await seedFamily(pool);
    const ids = [];
    for (let k = 0; k < 20; k += 1) {
      const s = (await pool.query(
        `INSERT INTO chat_sessions (user_id, kind, status, title, parent_session_id, parent_run_id)
         VALUES ($1, 'subagent', 'active', $2, $3, $4) RETURNING id`,
        [big.uid, '标题'.repeat(60), big.parent, big.parentRun])).rows[0].id;
      const r = (await pool.query(
        `INSERT INTO runs (id, session_id, status, trigger_kind, background)
         VALUES (gen_random_uuid(), $1, 'finished', 'subagent', true) RETURNING id`, [s])).rows[0].id;
      await pool.query(
        `INSERT INTO messages (session_id, run_id, seq, role, content) VALUES ($1, $2, 1, 'assistant', $3)`,
        [s, r, 'UNTRUSTED ' + 'x'.repeat(4000)]);
      ids.push(r);
    }
    for (const r of ids) await recordSubagentTerminalNotification(pool, r);
    const d3 = okDeps({ realText: true });   // 真读正文：不注入桩，走 session-text 的实现
    const out3 = await deliverPendingNotifications(pool, { sessionId: big.parent, deps: d3.deps, log });
    assert.equal(out3?.delivered, 20, JSON.stringify(out3));
    assert.ok(d3.posted[0].content.length <= NOTIFY_PROMPT_MAX_CHARS + 50,
      `落到 postMessage 的正文 ${d3.posted[0].content.length} 超长`);
    const marked = await pool.query(
      `SELECT count(*)::int AS c FROM subagent_run_notifications WHERE parent_session_id = $1 AND status = 'delivered'`,
      [big.parent]);
    assert.equal(marked.rows[0].c, 20);
    assert.deepEqual(warns, [], warns.join(' | '));
    // buildNotificationPrompt 的总长闸在真库口径下同样成立（UTF-16 单元 = pg `char_length` 的字符数不同尺，
    // 所以这里只钉 JS 侧那一把尺，落库侧钉「不报错」）
    assert.ok(measureUnits(buildNotificationPrompt(ids.map((r) => ({ child_run_id: r, child_session_id: big.child, text: 'x'.repeat(4000) })))) <= NOTIFY_PROMPT_MAX_CHARS);
  });
});
