// portal/test/agent-revoke-db.test.js —— token 吊销取消在途 run 的**真库腿 + 本地端到端组合腿**（#1362 3c-2，§7.1）。
//
// 分工（docs/testing.md §2.1）：`agent-revoke.test.js` 用 fake pool 钉编排；本腿钉**真 SQL、真约束、真并发对手**：
// 真 `revokeToken`（写 `revoked_at`）+ 真 `cancelPortalRunsForToken` 一起把该令牌的 queued/running/cancelling
// run 收敛掉，`runs_one_active_per_session` 唯一索引、`run_events` 的 `ON CONFLICT` 去重、`allocSeq` 真推进
// `chat_sessions.last_seq` 都在真 PG 上跑；迟到结果被真结果端点折成 409 `tool_call_expired`。
// 最后一条是**本地端到端组合腿**：真 DB + 真 route 函数（建会话/回带结果/历史）+ fake spawnWorker 的执行器，
// 串「建会话 → 起 run → 工具调用 → 回带结果 → 历史 → 吊销 → 停在途 run → 历史看到 aborted」。
// 未覆盖：真 worker_threads、真 LLM 上游、真 HTTP 传输与真机部署（口径见 `docs/testing.md` §2.1）。
//
// 夹具口径照 `agent-tools-db.test.js`：`TEST_DATABASE_URL` 未设 ⇒ 整文件 skip；每条用例自建自删库。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { cancelPortalRunsForToken, createPortalRunExecutor } from '../src/agent-run.js';
import { createToolRelay } from '../src/agent-tools.js';
import { generateApiToken, hashApiToken, mintToken, revokeToken } from '../src/api-tokens.js';
import { __internals } from '../src/agent-api.js';
import { createPgFixture, SKIP_WITHOUT_PG } from './pg-fixture.js';

const URL_VALUE = (process.env.TEST_DATABASE_URL || '').trim();
const SKIP = URL_VALUE ? false : SKIP_WITHOUT_PG;
const fixture = URL_VALUE ? createPgFixture(URL_VALUE, { prefix: 'arevk' }) : null;

const PASSWORD = 'correct horse battery staple';
let passwordHashCache = null;
async function passwordHash() {
  if (!passwordHashCache) passwordHashCache = await (await import('../src/auth.js')).hashPassword(PASSWORD);
  return passwordHashCache;
}

async function withFreshDb(fn) {
  return fixture.withFreshDatabase((ctx) => fn(ctx.pool, ctx), { log: () => {}, poolMax: 6 });
}

const NO_LOG = { warn() {}, info() {}, error() {} };

/** 种子：fde 账号 + LLM 活绑定（建会话的预检要过第一道）+ 一把 agent_api 令牌。 */
async function seedUser(pool, { login, binding = false, role = 'fde' }) {
  const roleRow = await pool.query('SELECT id FROM roles WHERE name = $1', [role]);
  const roleId = roleRow.rows[0]?.id;
  if (!roleId) throw new Error(`seed: role ${role} not found`);
  const userId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO users (id, login, password_hash, status, role_id, email, must_change_password, file_upload_enabled, mail_otp_enabled, totp_login_enabled)
     VALUES ($1, $2, $3, 'active', $4, NULL, false, true, false, false)`,
    [userId, login, await passwordHash(), roleId],
  );
  if (binding) {
    await pool.query(
      `INSERT INTO fde_llm_bindings (fde_id, gateway, key_id, key_alias, state, generation, provider_id, api_key, main_model_id, main_model_name)
       VALUES ($1, 'litellm', 'key-1', $2, 'active', 1, 'litellm-cred', 'sk-test-virtual-key', 'gpt-test-main', 'gpt-test-main')`,
      [userId, `alias-${login}`],
    );
  }
  return { userId };
}

/** 真签发一把 agent_api 令牌（`api_tokens` 真行 ⇒ 真 `revokeToken` 能命中）。 */
async function mintAgentToken(pool, { userId, name }) {
  const plain = generateApiToken();
  const row = await mintToken(pool, { userId, name, tokenHash: hashApiToken(plain), kind: 'agent_api' });
  return { tokenId: row.id, plain };
}

/** 该令牌的一个 agent-api 会话（`subject_id` = 令牌 id，与 `agent-api.js` 建会话同口径）。 */
async function addSession(pool, { userId, subjectId }) {
  const r = await pool.query(
    `INSERT INTO chat_sessions (user_id, title, title_source, status, origin, subject_type, subject_id, mode, cwd, project_id, kind)
     VALUES ($1, '', 'auto', 'active', 'agent_api', 'agent_api', $2, 'writable', NULL, NULL, 'main')
     RETURNING id, last_seq`,
    [userId, subjectId],
  );
  return r.rows[0].id;
}

async function addRun(pool, { sessionId, status = 'running', executor = 'portal', toolSnapshot = null }) {
  const runId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO runs (id, session_id, status, trigger_kind, executor, tool_snapshot)
     VALUES ($1, $2, $3, 'user_send', $4, $5::jsonb)`,
    [runId, sessionId, status, executor, JSON.stringify(toolSnapshot ?? [])],
  );
  return runId;
}

const readRun = async (pool, runId) => (await pool.query(
  `SELECT id, session_id, status, termination, error, rounds, ended_at, cancel_requested_at FROM runs WHERE id = $1`, [runId],
)).rows[0] ?? null;
const eventsOf = async (pool, runId, type) => (await pool.query(
  `SELECT seq, client_event_id, type, payload FROM run_events WHERE run_id = $1 AND type = $2 ORDER BY seq`, [runId, type],
)).rows;
const auditsOf = async (pool, action) => (await pool.query(
  `SELECT actor_id, action, target, details FROM audit_log WHERE action = $1 ORDER BY id`, [action],
)).rows;
const readCall = async (pool, callId) => (await pool.query(
  `SELECT call_id, run_id, session_id, seq, status, error FROM agent_tool_calls WHERE call_id = $1`, [callId],
)).rows[0] ?? null;
const lastSeq = async (pool, sessionId) => Number((await pool.query(
  `SELECT last_seq FROM chat_sessions WHERE id = $1`, [sessionId],
)).rows[0].last_seq);

// ── ① 真吊销 + 真取消：三类活跃态全收敛，pending 一起死，事件顺序与账都对 ──────────────
test('真库：真 revokeToken + helper ⇒ 该令牌的 queued/running/cancelling run 收敛 finished+aborted，pending→cancelled 且事件排在 run_end 前', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId } = await seedUser(pool, { login: 'arevk-main' });
    // 吊销的 actor 是**真管理员**（`audit_log.actor_id` 有外键 ⇒ 编一个野 uuid 会被真库拒）。
    const { userId: adminId } = await seedUser(pool, { login: 'arevk-main-admin', role: 'admin' });
    const { tokenId } = await mintAgentToken(pool, { userId, name: 'tok-main' });

    const sessQueued = await addSession(pool, { userId, subjectId: tokenId });
    const sessRunning = await addSession(pool, { userId, subjectId: tokenId });
    const sessCancelling = await addSession(pool, { userId, subjectId: tokenId });
    const runQueued = await addRun(pool, { sessionId: sessQueued, status: 'queued' });
    const runRunning = await addRun(pool, { sessionId: sessRunning, status: 'running' });
    const runCancelling = await addRun(pool, { sessionId: sessCancelling, status: 'cancelling' });

    // 一条真 pending 中继（走真 `beginCall`：行 + 同 seq 事件 + 审计）。
    const relay = createToolRelay({ pool, log: NO_LOG, pollMs: 10 });
    const { callId } = await relay.beginCall({ sessionId: sessRunning, runId: runRunning, actorId: userId, toolName: 'lookup', args: { q: '吊销前' } });
    const beforeSeq = await lastSeq(pool, sessRunning);

    const rev = await revokeToken(pool, { userId, tokenId });
    assert.equal(rev.outcome, 'revoked', '吊销本身先落库（fail-closed 的那一半）');

    const settled = await cancelPortalRunsForToken(pool, { tokenId, actorId: adminId, log: NO_LOG });
    assert.equal(settled.length, 3, '三类活跃态都该被收敛');

    for (const runId of [runQueued, runRunning, runCancelling]) {
      const run = await readRun(pool, runId);
      assert.equal(run.status, 'finished', `${runId} 该 finished`);
      assert.equal(run.termination.reason, 'aborted');
      assert.ok(run.ended_at);
      assert.equal(run.error, null, 'aborted 不进 error（与 offboard 同形态）');
      const ends = await eventsOf(pool, runId, 'run_end');
      assert.equal(ends.length, 1, 'run_end 恰一条（真 ON CONFLICT 生效）');
    }

    // pending 中继：真行 cancelled + 取消结果事件 seq **早于**同一 run 的 run_end。
    const call = await readCall(pool, callId);
    assert.equal(call.status, 'cancelled');
    assert.equal(call.error.code, 'tool_cancelled');
    const results = await eventsOf(pool, runRunning, 'agent_tool_result');
    assert.equal(results.length, 1);
    assert.deepEqual(results[0].payload, { call_id: callId, status: 'cancelled', ok: false });
    const runEnd = (await eventsOf(pool, runRunning, 'run_end'))[0];
    assert.ok(Number(results[0].seq) < Number(runEnd.seq), '§6.6：取消结果在 run_end 之前');
    assert.equal(Number(await lastSeq(pool, sessRunning)), Number(beforeSeq) + 2, '取消结果 + run_end 各发一号');

    // 审计：每 run 一条 run_cancelled（actor=管理员，details 只有 id）+ 每条取消一条 tool_result。
    const cancelAudits = await auditsOf(pool, 'agent_api.run_cancelled');
    assert.equal(cancelAudits.length, 3);
    for (const a of cancelAudits) {
      assert.equal(a.actor_id, adminId);
      assert.deepEqual(Object.keys(a.details).sort(), ['run_id', 'session_id', 'token_id']);
      assert.equal(a.details.token_id, tokenId);
    }
    assert.equal((await auditsOf(pool, 'agent_api.tool_result')).length, 1, '取消的调用记一条，不翻倍');
  });
});

// ── ② 迟到结果：真结果端点折成 409 tool_call_expired，run_end 仍唯一 ──────────────────
test('真库：吊销后回带工具结果 ⇒ 409 tool_call_expired + 拒收审计；run_end 仍只一条', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId } = await seedUser(pool, { login: 'arevk-late' });
    const { tokenId } = await mintAgentToken(pool, { userId, name: 'tok-late' });
    const sessionId = await addSession(pool, { userId, subjectId: tokenId });
    const runId = await addRun(pool, { sessionId, status: 'running' });
    const relay = createToolRelay({ pool, log: NO_LOG, pollMs: 10 });
    const { callId } = await relay.beginCall({ sessionId, runId, actorId: userId, toolName: 'lookup', args: {} });

    await revokeToken(pool, { userId, tokenId });
    await cancelPortalRunsForToken(pool, { tokenId, log: NO_LOG });

    let err = null;
    try {
      await __internals.submitToolCallResult(pool, { userId, subjectId: tokenId, sessionId, callId, body: { ok: true, content: '迟到的结果' } });
    } catch (e) { err = e; }
    assert.equal(err?.code, 'tool_call_expired', '§6.4：已 cancelled 的调用不接受迟到结果');
    assert.equal(err?.httpStatus, 409);
    assert.equal((await readCall(pool, callId)).status, 'cancelled', '行不被迟到结果改写');
    const late = (await auditsOf(pool, 'agent_api.tool_result')).find((a) => a.details?.status === 'cancelled' && a.details?.ok === true);
    assert.ok(late, '拒收也要有账');
    assert.equal((await eventsOf(pool, runId, 'run_end')).length, 1, '拒收不改终态、不补第二条 run_end');
    assert.equal((await readRun(pool, runId)).status, 'finished');
  });
});

// ── ③ 幂等 + 作用域：重复调用零动作，别的令牌/容器 run 不动 ───────────────────────────
test('真库：重复调用幂等（零新账）；别的令牌与容器执行体的 run 不误伤', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId } = await seedUser(pool, { login: 'arevk-scope' });
    const { tokenId: tokA } = await mintAgentToken(pool, { userId, name: 'tok-a' });
    const { tokenId: tokB } = await mintAgentToken(pool, { userId, name: 'tok-b' });
    const sessA = await addSession(pool, { userId, subjectId: tokA });
    const sessB = await addSession(pool, { userId, subjectId: tokB });
    const sessC = await addSession(pool, { userId, subjectId: tokA });
    const runA = await addRun(pool, { sessionId: sessA, status: 'running' });
    const runB = await addRun(pool, { sessionId: sessB, status: 'running' });
    const runC = await addRun(pool, { sessionId: sessC, status: 'running', executor: 'container' });
    const seqBBefore = await lastSeq(pool, sessB);

    await revokeToken(pool, { userId, tokenId: tokA });
    const first = await cancelPortalRunsForToken(pool, { tokenId: tokA, log: NO_LOG });
    assert.deepEqual(first.map((s) => s.runId), [runA], '只动这把令牌的 portal run');
    assert.equal((await readRun(pool, runB)).status, 'running', '另一把令牌的 run 不动');
    assert.equal((await readRun(pool, runC)).status, 'running', '容器执行体的 run 不动（租约/offboard 那套管）');
    assert.equal(await lastSeq(pool, sessB), seqBBefore);

    const auditsBefore = (await auditsOf(pool, 'agent_api.run_cancelled')).length;
    const second = await cancelPortalRunsForToken(pool, { tokenId: tokA, log: NO_LOG });
    assert.deepEqual(second, [], '第二次查不到活跃 run ⇒ 零动作');
    assert.equal((await auditsOf(pool, 'agent_api.run_cancelled')).length, auditsBefore, '账不翻倍');
    assert.equal((await eventsOf(pool, runA, 'run_end')).length, 1);

    // 吊销本身也幂等（`already` 分支同样会调 helper）
    const again = await revokeToken(pool, { userId, tokenId: tokA });
    assert.equal(again.outcome, 'already');
    assert.deepEqual(await cancelPortalRunsForToken(pool, { tokenId: tokA, log: NO_LOG }), []);
    // 空 tokenId 守卫
    assert.deepEqual(await cancelPortalRunsForToken(pool, { log: NO_LOG }), []);
  });
});

// ── ④ 本地端到端组合腿：建会话 → 起 run → 工具调用 → 回带 → 历史 → 吊销 → 停在途 run ──
test('端到端（真 DB + 真 route + fake spawnWorker）：建会话起 run → 工具中继回带 → 历史可见 → 吊销取消在途 run 并在历史落成 aborted', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId } = await seedUser(pool, { login: 'arevk-e2e', binding: true });
    const { tokenId } = await mintAgentToken(pool, { userId, name: 'tok-e2e' });

    // ① 真 route 建会话 + 起首个 run（幂等台账 + 预检 + run_start 事件全真）。
    const created = await __internals.createAgentSession(pool, {
      userId,
      subjectId: tokenId,
      body: { text: '帮我查一下天气', tools: [{ name: 'weather', description: '查天气', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }] },
      headers: { 'idempotency-key': `idem-${crypto.randomUUID()}` },
      ctx: { log: NO_LOG },
    });
    assert.equal(created.status, 202);
    const sessionId = created.body.session_id;
    const runId = created.body.run_id;
    assert.ok(runId, '带 text ⇒ 同事务起 run');
    assert.equal(created.body.state, 'busy');

    // ② 执行器（fake spawnWorker）拾取 ⇒ running，Worker 收到带工具快照的 init。
    const registry = new Map();
    const spawnWorker = (init, { onMessage, onExit }) => {
      const handle = {
        init, posted: [],
        postMessage(m) { handle.posted.push(m); },
        async terminate() { handle.terminated = true; },
        emitToolCall(m) { return onMessage({ type: 'tool_call', runId: init.runId, ...m }); },
        crash(code = 1) { return onExit({ code }); },
      };
      registry.set(init.runId, handle);
      return handle;
    };
    const ex = createPortalRunExecutor({ pool, gatewayUrl: 'http://gw', spawnWorker, pollIntervalMs: 30, log: NO_LOG, toolPollMs: 10 });
    await ex.tick();
    assert.equal((await readRun(pool, runId)).status, 'running', '执行器把 queued 拾取成 running');
    const handle = registry.get(runId);
    assert.ok(handle, 'Worker 起来了');

    // ③ Worker 报一次工具调用 ⇒ 真 pending 行；caller 经真结果端点回带 ⇒ Worker 收到 tool_result。
    handle.emitToolCall({ callId: 'call-1', name: 'weather', args: { city: '杭州' } });
    let callRow = null;
    for (let i = 0; i < 60 && !callRow; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      const rows = (await pool.query(`SELECT call_id, status FROM agent_tool_calls WHERE run_id = $1`, [runId])).rows;
      callRow = rows[0] ?? null;
    }
    assert.ok(callRow, 'pending 行经真中继落库');
    const posted = await __internals.submitToolCallResult(pool, {
      userId, subjectId: tokenId, sessionId, callId: callRow.call_id, body: { ok: true, content: { text: '杭州 26 度' } },
    });
    assert.equal(posted.status, 200);
    for (let i = 0; i < 60 && !handle.posted.some((m) => m.type === 'tool_result'); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const got = handle.posted.find((m) => m.type === 'tool_result');
    assert.ok(got, '结果按 callId 回带给 Worker');
    assert.equal(got.ok, true);
    assert.deepEqual(got.content, { text: '杭州 26 度' });

    // ④ 历史端点：这次调用看得见（行 + 状态）。
    const hist1 = await __internals.getAgentHistory(pool, { userId, subjectId: tokenId, sessionId, afterSeq: 0, limit: 100 });
    assert.equal(hist1.status, 200);
    assert.equal(hist1.body.tool_calls.length, 1);
    assert.equal(hist1.body.tool_calls[0].status, 'done');

    // ⑤ Worker 再报一次调用但**没人回带**（模拟 caller 掉线）⇒ pending 悬着，正好被吊销收掉。
    handle.emitToolCall({ callId: 'call-2', name: 'weather', args: { city: '宁波' } });
    let pending2 = null;
    for (let i = 0; i < 60 && !pending2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      const rows = (await pool.query(`SELECT call_id, status FROM agent_tool_calls WHERE run_id = $1 AND status = 'pending'`, [runId])).rows;
      pending2 = rows[0] ?? null;
    }
    assert.ok(pending2, '第二次调用停在 pending（等 caller）');

    // ⑥ 吊销：先真 `revokeToken`（新请求立刻被挡），再 helper 取消在途 run + pending。
    const rev = await revokeToken(pool, { userId, tokenId });
    assert.equal(rev.outcome, 'revoked');
    const settled = await cancelPortalRunsForToken(pool, { tokenId, actorId: userId, log: NO_LOG });
    assert.deepEqual(settled.map((s) => s.runId), [runId]);

    // 等待者被叫醒 ⇒ Worker 侧拿到 cancelled 结局（不用等兜底轮询命中）。
    for (let i = 0; i < 60 && !handle.posted.some((m) => m.type === 'tool_result' && m.status === 'cancelled'); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const cancelledBack = handle.posted.find((m) => m.type === 'tool_result' && m.status === 'cancelled');
    assert.ok(cancelledBack, '未回带的调用以 cancelled 结局回带（§6.3 词表）');
    assert.equal((await readCall(pool, pending2.call_id)).status, 'cancelled');

    // live Worker 由执行器的 terminal 检测停掉（abort + terminate，3a 的 `stopLiveRun`）。
    for (let i = 0; i < 80 && !handle.terminated; i += 1) {
      await ex.tick();
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(handle.terminated, 'tick 发现 DB 已终态 ⇒ 停掉 live Worker');
    assert.ok(handle.posted.some((m) => m.type === 'abort'), '停之前先发了 abort（`stopLiveRun` 的口径）');
    await ex.stop();

    // 终态与账：finished + aborted，run_end 恰一条且是最后一条。
    const run = await readRun(pool, runId);
    assert.equal(run.status, 'finished');
    assert.equal(run.termination.reason, 'aborted');
    const ends = await eventsOf(pool, runId, 'run_end');
    assert.equal(ends.length, 1, 'run_end 唯一（执行器与吊销取消不双写）');
    const all = (await pool.query(`SELECT seq, type FROM run_events WHERE run_id = $1 ORDER BY seq`, [runId])).rows;
    assert.equal(all[all.length - 1].type, 'run_end', 'run_end 是该 run 事件的最后一条');
    assert.equal(Number(ends[0].seq) > Number((await eventsOf(pool, runId, 'agent_tool_result')).slice(-1)[0].seq), true);

    // 历史投影：两次调用都在，第二次是 cancelled；run_end 让界面收到「已中止」。
    const hist2 = await __internals.getAgentHistory(pool, { userId, subjectId: tokenId, sessionId, afterSeq: 0, limit: 100 });
    const byId = new Map(hist2.body.tool_calls.map((c) => [c.call_id, c]));
    assert.equal(byId.get(callRow.call_id).status, 'done');
    assert.equal(byId.get(pending2.call_id).status, 'cancelled', '历史里那次没答的调用已收尸');

    // 吊销后同一令牌的迟到回带 ⇒ 409（真端点、真错误码）。
    let late = null;
    try {
      await __internals.submitToolCallResult(pool, { userId, subjectId: tokenId, sessionId, callId: pending2.call_id, body: { ok: true, content: '晚了' } });
    } catch (e) { late = e; }
    assert.equal(late?.code, 'tool_call_expired');
    assert.equal(late?.httpStatus, 409);
  });
});
