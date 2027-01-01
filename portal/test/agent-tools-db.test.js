// portal/test/agent-tools-db.test.js —— caller 工具中继的**真库腿**（issue #1362 切片 3b）。
//
// 分工（docs/testing.md §2.1）：`agent-tools.test.js` 用 fake pool 钉语义；本腿钉**SQL 真能跑、约束真在、
// 与既有写者真能联动**：`agent_tool_calls` 行 + **同 seq** 的 `agent_tool_call` 事件 + `audit_log` 在同
// 一事务落地（`allocSeq` 真推进 `chat_sessions.last_seq`）；结果端点（`agent-api.js#submitToolCallResult`）
// 的 CAS 与中继的等待/超时/取消互相裁决；迟到结果 409 `tool_call_expired` 且留审计；回滚不留残行。
//
// 夹具口径照 `agent-run-db.test.js`：`TEST_DATABASE_URL` 未设 ⇒ 整文件 skip；每条用例自建自删库。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { createToolRelay, markPendingCallsCancelledTx, insertToolResultLedgerTx, sanitizeToolDeclarations } from '../src/agent-tools.js';
import { __internals } from '../src/agent-api.js';
import { allocSeq } from '../src/seq.js';
import { terminateActiveRuns } from '../src/provisioner.js'; // 3b 评审 P2③：offboard 分支要真调这个函数，不是手写模拟事务
import { createPgFixture, SKIP_WITHOUT_PG } from './pg-fixture.js';

const URL_VALUE = (process.env.TEST_DATABASE_URL || '').trim();
const SKIP = URL_VALUE ? false : SKIP_WITHOUT_PG;
const fixture = URL_VALUE ? createPgFixture(URL_VALUE, { prefix: 'atcdb' }) : null;

const PASSWORD = 'correct horse battery staple';
let passwordHashCache = null;
async function passwordHash() {
  if (!passwordHashCache) passwordHashCache = await (await import('../src/auth.js')).hashPassword(PASSWORD);
  return passwordHashCache;
}

async function withFreshDb(fn) {
  return fixture.withFreshDatabase((ctx) => fn(ctx.pool, ctx), { log: () => {}, poolMax: 6 });
}

/** 种子：fde 账号 + 一个 agent_api 会话 + 一条该会话的 run（`agent_tool_calls` 两个 FK 都要真行）。 */
async function seed(pool, { login }) {
  const roleRow = await pool.query('SELECT id FROM roles WHERE name = $1', ['fde']);
  const roleId = roleRow.rows[0]?.id;
  if (!roleId) throw new Error('seed: role fde not found');
  const userId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO users (id, login, password_hash, status, role_id, email, must_change_password, file_upload_enabled, mail_otp_enabled, totp_login_enabled)
     VALUES ($1, $2, $3, 'active', $4, NULL, false, true, false, false)`,
    [userId, login, await passwordHash(), roleId],
  );
  const sess = await pool.query(
    `INSERT INTO chat_sessions (user_id, title, title_source, status, origin, subject_type, subject_id, mode, cwd, project_id, kind)
     VALUES ($1, '', 'auto', 'active', 'agent_api', 'agent_api', $2, 'writable', NULL, NULL, 'main')
     RETURNING id, last_seq`,
    [userId, `subject-${login}`],
  );
  const sessionId = sess.rows[0].id;
  const run = await pool.query(
    `INSERT INTO runs (id, session_id, status, trigger_kind, executor, tool_snapshot)
     VALUES ($1, $2, 'running', 'user_send', 'portal', $3::jsonb)
     RETURNING id`,
    [crypto.randomUUID(), sessionId, JSON.stringify([{ name: 'lookup', input_schema: { type: 'object' } }])],
  );
  return { userId, sessionId, subjectId: `subject-${login}`, runId: run.rows[0].id };
}

/** 同属主的第二个会话（`runs_one_active_per_session` 只允许一个活 run ⇒ 多 run 的用例得分会话）。 */
async function addSession(pool, userId, subject) {
  const r = await pool.query(
    `INSERT INTO chat_sessions (user_id, title, title_source, status, origin, subject_type, subject_id, mode, cwd, project_id, kind)
     VALUES ($1, '', 'auto', 'active', 'agent_api', 'agent_api', $2, 'writable', NULL, NULL, 'main')
     RETURNING id`,
    [userId, subject],
  );
  return r.rows[0].id;
}

const NO_LOG = { warn() {}, info() {}, error() {} };

function makeRelay(pool, opts = {}) {
  return createToolRelay({ pool, log: NO_LOG, pollMs: 10, ...opts });
}

async function readCall(pool, callId) {
  return (await pool.query(
    `SELECT id, call_id, run_id, session_id, seq, tool_name, args, status, result, error, created_at, completed_at
       FROM agent_tool_calls WHERE call_id = $1`,
    [callId],
  )).rows[0] ?? null;
}
async function eventsOf(pool, runId, type) {
  return (await pool.query(
    `SELECT seq, client_event_id, type, payload FROM run_events WHERE run_id = $1 AND type = $2 ORDER BY seq`,
    [runId, type],
  )).rows;
}
async function auditsOf(pool, action) {
  return (await pool.query(
    `SELECT actor_id, action, target, details FROM audit_log WHERE action = $1 ORDER BY id`,
    [action],
  )).rows;
}

test('真库：beginCall ⇒ pending 行 + 同 seq 的 agent_tool_call 事件 + 审计 同事务落库，last_seq 真推进', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, sessionId, runId } = await seed(pool, { login: 'atcdb-begin' });
    const before = (await pool.query('SELECT last_seq FROM chat_sessions WHERE id = $1', [sessionId])).rows[0].last_seq;
    const relay = makeRelay(pool);

    const { callId, seq } = await relay.beginCall({
      sessionId, runId, actorId: userId, toolName: 'lookup', args: { q: '真库查询' },
    });

    const row = await readCall(pool, callId);
    assert.ok(row, '行真落库');
    assert.equal(row.id, callId);
    assert.match(callId, /^atc_[2-9a-z]{16}$/);
    assert.equal(row.status, 'pending');
    assert.deepEqual(row.args, { q: '真库查询' });
    assert.equal(Number(row.seq), Number(seq));
    assert.equal(row.created_at instanceof Date, true);
    assert.equal(row.completed_at, null);

    const evs = await eventsOf(pool, runId, 'agent_tool_call');
    assert.equal(evs.length, 1);
    assert.equal(Number(evs[0].seq), Number(row.seq), '§6.6：事件与行共用同一个 seq');
    assert.equal(evs[0].client_event_id, `${callId}:call`);
    assert.deepEqual(evs[0].payload, { call_id: callId, tool: 'lookup', args: { q: '真库查询' } });

    const au = await auditsOf(pool, 'agent_api.tool_call');
    assert.equal(au.length, 1);
    assert.equal(au[0].target, callId);
    assert.equal(au[0].actor_id, userId);
    assert.deepEqual(au[0].details, { session_id: sessionId, run_id: runId, call_id: callId, tool: 'lookup' });
    assert.ok(!JSON.stringify(au[0].details).includes('真库查询'), 'args 正文不进审计（§6.4）');

    const after = (await pool.query('SELECT last_seq FROM chat_sessions WHERE id = $1', [sessionId])).rows[0].last_seq;
    assert.equal(Number(after), Number(before) + 1, 'allocSeq 真推进了会话游标（一次调用只发一个号）');
  });
});

test('真库：结果端点胜出写入 ⇒ 中继醒来拿真结果；重复同结果幂等不新增事件', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, sessionId, subjectId, runId } = await seed(pool, { login: 'atcdb-result' });
    const relay = makeRelay(pool);
    const { callId } = await relay.beginCall({ sessionId, runId, actorId: userId, toolName: 'lookup', args: {} });

    const waiting = relay.waitForResult({ sessionId, runId, callId });
    const res = await __internals.submitToolCallResult(pool, {
      userId, subjectId, sessionId, callId, body: { ok: true, content: { text: '真库结果' } },
    });
    assert.equal(res.status, 200);

    const out = await waiting;
    assert.equal(out.ok, true);
    assert.deepEqual(out.content, { text: '真库结果' }, '结果端点裁过的正文原样回带给模型');

    const row = await readCall(pool, callId);
    assert.equal(row.status, 'done');
    assert.deepEqual(row.result, { text: '真库结果' });
    assert.equal(row.error, null);

    const results = await eventsOf(pool, runId, 'agent_tool_result');
    assert.equal(results.length, 1);
    assert.equal(results[0].client_event_id, `${callId}:result`);
    assert.deepEqual(results[0].payload, { call_id: callId, status: 'done', ok: true });
    assert.ok(Number(results[0].seq) > Number(row.seq), '结果事件另取一个号（晚于调用行）');

    // 幂等：同结果再来一次 ⇒ 200，但不新增事件/审计
    const again = await __internals.submitToolCallResult(pool, {
      userId, subjectId, sessionId, callId, body: { ok: true, content: { text: '真库结果' } },
    });
    assert.equal(again.status, 200);
    assert.equal((await eventsOf(pool, runId, 'agent_tool_result')).length, 1, '幂等不重复记账');
  });
});

test('真库：超时 ⇒ 行 timeout + 事件 + 审计；迟到结果 409 tool_call_expired 且留一条拒收审计', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, sessionId, subjectId, runId } = await seed(pool, { login: 'atcdb-timeout' });
    const relay = makeRelay(pool, { toolTimeoutMs: 60 });
    const { callId } = await relay.beginCall({ sessionId, runId, actorId: userId, toolName: 'slow', args: {} });

    const out = await relay.waitForResult({ sessionId, runId, callId });
    assert.equal(out.ok, false);
    assert.equal(out.error.code, 'tool_timeout', '§6.3：超时是工具错误，不是 run 失败');

    const row = await readCall(pool, callId);
    assert.equal(row.status, 'timeout');
    assert.equal(row.error.code, 'tool_timeout');
    assert.ok(row.completed_at, '终态时间戳落库');

    const results = await eventsOf(pool, runId, 'agent_tool_result');
    assert.equal(results.length, 1);
    assert.deepEqual(results[0].payload, { call_id: callId, status: 'timeout', ok: false });
    assert.equal((await auditsOf(pool, 'agent_api.tool_result')).length, 1);

    let err = null;
    try {
      await __internals.submitToolCallResult(pool, { userId, subjectId, sessionId, callId, body: { ok: true, content: 'late' } });
    } catch (e) { err = e; }
    assert.equal(err?.code, 'tool_call_expired');
    assert.equal(err?.httpStatus, 409);
    assert.equal((await readCall(pool, callId)).status, 'timeout', '迟到结果不改行');
    const late = (await auditsOf(pool, 'agent_api.tool_result')).find((a) => a.details.status === 'timeout' && a.details.ok === true);
    assert.ok(late, '迟到拒收也要有账（§6.3）');
  });
});

test('真库：取消 ⇒ 该 run 的 pending 全 cancelled（一条账一次取消）；别的 run 不动；迟到结果 409', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, sessionId, subjectId, runId } = await seed(pool, { login: 'atcdb-cancel' });
    // 另一条 run 开在**另一个会话**（一个会话只允许一个活 run，见 `runs_one_active_per_session`），
    // 才能测出「按 run+会话收敛」而不是「按会话收敛」的 WHERE 形状。
    const otherSession = await addSession(pool, userId, 'subject-atcdb-cancel-other');
    const otherRun = (await pool.query(
      `INSERT INTO runs (id, session_id, status, trigger_kind, executor, tool_snapshot)
       VALUES ($1, $2, 'running', 'user_send', 'portal', '[]'::jsonb) RETURNING id`,
      [crypto.randomUUID(), otherSession],
    )).rows[0].id;
    const relay = makeRelay(pool);
    const a = await relay.beginCall({ sessionId, runId, actorId: userId, toolName: 'a', args: {} });
    const b = await relay.beginCall({ sessionId, runId, actorId: userId, toolName: 'b', args: {} });
    const c = await relay.beginCall({ sessionId: otherSession, runId: otherRun, actorId: userId, toolName: 'c', args: {} });

    const wa = relay.waitForResult({ sessionId, runId, callId: a.callId });
    const wb = relay.waitForResult({ sessionId, runId, callId: b.callId });

    const n = await relay.cancelPending({ sessionId, runId, actorId: userId });
    assert.equal(n, 2);
    assert.equal((await readCall(pool, a.callId)).status, 'cancelled');
    assert.equal((await readCall(pool, b.callId)).status, 'cancelled');
    assert.equal((await readCall(pool, c.callId)).status, 'pending', '只收敛该 run');

    const oa = await wa;
    assert.equal(oa.ok, false);
    assert.equal(oa.error.code, 'tool_cancelled', '等待者被叫醒并拿到 cancelled（不悬挂）');
    assert.equal((await wb).status, 'cancelled');

    const results = await eventsOf(pool, runId, 'agent_tool_result');
    assert.equal(results.length, 2);
    const cancels = (await auditsOf(pool, 'agent_api.tool_result')).filter((x) => x.details.status === 'cancelled');
    assert.equal(cancels.length, 2, '一次取消恰好一条账');

    let err = null;
    try {
      await __internals.submitToolCallResult(pool, { userId, subjectId, sessionId, callId: a.callId, body: { ok: true, content: 'late' } });
    } catch (e) { err = e; }
    assert.equal(err?.code, 'tool_call_expired', 'offboard/取消后 caller 的回带被拒（§6.6）');
  });
});

test('真库：markPendingCallsCancelledTx 可待进「只锁 runs」的事务；回滚不留残账（provisioner 事务形状）', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, sessionId, runId } = await seed(pool, { login: 'atcdb-tx' });
    const relay = makeRelay(pool);
    const { callId } = await relay.beginCall({ sessionId, runId, actorId: userId, toolName: 'x', args: {} });

    // ① 事务 A 的形状：只 CAS + 审计，**不发号**（不碰 chat_sessions）；回滚 ⇒ 一个字节都不改。
    let client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cancelled = await markPendingCallsCancelledTx(client, { sessionId, runId, actorId: userId, detail: 'rolled back' });
      assert.equal(cancelled.length, 1);
      await client.query('ROLLBACK');
    } finally { client.release(); }
    assert.equal((await readCall(pool, callId)).status, 'pending', '回滚后行仍 pending');
    assert.equal((await eventsOf(pool, runId, 'agent_tool_result')).length, 0);
    assert.equal((await auditsOf(pool, 'agent_api.tool_result')).length, 0, '审计同事务回滚（不留幽灵账）');

    // ② 真跑一遍 A → B：A 收敛行 + 审计；B 发号写事件 + run_end ⇒ 取消事件排在 run_end 之前。
    client = await pool.connect();
    let cancelledRows;
    try {
      await client.query('BEGIN');
      cancelledRows = await markPendingCallsCancelledTx(client, { sessionId, runId, actorId: userId, detail: 'offboard' });
      await client.query('COMMIT');
    } finally { client.release(); }
    assert.equal(cancelledRows.length, 1);

    client = await pool.connect();
    try {
      await client.query('BEGIN');
      const t = await insertToolResultLedgerTx(client, { sessionId, runId, callId, status: 'cancelled', ok: false, audit: false });
      const seq = await allocSeq(client, sessionId);
      await client.query(
        `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
         VALUES ($1, $2, $3, $4, 'run_end', $5, now())`,
        [runId, sessionId, seq, `${runId}:final:run_end`, JSON.stringify({ termination: { reason: 'aborted' } })],
      );
      await client.query('COMMIT');
      assert.ok(Number(t.seq) < Number(seq), '取消事件 seq < run_end seq');
    } finally { client.release(); }

    assert.equal((await readCall(pool, callId)).status, 'cancelled');
    assert.equal((await eventsOf(pool, runId, 'agent_tool_result')).length, 1);
    assert.equal((await auditsOf(pool, 'agent_api.tool_result')).length, 1, 'B 里补事件不重记审计');
  });
});

test('真库：快照裁剪与引擎形状映射在真数据上同样成立（长 description / 大 schema）', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const snapshot = [
      { name: 'big', description: 'd'.repeat(400), input_schema: { type: 'object', properties: { a: { type: 'string', description: 'x'.repeat(700) } } } },
    ];
    // 快照按原样存进 runs.tool_snapshot（入口不裁），裁剪只发生在下发给模型之前。
    // 另开会话建这条 run：属主的一个会话只能有一个活 run（`runs_one_active_per_session`）。
    const { userId } = await seed(pool, { login: 'atcdb-clip' });
    const sessionId = await addSession(pool, userId, 'subject-atcdb-clip-2');
    const runId = (await pool.query(
      `INSERT INTO runs (id, session_id, status, trigger_kind, executor, tool_snapshot)
       VALUES ($1, $2, 'running', 'user_send', 'portal', $3::jsonb) RETURNING id`,
      [crypto.randomUUID(), sessionId, JSON.stringify(snapshot)],
    )).rows[0].id;
    const stored = (await pool.query('SELECT tool_snapshot FROM runs WHERE id = $1', [runId])).rows[0].tool_snapshot;
    assert.equal(stored[0].description.length, 400, '存的是原声明（§6.4：裁剪在执行器）');

    const decl = sanitizeToolDeclarations(stored)[0];
    assert.equal(decl.description.length, 300);
    assert.equal(decl.inputSchema.type, 'object');
    assert.ok(decl.inputSchema.description.length <= 600, '超限降级为合法 schema + 原文头部');
    assert.ok(!('replay' in decl));
  });
});

test('真库：offboard 真跑 terminateActiveRuns ⇒ portal run 终态 + pending 中继 cancelled + 取消事件排在 run_end 之前', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, sessionId, subjectId, runId } = await seed(pool, { login: 'atcdb-offboard' });
    const relay = makeRelay(pool);
    const a = await relay.beginCall({ sessionId, runId, actorId: userId, toolName: 'a', args: {} });
    const b = await relay.beginCall({ sessionId, runId, actorId: userId, toolName: 'b', args: {} });
    // 等待者由轮询兜底叫醒（provisioner 是**另一个写者**，没有同进程唤醒可依赖）。
    const wa = relay.waitForResult({ sessionId, runId, callId: a.callId });
    const wb = relay.waitForResult({ sessionId, runId, callId: b.callId });

    const runEnds = await terminateActiveRuns(pool, { userId, log: NO_LOG });
    assert.equal(runEnds.length, 1, '该用户的 portal run 被收敛（无 run_queue 行也管）');
    assert.equal(runEnds[0].run_id, runId);
    assert.equal(runEnds[0].toolEvents.length, 2, '两条 pending 各补一条事件');
    assert.ok(Math.max(...runEnds[0].toolEvents.map((e) => Number(e.seq))) < Number(runEnds[0].seq),
      '取消事件 seq 恒早于 run_end');

    const run = (await pool.query('SELECT status, termination, ended_at FROM runs WHERE id = $1', [runId])).rows[0];
    assert.equal(run.status, 'finished');
    assert.equal(run.termination.reason, 'aborted');
    assert.ok(run.ended_at);

    assert.equal((await readCall(pool, a.callId)).status, 'cancelled');
    assert.equal((await readCall(pool, b.callId)).status, 'cancelled');
    const results = await eventsOf(pool, runId, 'agent_tool_result');
    assert.equal(results.length, 2);
    assert.deepEqual(results.map((e) => e.client_event_id).sort(), [`${a.callId}:result`, `${b.callId}:result`].sort());
    const ends = await eventsOf(pool, runId, 'run_end');
    assert.equal(ends.length, 1, 'run_end 只写一次');
    assert.ok(Number(results[0].seq) < Number(ends[0].seq));
    assert.ok(Number(results[1].seq) < Number(ends[0].seq));

    assert.equal((await auditsOf(pool, 'agent_api.tool_call')).length, 2);
    const cancels = (await auditsOf(pool, 'agent_api.tool_result')).filter((x) => x.details.status === 'cancelled');
    assert.equal(cancels.length, 2, '一次取消一条账（事件补写不重记审计）');

    assert.deepEqual((await wa).error.code, 'tool_cancelled', '另一进程写的取消也要叫醒等待者（轮询兜底）');
    assert.equal((await wb).ok, false);

    let err = null;
    try {
      await __internals.submitToolCallResult(pool, { userId, subjectId, sessionId, callId: a.callId, body: { ok: true, content: 'late' } });
    } catch (e) { err = e; }
    assert.equal(err?.code, 'tool_call_expired', 'offboard 后 caller 的回带被拒（§6.6）');
  });
});

// ── ③ 竞态腿（评审 cp-2701011809-6yze8f P1）：beginCall 与终态化必须二选一 ──────────────────
// fake pool 里两条语句的顺序是假的；只有真 PG 的行锁能钉住「谁先提交谁说话」：
//   · 终态化先持 runs 锁并提交 ⇒ beginCall 醒来看见终态 ⇒ 一行都不写（不会在 run_end 之后冒出 pending）；
//   · beginCall 先提交 ⇒ 终态化的 `pending → cancelled` 一定扫到它（run_end 之后不留 pending、不留新事件）。

test('真库竞态：终态化先占 runs 锁 ⇒ beginCall 阻塞后看见终态，一行都不写', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, sessionId, runId } = await seed(pool, { login: 'atcdb-race-refuse' });
    const seqBefore = (await pool.query('SELECT last_seq FROM chat_sessions WHERE id = $1', [sessionId])).rows[0].last_seq;
    const relay = makeRelay(pool);

    // 另一个写者：拿住 runs 锁并把 run 终态化（等价 finalizeTerminal / terminateActiveRuns 抢先提交）。
    const holder = await pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT status FROM runs WHERE id = $1 FOR UPDATE', [runId]);
    await holder.query(
      `UPDATE runs SET status = 'finished', termination = '{"reason":"aborted"}'::jsonb, ended_at = now() WHERE id = $1`,
      [runId],
    );

    const begun = relay.beginCall({ sessionId, runId, actorId: userId, toolName: 'late', args: { q: 1 } });
    await new Promise((r) => setTimeout(r, 250)); // 这段时间里 beginCall 必须卡在 runs 锁上
    // ⚠ 夹具池 max=2（holder + 被锁住的 beginCall 各占一条）：断言走 holder 这条连接，别向池再要第三条。
    assert.equal((await holder.query('SELECT count(*)::int AS n FROM agent_tool_calls WHERE run_id = $1', [runId])).rows[0].n, 0,
      '阻塞期间不插行');
    assert.equal(Number((await holder.query('SELECT last_seq FROM chat_sessions WHERE id = $1', [sessionId])).rows[0].last_seq), Number(seqBefore),
      '阻塞期间连号都没发（锁在 allocSeq 之前）');

    await holder.query('COMMIT');
    holder.release();
    const res = await begun;
    assert.equal(res.callId, null);
    assert.equal(res.outcome.ok, false);
    assert.equal(res.outcome.error.code, 'tool_run_finished');
    assert.equal(res.outcome.status, 'error');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_tool_calls WHERE run_id = $1', [runId])).rows[0].n, 0,
      '终态之后不写 pending ⇒ 没有漏取消的行、没有 run_end 之后冒出的事件');
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM run_events WHERE run_id = $1 AND type = 'agent_tool_call'`, [runId])).rows[0].n, 0);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'agent_api.tool_call'`, [])).rows[0].n, 0);
    assert.equal(Number((await pool.query('SELECT last_seq FROM chat_sessions WHERE id = $1', [sessionId])).rows[0].last_seq), Number(seqBefore),
      '被拒的调用不发号');
  });
});

test('真库：beginCall 先提交 ⇒ terminateActiveRuns 一定把它 cancelled（run_end 后无 pending/无新事件）', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, sessionId, runId } = await seed(pool, { login: 'atcdb-race-win' });
    const relay = makeRelay(pool);
    // 确定性顺序（评审 cp-2701011857 非阻断项：并发起跑时若 terminate 先拿锁，beginCall 会走拒插分支，
    // 旧写法 await begun 拿不到 callId 会假红）。这里先等 beginCall 提交完 pending，再跑 terminate；
    // 「终态先占锁」那一半由上面的真库竞态用例（holder FOR UPDATE 阻塞 beginCall）单独钉住。
    const { callId } = await relay.beginCall({ sessionId, runId, actorId: userId, toolName: 'race', args: {} });
    assert.ok(callId, 'beginCall 已提交 pending 行');
    const runEnds = await terminateActiveRuns(pool, { userId, log: NO_LOG });

    assert.equal(runEnds.length, 1);
    assert.equal((await readCall(pool, callId)).status, 'cancelled', '先落账的行被终态事务扫到');
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM agent_tool_calls WHERE run_id = $1 AND status = 'pending'`, [runId])).rows[0].n, 0,
      'run 结束后不留 pending');
    const ends = await eventsOf(pool, runId, 'run_end');
    assert.equal(ends.length, 1);
    const later = (await pool.query(`SELECT count(*)::int AS n FROM run_events WHERE run_id = $1 AND seq > $2`, [runId, ends[0].seq])).rows[0].n;
    assert.equal(later, 0, 'run_end 之后没有事件（包括不会晚到一步的取消事件）');
    assert.equal((await eventsOf(pool, runId, 'agent_tool_result')).length, 1);

    let err = null;
    try {
      await __internals.submitToolCallResult(pool, { userId, subjectId: `subject-atcdb-race-win`, sessionId, callId, body: { ok: true, content: 'late' } });
    } catch (e) { err = e; }
    assert.equal(err?.code, 'tool_call_expired', '被取消的行不再接受迟到结果');
  });
});
