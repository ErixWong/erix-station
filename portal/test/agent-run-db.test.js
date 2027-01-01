// portal/test/agent-run-db.test.js —— portal 执行器**真库腿**（issue #1362 切片 3a）。
//
// 分工（docs/testing.md §2.1）：`agent-run.test.js` 用 fake pool 测「编排」；本腿测**终态收敛 SQL 真能跑、
// 真落库**——`runs` 终态、`usage_ledger`、`run_events` 的 `run_end`、assistant 锚点，以及 `convergeTerminalState`
// 共享函数在真 PG 上的行为（含 `allocSeq`、`recordSubagentTerminalNotification`、`withPartialRunEnd`）。
// Worker 用 fake spawnWorker（不经真 worker_threads / 真 LLM），其余全真。
//
// 夹具口径照 `agent-api-db.test.js`：`TEST_DATABASE_URL` 未设 ⇒ 整文件 skip；每条用例自建自删库。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { createPortalRunExecutor, recoverPortalRuns } from '../src/agent-run.js';
import { createPgFixture, SKIP_WITHOUT_PG } from './pg-fixture.js';

const URL_VALUE = (process.env.TEST_DATABASE_URL || '').trim();
const SKIP = URL_VALUE ? false : SKIP_WITHOUT_PG;
const fixture = URL_VALUE ? createPgFixture(URL_VALUE, { prefix: 'agrun' }) : null;

const PASSWORD = 'correct horse battery staple';
let passwordHashCache = null;
async function passwordHash() {
  if (!passwordHashCache) passwordHashCache = await (await import('../src/auth.js')).hashPassword(PASSWORD);
  return passwordHashCache;
}

async function withFreshDb(fn) {
  return fixture.withFreshDatabase((ctx) => fn(ctx.pool, ctx), { log: () => {}, poolMax: 6 });
}

/** 种子：fde 账号 + 活绑定 + 一个 agent_api 会话（subject_id = **真活令牌 id**）。 */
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
  await pool.query(
    `INSERT INTO fde_llm_bindings (fde_id, gateway, key_id, key_alias, state, generation, provider_id, api_key, main_model_id, main_model_name)
     VALUES ($1, 'litellm', 'key-1', $2, 'active', 1, 'litellm-cred', 'sk-test-virtual-key', 'gpt-test-main', 'gpt-test-main')`,
    [userId, `alias-${login}`],
  );
  // #1362 3c-2（评审 cp-2701020232-tmy58q）：agent_api 会话的 `subject_id` 在现实里**就是** api_tokens.id；
  // 而拾取现在按「令牌已吊销 / 已失踪 ⇒ 不拾」筛（fail-closed）。早期夹具写的 `subject-<login>` 是个
  // 不存在的令牌 ⇒ 会被新谓词正当挡掉。所以这里真插一枚活令牌并拿它的 id 当 subject。
  const tokenId = await insertToken(pool, { userId, name: `t-${login}` });
  const sess = await pool.query(
    `INSERT INTO chat_sessions (user_id, title, title_source, status, origin, subject_type, subject_id, mode, cwd, project_id, kind)
     VALUES ($1, '', 'auto', 'active', 'agent_api', 'agent_api', $2, 'writable', NULL, NULL, 'main')
     RETURNING id, last_seq`,
    [userId, String(tokenId)],
  );
  return { userId, sessionId: sess.rows[0].id, tokenId };
}

async function seedQueuedRun(pool, { userId, sessionId, status = 'queued' }) {
  const runId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO runs (id, session_id, status, trigger_kind, executor, tool_snapshot)
     VALUES ($1, $2, $3, 'user_send', 'portal', '[]'::jsonb)`,
    [runId, sessionId, status],
  );
  return runId;
}

/** fake spawnWorker：可控 handle，测试手动驱动终态。 */
function makeFakeSpawn() {
  const registry = new Map();
  const spawnWorker = (init, { onMessage, onExit }) => {
    const handle = {
      init,
      postMessage(m) { if (m.type === 'abort' || m.type === 'shutdown') handle.sentAbort = true; },
      async terminate() { handle.terminated = true; },
      emit(event) { return onMessage({ type: 'event', runId: init.runId, event }); },
      emitTerminal(msg) { return onMessage({ type: 'terminal', runId: init.runId, ...msg }); },
      crash(code = 1) { return onExit({ code }); },
    };
    registry.set(init.runId, handle);
    return handle;
  };
  return { spawnWorker, registry };
}
const NO_LOG = { warn() {}, info() {}, error() {} };

/** 真插一行 api_tokens（只给必填列，其余走默认）；返回令牌 id。 */
async function insertToken(pool, { userId, name, revoked = false }) {
  const r = await pool.query(
    `INSERT INTO api_tokens (user_id, name, token_hash, revoked_at)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [userId, name, `hash-${name}-${crypto.randomUUID()}`, revoked ? new Date() : null],
  );
  return r.rows[0].id;
}

async function statusOf(pool, runId) {
  return (await pool.query(`SELECT status FROM runs WHERE id = $1`, [runId])).rows[0]?.status;
}
const immediateTimers = () => ({
  setInterval: (f, m) => setInterval(f, m), clearInterval: (i) => clearInterval(i),
  setTimeout: (f, m) => setTimeout(f, m), clearTimeout: (i) => clearTimeout(i),
});

test('真库：拾取→running→终态 ⇒ runs 终态 + usage_ledger + run_end + assistant 锚点 落库', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, sessionId } = await seed(pool, { login: 'agrun-fin' });
    const runId = await seedQueuedRun(pool, { userId, sessionId });
    const { spawnWorker, registry } = makeFakeSpawn();
    const ex = createPortalRunExecutor({ pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });

    await ex.tick();
    let r = (await pool.query('SELECT status, started_at FROM runs WHERE id = $1', [runId])).rows[0];
    assert.equal(r.status, 'running');

    await registry.get(runId).emitTerminal({
      status: 'terminal', termination: { reason: 'end_turn' },
      usage: { input_tokens: 11, output_tokens: 22 }, rounds: 3, finalText: 'the final answer',
    });
    await ex.stop();

    r = (await pool.query('SELECT status, termination, usage, rounds, ended_at FROM runs WHERE id = $1', [runId])).rows[0];
    assert.equal(r.status, 'finished');
    assert.equal(r.termination.reason, 'end_turn');
    assert.equal(Number(r.usage.input_tokens), 11);
    assert.equal(Number(r.usage.output_tokens), 22);
    assert.equal(r.rounds, 3);
    assert.ok(r.ended_at);

    // usage_ledger 一条，token 数落库
    const led = (await pool.query('SELECT input_tokens, output_tokens, source FROM usage_ledger WHERE run_id = $1', [runId])).rows;
    assert.equal(led.length, 1);
    assert.equal(Number(led[0].input_tokens), 11);
    assert.equal(led[0].source, 'erix');

    // run_end 恰好一条，client_event_id 稳定
    const ends = (await pool.query(`SELECT seq, client_event_id, payload FROM run_events WHERE run_id = $1 AND type = 'run_end'`, [runId])).rows;
    assert.equal(ends.length, 1);
    assert.equal(ends[0].client_event_id, `${runId}:final:run_end`);

    // assistant 锚点一条（finalText 非空 ⇒ 建锚点，content 空串）
    const anchors = (await pool.query(`SELECT role, content, synthetic FROM messages WHERE run_id = $1 AND role = 'assistant'`, [runId])).rows;
    assert.equal(anchors.length, 1);
    assert.equal(anchors[0].content, '');
    assert.equal(anchors[0].synthetic, false);
  });
});

test('真库：取消 ⇒ Worker 报 aborted ⇒ finished + termination.reason=aborted', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, sessionId } = await seed(pool, { login: 'agrun-cancel' });
    const runId = await seedQueuedRun(pool, { userId, sessionId });
    const { spawnWorker, registry } = makeFakeSpawn();
    const ex = createPortalRunExecutor({ pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
    await ex.tick();
    await registry.get(runId).emitTerminal({ status: 'terminal', termination: { reason: 'aborted' }, usage: { input_tokens: 1, output_tokens: 1 }, rounds: 1, finalText: '' });
    await ex.stop();
    const r = (await pool.query('SELECT status, termination FROM runs WHERE id = $1', [runId])).rows[0];
    assert.equal(r.status, 'finished');
    assert.equal(r.termination.reason, 'aborted');
    // finalText 空 ⇒ 无 assistant 锚点
    const anchors = (await pool.query(`SELECT 1 FROM messages WHERE run_id = $1 AND role = 'assistant'`, [runId])).rows;
    assert.equal(anchors.length, 0);
  });
});

test('真库：启动孤儿回收 ⇒ 遗留 queued/running/cancelling 全 failed(portal_restarted) + run_end', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const s1 = await seed(pool, { login: 'agrun-orphan-1' });
    const s2 = await seed(pool, { login: 'agrun-orphan-2' });
    const s3 = await seed(pool, { login: 'agrun-orphan-3' });
    const a = await seedQueuedRun(pool, { userId: s1.userId, sessionId: s1.sessionId, status: 'queued' });
    const b = await seedQueuedRun(pool, { userId: s2.userId, sessionId: s2.sessionId, status: 'running' });
    const c = await seedQueuedRun(pool, { userId: s3.userId, sessionId: s3.sessionId, status: 'cancelling' });
    const n = await recoverPortalRuns(pool, { log: NO_LOG });
    assert.equal(n, 3);
    for (const runId of [a, b, c]) {
      const r = (await pool.query('SELECT status, termination FROM runs WHERE id = $1', [runId])).rows[0];
      assert.equal(r.status, 'failed');
      assert.equal(r.termination.reason, 'portal_restarted');
      const ends = (await pool.query(`SELECT 1 FROM run_events WHERE run_id = $1 AND type = 'run_end'`, [runId])).rows;
      assert.equal(ends.length, 1, `run_end 恰一条 for ${runId}`);
    }
  });
});

test('真库：崩溃（exit≠0 无 terminal）⇒ failed(worker_crashed) + run_end', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, sessionId } = await seed(pool, { login: 'agrun-crash' });
    const runId = await seedQueuedRun(pool, { userId, sessionId });
    const { spawnWorker, registry } = makeFakeSpawn();
    const ex = createPortalRunExecutor({ pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
    await ex.tick();
    await registry.get(runId).crash(1);
    await ex.stop();
    const r = (await pool.query('SELECT status, termination, error FROM runs WHERE id = $1', [runId])).rows[0];
    assert.equal(r.status, 'failed');
    assert.equal(r.termination.reason, 'worker_crashed');
    assert.equal(r.error.code, 'worker_crashed');
  });
});

test('真库：durable round_end 落 run_events、assistant_delta 不落库（唯一 seq 分配者）', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, sessionId } = await seed(pool, { login: 'agrun-events' });
    const runId = await seedQueuedRun(pool, { userId, sessionId });
    const { spawnWorker, registry } = makeFakeSpawn();
    const ex = createPortalRunExecutor({ pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
    await ex.tick();
    const h = registry.get(runId);
    // 终态**前**发两条事件：assistant_delta（stream，不落库）+ round_end（durable，落 run_events）。
    await h.emit({ type: 'assistant_delta', payload: { text: 'hi' } });
    await h.emit({ type: 'round_end', payload: { final_text: 'r1' } });
    await h.emitTerminal({ status: 'terminal', termination: { reason: 'end_turn' }, usage: null, rounds: 1, finalText: '' });
    await ex.stop();
    const types = (await pool.query('SELECT type, seq FROM run_events WHERE run_id = $1 ORDER BY seq', [runId])).rows.map((e) => e.type);
    assert.ok(types.includes('round_end'), 'durable round_end 应落 run_events');
    assert.ok(!types.includes('assistant_delta'), 'assistant_delta 不落库');
    assert.ok(types.includes('run_end'), 'run_end 落库');
  });
});

// #1362 3c-2（评审 cp-2701020232-tmy58q）：拾取谓词在**真 PG** 上确实排除「已吊销 / 令牌已失踪」的
// agent_api 会话。顺带钉住类型口径：`chat_sessions.subject_id` 是 text（`seed()` 写的就是非-uuid 的
// `subject-<login>`，真库里跑通即证明 SQL 没有把 text 反向 cast 成 uuid 而炸 22P02）。
test('真库：拾取跳过已吊销令牌与失踪令牌的会话，未吊销的照常起 Worker', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const gone = await seed(pool, { login: 'pickgone' });
    const alive = await seed(pool, { login: 'pickalive' });
    const missing = await seed(pool, { login: 'pickmissing' });
    const tokGone = await insertToken(pool, { userId: gone.userId, name: 't-gone', revoked: true });
    const tokAlive = await insertToken(pool, { userId: alive.userId, name: 't-alive' });
    await pool.query(`UPDATE chat_sessions SET subject_id = $2 WHERE id = $1`, [gone.sessionId, String(tokGone)]);
    await pool.query(`UPDATE chat_sessions SET subject_id = $2 WHERE id = $1`, [alive.sessionId, String(tokAlive)]);
    await pool.query(`UPDATE chat_sessions SET subject_id = $2 WHERE id = $1`, [missing.sessionId, crypto.randomUUID()]);
    const runGone = await seedQueuedRun(pool, { userId: gone.userId, sessionId: gone.sessionId });
    const runAlive = await seedQueuedRun(pool, { userId: alive.userId, sessionId: alive.sessionId });
    const runMissing = await seedQueuedRun(pool, { userId: missing.userId, sessionId: missing.sessionId });

    const { spawnWorker, registry } = makeFakeSpawn();
    const ex = createPortalRunExecutor({ pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
    try {
      await ex.tick();
      // 已吊销：拾取不拾它，同一拍兜底扫直接把它收敛（两者都不该起 Worker）。
      const goneRow = (await pool.query(`SELECT status, termination FROM runs WHERE id = $1`, [runGone])).rows[0];
      assert.equal(goneRow.status, 'finished', '已吊销令牌的 queued run 不拾取，而是被兜底扫收敛');
      assert.equal(goneRow.termination?.reason, 'aborted');
      assert.equal(await statusOf(pool, runMissing), 'queued', '令牌行已失踪 ⇒ fail-closed 同样不拾（兜底扫也看不见它）');
      assert.equal(await statusOf(pool, runAlive), 'running', '未吊销令牌的照常拾取（没有过度排除）');
      assert.ok(!registry.has(runGone) && !registry.has(runMissing), '绝不能给它们起 Worker（拾了就会起）');
      assert.ok(registry.has(runAlive), '拾取到的才起 Worker');
    } finally {
      await ex.stop();
    }
  });
});
