// portal/test/agent-api-db.test.js —— issue #1356 切片 1 的**真库腿**（评审 cp-2612310958-m6d9g5 #8）。
//
// 为什么要有这一腿：`agent-api-endpoints.test.js` 全在内存 fake pool 上跑（按 SQL 文本裁决），
// 于是「SQL 真的能在 postgres 上执行吗」「事务失败真的回滚吗」「审计/幂等行真的落库了吗」
// 这三件事假库**够不到**（docs/testing.md §2.1 的分工：假库测语义，真库测 SQL 层与持久性）。
//
// 本腿盯的三件事：
//   ① create（text+tools）后 `chat_sessions`（subject_type/subject_id/origin/mode/cwd/project_id）、
//      `messages` 锚点、`transcript_rounds` 预写、`runs`（executor=portal/queued/tool_snapshot）、
//      `run_events` 的 `run_start`、`audit_log`、`idempotency_keys` 全部真实落库；
//   ② continue 起第二个 run 并留第二条审计；
//   ③ `INSERT INTO runs` 抛错 ⇒ **整笔业务事务回滚**（会话/锚点/transcript/审计全无残留），
//      幂等占位被释放（无 `done` 残留），错误原样上抛。
//
// 夹具口径逐字照 `api-tokens-db.test.js`：`TEST_DATABASE_URL` 未设 ⇒ 整文件 skip；
// 每条用例自建自删库，绝不碰真库 station-db。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { routeAgentApi, __resetAgentRateLimitsForTests } from '../src/agent-api.js';
import { AGENT_SYSTEM_PROMPT_VERSION } from '../src/agent-prompt.js'; // #1362 3c-1：run_start 记账的 prompt 版本
import { generateApiToken, hashApiToken, mintToken } from '../src/api-tokens.js';
import { createPgFixture, SKIP_WITHOUT_PG } from './pg-fixture.js';

const URL_VALUE = (process.env.TEST_DATABASE_URL || '').trim();
const SKIP = URL_VALUE ? false : SKIP_WITHOUT_PG;
const fixture = URL_VALUE ? createPgFixture(URL_VALUE, { prefix: 'agapi' }) : null;

const PASSWORD = 'correct horse battery staple';
let passwordHashCache = null;
async function passwordHash() {
  if (!passwordHashCache) passwordHashCache = await (await import('../src/auth.js')).hashPassword(PASSWORD);
  return passwordHashCache;
}

async function withFreshDb(fn) {
  return fixture.withFreshDatabase((ctx) => fn(ctx.pool, ctx), { log: () => {} });
}

/**
 * 种子：fde 角色账号 + LLM 绑定（active + litellm + api_key + main_model_id ⇒ 满足
 * `assertFdeLlmReady` 第一道；第二道在 `ctx.llmGateway` 为 null 时是 `skipped`，故无需网关）
 * + 一枚 `api_tokens`（`kind` 默认 `agent_api`，migration 0074）。
 */
async function seedStack(pool, { login }) {
  const roleRow = await pool.query('SELECT id FROM roles WHERE name = $1', ['fde']);
  const roleId = roleRow.rows[0]?.id;
  if (!roleId) throw new Error('seedStack: role fde not found（0064 roles seed 缺失）');
  const userId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO users
       (id, login, password_hash, status, role_id, email,
        must_change_password, file_upload_enabled, mail_otp_enabled, totp_login_enabled)
     VALUES ($1, $2, $3, 'active', $4, NULL, false, true, false, false)`,
    [userId, login, await passwordHash(), roleId],
  );
  // 0010 起 llm_providers / llm_models 已改名为 *_retired，模型目录真相在 LiteLLM；
  // fde_llm_bindings.provider_id / main_model_id 已改为 text（无本地 FK）⇒ 只种绑定行即可。
  await pool.query(
    `INSERT INTO fde_llm_bindings
       (fde_id, gateway, key_id, key_alias, state, generation, provider_id, api_key, main_model_id)
     VALUES ($1, 'litellm', 'key-1', $2, 'active', 1, 'litellm-cred', 'sk-test-virtual-key', 'gpt-test-main')`,
    [userId, `alias-${login}`],
  );
  const tokenRow = await mintToken(pool, {
    userId, name: `ci-${login}`, tokenHash: hashApiToken(generateApiToken()),
  });
  if (!tokenRow?.id) throw new Error('seedStack: mintToken 未返回 api_tokens 行');
  return { userId, tokenId: tokenRow.id };
}

/** 会话行 + 各表读回（真库口径：SELECT 真列，不复算）。 */
async function rowsOf(pool, sql, params = []) {
  return (await pool.query(sql, params)).rows;
}

// ── ① create 真实落库 ─────────────────────────────────────────────────────────────
test('#8 真库：create(text+tools) 落齐会话/锚点/transcript/run/run_start/审计/幂等', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, tokenId } = await seedStack(pool, { login: 'ag-create' });
    __resetAgentRateLimitsForTests();
    const out = await routeAgentApi({
      method: 'POST', pathname: '/api/agent/sessions', query: new URLSearchParams(),
      headers: { 'idempotency-key': 'k-create' },
      body: { text: '查上月订单量', tools: [{ name: 'sql_query', description: '跑 SQL', input_schema: { type: 'object' } }] },
      pool, session: { user: { id: userId }, token: { id: tokenId } }, ctx: {},
    });
    assert.equal(out.status, 202);
    const sessionId = out.body.session_id;
    const runId = out.body.run_id;
    assert.ok(runId, '带 text 必须起 run');

    // 会话行：agent-api 归属面逐列核（§4.1）
    const s = (await rowsOf(pool, 'SELECT * FROM chat_sessions WHERE id = $1', [sessionId]))[0];
    assert.ok(s, 'chat_sessions 有行');
    assert.equal(s.user_id, userId);
    assert.equal(s.subject_type, 'agent_api');
    assert.equal(s.subject_id, tokenId, 'subject_id = api_tokens.id（凭证归属）');
    assert.equal(s.origin, 'agent_api');
    assert.equal(s.mode, 'writable');
    assert.equal(s.cwd, null, 'agent-api 会话无工作区');
    assert.equal(s.project_id, null);
    assert.equal(s.kind, 'main');
    assert.equal(s.title, '查上月订单量', '标题取首条输入（零 LLM）');

    // messages 锚点：一条 user 锚点、seq=1、已关联 run
    const messages = await rowsOf(pool, 'SELECT id, seq, role, run_id, synthetic FROM messages WHERE session_id = $1 ORDER BY seq', [sessionId]);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].role, 'user');
    assert.equal(Number(messages[0].seq), 1);
    assert.equal(messages[0].run_id, runId, '锚点已回填 run_id');
    assert.equal(messages[0].synthetic, false);

    // transcript 预写：用户轮必须进 store（否则下一个 run 会吃掉用户的话）。
    // #261231-09（方案 C）：预写走 `mode:'pending'` ⇒ 落 `transcript_events` 的 `input-pending` 行，
    // 不再写 `transcript_rounds` 轮行；引擎开新轮前才物化成 `messages` 通道行。
    const pendEvents = await rowsOf(pool,
      'SELECT event_key, kind, payload FROM transcript_events WHERE transcript_key = $1 AND kind = $2 ORDER BY append_seq',
      [sessionId, 'input-pending']);
    assert.ok(pendEvents.length >= 1, 'transcript_events 有 input-pending 预写行');
    assert.equal(pendEvents[0].event_key, `input-pending:${messages[0].id}`, 'eventKey = input-pending:<锚点 messageId>');
    const pendingPayload = typeof pendEvents[0].payload === 'string' ? JSON.parse(pendEvents[0].payload) : pendEvents[0].payload;
    assert.ok(JSON.stringify(pendingPayload).includes('查上月订单量'), 'pending 事件含用户原文');
    const rounds = await rowsOf(pool, 'SELECT round FROM transcript_rounds WHERE transcript_key = $1', [sessionId]);
    assert.equal(rounds.length, 0, '预写不写 transcript_rounds 轮行（pending 语义）');

    // run 行：容器无关（executor=portal）、queued、带 tool_snapshot
    const run = (await rowsOf(pool, 'SELECT executor, status, trigger_kind, tool_snapshot FROM runs WHERE id = $1', [runId]))[0];
    assert.ok(run, 'runs 有行');
    assert.equal(run.executor, 'portal');
    assert.equal(run.status, 'queued');
    assert.equal(run.trigger_kind, 'user_send');
    const snapshot = typeof run.tool_snapshot === 'string' ? JSON.parse(run.tool_snapshot) : run.tool_snapshot;
    assert.ok(Array.isArray(snapshot) && snapshot[0].name === 'sql_query', 'tool_snapshot 存调用方原声明');

    // run_events：run_start 一条，client_event_id 稳定；payload 带 prompt_version（§6.5 版本记在 run 上）
    const events = await rowsOf(pool, 'SELECT type, seq, client_event_id, payload FROM run_events WHERE run_id = $1 ORDER BY seq', [runId]);
    assert.deepEqual(events.map((e) => e.type), ['run_start']);
    assert.equal(events[0].client_event_id, `${runId}:run_start`);
    const startPayload = typeof events[0].payload === 'string' ? JSON.parse(events[0].payload) : events[0].payload;
    assert.equal(startPayload.prompt_version, AGENT_SYSTEM_PROMPT_VERSION, '真库腿：run_start.payload.prompt_version');

    // 审计：actor = 令牌属主，details 只有 id 与计数（不含正文）
    const audit = await rowsOf(pool, 'SELECT actor_id, action, target, details FROM audit_log WHERE action = $1', ['agent_api.session_created']);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor_id, userId);
    assert.equal(audit[0].target, sessionId);
    const details = typeof audit[0].details === 'string' ? JSON.parse(audit[0].details) : audit[0].details;
    assert.equal(details.session_id, sessionId);
    assert.equal(details.run_id, runId);
    assert.equal(details.tools_count, 1);
    assert.ok(!JSON.stringify(details).includes('查上月订单量'), '审计不含会话正文');

    // 幂等台账：endpoint 带 token 作用域（评审 #2），状态已收敛为 done/202
    const keys = await rowsOf(pool, 'SELECT endpoint, state, status_code FROM idempotency_keys WHERE user_id = $1 AND key = $2', [userId, 'k-create']);
    assert.equal(keys.length, 1);
    assert.match(keys[0].endpoint, new RegExp(`#${tokenId}$`), 'endpoint 按 token 作用域隔离');
    assert.equal(keys[0].state, 'done');
    assert.equal(keys[0].status_code, 202);
  });
});

// ── ② continue 起第二个 run + 第二条审计 ──────────────────────────────────────────
test('#8 真库：continue 起第二个 run 并留 agent_api.message_posted 审计', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, tokenId } = await seedStack(pool, { login: 'ag-continue' });
    __resetAgentRateLimitsForTests();
    const created = await routeAgentApi({
      method: 'POST', pathname: '/api/agent/sessions', query: new URLSearchParams(),
      headers: { 'idempotency-key': 'k-c1' }, body: { text: '第一句', tools: [] },
      pool, session: { user: { id: userId }, token: { id: tokenId } }, ctx: {},
    });
    assert.equal(created.status, 202);
    const sessionId = created.body.session_id;
    // 切片 1 没有执行器，首个 run 会一直停在 queued（活跃）⇒ 手工收尾，模拟「跑完了」。
    await pool.query(`UPDATE runs SET status = 'finished' WHERE id = $1`, [created.body.run_id]);

    const next = await routeAgentApi({
      method: 'POST', pathname: `/api/agent/sessions/${sessionId}/messages`, query: new URLSearchParams(),
      headers: { 'idempotency-key': 'k-c2' }, body: { text: '第二句', tools: [{ name: 'http_get' }] },
      pool, session: { user: { id: userId }, token: { id: tokenId } }, ctx: {},
    });
    assert.equal(next.status, 202);
    assert.equal(next.body.state, 'busy');

    const runCount = (await rowsOf(pool, 'SELECT count(*)::int AS n FROM runs WHERE session_id = $1', [sessionId]))[0].n;
    assert.equal(runCount, 2, '两次请求各一个 run');
    const anchorCount = (await rowsOf(pool, 'SELECT count(*)::int AS n FROM messages WHERE session_id = $1', [sessionId]))[0].n;
    assert.equal(anchorCount, 2, '两条用户锚点');
    const audit = await rowsOf(pool, 'SELECT action, actor_id, details FROM audit_log WHERE action = $1', ['agent_api.message_posted']);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor_id, userId);
    const details = typeof audit[0].details === 'string' ? JSON.parse(audit[0].details) : audit[0].details;
    assert.equal(details.session_id, sessionId);
    assert.equal(details.run_id, next.body.run_id);

    // 取消：置 cancelling 并留第三条审计
    const cancelled = await routeAgentApi({
      method: 'POST', pathname: `/api/agent/sessions/${sessionId}/cancel`, query: new URLSearchParams(),
      headers: {}, body: null, pool, session: { user: { id: userId }, token: { id: tokenId } }, ctx: {},
    });
    assert.equal(cancelled.status, 202);
    const runRow = (await rowsOf(pool, 'SELECT status, cancel_requested_at FROM runs WHERE id = $1', [next.body.run_id]))[0];
    assert.equal(runRow.status, 'cancelling');
    assert.ok(runRow.cancel_requested_at, 'cancel_requested_at 已置');
    const cancelAudit = await rowsOf(pool, 'SELECT actor_id, target FROM audit_log WHERE action = $1', ['agent_api.run_cancelled']);
    assert.equal(cancelAudit.length, 1);
    assert.equal(cancelAudit[0].actor_id, userId);
    assert.equal(cancelAudit[0].target, next.body.run_id);
  });
});

// ── ③ 写 run 失败 ⇒ 整笔回滚 ──────────────────────────────────────────────────────
test('#8 真库：INSERT INTO runs 抛错 ⇒ 会话/锚点/transcript/审计全无残留，错误上抛', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const { userId, tokenId } = await seedStack(pool, { login: 'ag-rollback' });
    __resetAgentRateLimitsForTests();
    let armed = true;
    // 只包 client（业务事务走 client.query）；`INSERT INTO runs` 第一次命中就炸。
    const failingPool = {
      query: (sql, params) => pool.query(sql, params),
      connect: async () => {
        const client = await pool.connect();
        return {
          query: async (sql, params) => {
            if (armed && /INSERT INTO runs/.test(String(sql))) {
              armed = false;
              throw new Error('boom: INSERT INTO runs failed');
            }
            return client.query(sql, params);
          },
          release: () => client.release(),
        };
      },
    };
    await assert.rejects(
      () => routeAgentApi({
        method: 'POST', pathname: '/api/agent/sessions', query: new URLSearchParams(),
        headers: { 'idempotency-key': 'k-rollback' }, body: { text: '会失败的一句', tools: [] },
        pool: failingPool, session: { user: { id: userId }, token: { id: tokenId } }, ctx: {},
      }),
      /boom: INSERT INTO runs failed/,
      '错误必须原样上抛（不是被吞成 202）',
    );

    const residue = (await pool.query(
      `SELECT
         (SELECT count(*) FROM chat_sessions WHERE subject_type = 'agent_api') AS sessions,
         (SELECT count(*) FROM messages) AS messages,
         (SELECT count(*) FROM transcript_rounds) AS rounds,
         (SELECT count(*) FROM runs) AS runs,
         (SELECT count(*) FROM audit_log WHERE action LIKE 'agent_api.%') AS audit,
         (SELECT count(*) FROM idempotency_keys WHERE key = 'k-rollback') AS idem`,
    )).rows[0];
    for (const [table, count] of Object.entries(residue)) {
      assert.equal(Number(count), 0, `${table} 不得留下残留（事务必须整笔回滚）`);
    }
  });
});

// ── ④ 切片 2 工具结果端点真库腿：CAS/幂等/JSONB/事务回滚/迟到审计 ─────────────────────
async function seedAgentSession(pool, login) {
  const { userId, tokenId } = await seedStack(pool, { login });
  __resetAgentRateLimitsForTests();
  const created = await routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: new URLSearchParams(),
    headers: { 'idempotency-key': `k-${login}` }, body: { text: '跑一下工具', tools: [{ name: 'grep' }] },
    pool, session: { user: { id: userId }, token: { id: tokenId } }, ctx: {},
  });
  assert.equal(created.status, 202);
  return { userId, tokenId, sessionId: created.body.session_id, runId: created.body.run_id };
}

async function seedToolCall(pool, { sessionId, runId, status = 'pending' }) {
  const lastSeq = Number((await rowsOf(pool, 'SELECT last_seq FROM chat_sessions WHERE id = $1', [sessionId]))[0].last_seq);
  const seq = lastSeq + 1;
  await pool.query('UPDATE chat_sessions SET last_seq = $2 WHERE id = $1', [sessionId, seq]);
  const callId = `atc_${crypto.randomBytes(6).toString('hex')}`;
  await pool.query(
    `INSERT INTO agent_tool_calls
       (id, call_id, session_id, run_id, seq, tool_name, args, status, created_at)
     VALUES ($1, $2, $3, $4, $5, 'grep', '{"p":1}'::jsonb, $6, now())`,
    [callId, callId, sessionId, runId, seq, status],
  );
  return callId;
}

const submitResult = (pool, { userId, tokenId, sessionId, callId, body }) => routeAgentApi({
  method: 'POST', pathname: `/api/agent/sessions/${sessionId}/tool-calls/${callId}/result`,
  query: new URLSearchParams(), headers: {}, body, pool,
  session: { user: { id: userId }, token: { id: tokenId } }, ctx: {},
});

test('#1359 真库：工具结果 CAS 写 jsonb + run_event + 审计；同规范化结果幂等 200，异结果 409', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const st = await seedAgentSession(pool, 'ag-tool-ok');
    const callId = await seedToolCall(pool, st);
    const first = await submitResult(pool, { ...st, callId, body: { ok: true, content: { a: 1, b: 'x' } } });
    assert.equal(first.status, 200);
    assert.equal(first.body.status, 'done');
    const row = (await rowsOf(pool, 'SELECT status, result, error, completed_at FROM agent_tool_calls WHERE call_id = $1', [callId]))[0];
    assert.equal(row.status, 'done');
    assert.deepEqual(row.result, { a: 1, b: 'x' }, 'jsonb 对象结构保留');
    assert.equal(row.error, null);
    assert.ok(row.completed_at, 'completed_at 已写');
    const ev = await rowsOf(pool, "SELECT seq, client_event_id, payload FROM run_events WHERE type = 'agent_tool_result'");
    assert.equal(ev.length, 1);
    assert.equal(ev[0].client_event_id, `${callId}:result`);
    const au = await rowsOf(pool, "SELECT actor_id, target, details FROM audit_log WHERE action = 'agent_api.tool_result'");
    assert.equal(au.length, 1);
    assert.equal(au[0].actor_id, st.userId);
    assert.equal(au[0].target, callId);
    const details = typeof au[0].details === 'string' ? JSON.parse(au[0].details) : au[0].details;
    assert.equal(details.status, 'done');
    assert.ok(!JSON.stringify(details).includes('"x"'), '审计不含结果正文');

    // 同规范化结果（键序不同）⇒ 幂等 200，不新增事件/审计。
    const dup = await submitResult(pool, { ...st, callId, body: { ok: true, content: { b: 'x', a: 1 } } });
    assert.equal(dup.status, 200);
    assert.equal((await rowsOf(pool, "SELECT count(*)::int AS n FROM run_events WHERE type = 'agent_tool_result'"))[0].n, 1);
    assert.equal((await rowsOf(pool, "SELECT count(*)::int AS n FROM audit_log WHERE action = 'agent_api.tool_result'"))[0].n, 1);
    // 异结果 ⇒ 409。
    await assert.rejects(
      () => submitResult(pool, { ...st, callId, body: { ok: true, content: 'different' } }),
      (e) => e.code === 'tool_call_already_resolved' && e.httpStatus === 409);
  });
});

test('#1359 真库：并发两个不同结果 ⇒ 一胜一 409，唯一事件/审计与胜者一致', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const st = await seedAgentSession(pool, 'ag-tool-race');
    const callId = await seedToolCall(pool, st);
    const results = await Promise.allSettled([
      submitResult(pool, { ...st, callId, body: { ok: true, content: 'winner-a' } }),
      submitResult(pool, { ...st, callId, body: { ok: false, error: 'winner-b' } }),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const bad = results.filter((r) => r.status === 'rejected');
    assert.equal(ok.length, 1, '恰好一个胜者');
    assert.equal(bad.length, 1, '恰好一个败者');
    assert.equal(bad[0].reason.code, 'tool_call_already_resolved');
    assert.equal(bad[0].reason.httpStatus, 409);
    const row = (await rowsOf(pool, 'SELECT status, result, error FROM agent_tool_calls WHERE call_id = $1', [callId]))[0];
    assert.equal(row.status, ok[0].value.body.status);
    const ev = await rowsOf(pool, "SELECT payload FROM run_events WHERE type = 'agent_tool_result'");
    assert.equal(ev.length, 1);
    const au = await rowsOf(pool, "SELECT details FROM audit_log WHERE action = 'agent_api.tool_result'");
    assert.equal(au.length, 1);
    const details = typeof au[0].details === 'string' ? JSON.parse(au[0].details) : au[0].details;
    assert.equal(details.status, row.status);
  });
});

test('#1359 真库：审计写失败 ⇒ 工具结果整笔回滚（行仍 pending、无事件/审计残留）', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const st = await seedAgentSession(pool, 'ag-tool-rb');
    const callId = await seedToolCall(pool, st);
    let armed = true;
    const failingPool = {
      query: (sql, params) => pool.query(sql, params),
      connect: async () => {
        const client = await pool.connect();
        return {
          query: async (sql, params) => {
            if (armed && /INSERT INTO audit_log/.test(String(sql))) {
              armed = false;
              throw new Error('boom: audit insert failed');
            }
            return client.query(sql, params);
          },
          release: () => client.release(),
        };
      },
    };
    await assert.rejects(
      () => submitResult(failingPool, { ...st, callId, body: { ok: true, content: 'will rollback' } }),
      /boom: audit insert failed/);
    const row = (await rowsOf(pool, 'SELECT status, result, error FROM agent_tool_calls WHERE call_id = $1', [callId]))[0];
    assert.equal(row.status, 'pending', 'CAS UPDATE 必须回滚');
    assert.equal(row.result, null);
    assert.equal((await rowsOf(pool, "SELECT count(*)::int AS n FROM run_events WHERE type = 'agent_tool_result'"))[0].n, 0);
    assert.equal((await rowsOf(pool, "SELECT count(*)::int AS n FROM audit_log WHERE action = 'agent_api.tool_result'"))[0].n, 0);
  });
});

test('#1359 真库：timeout/cancelled 迟到结果 409 tool_call_expired + 审计，不改行不写事件', { skip: SKIP }, async () => {
  await withFreshDb(async (pool) => {
    const st = await seedAgentSession(pool, 'ag-tool-exp');
    for (const status of ['timeout', 'cancelled']) {
      const callId = await seedToolCall(pool, { ...st, status });
      await assert.rejects(
        () => submitResult(pool, { ...st, callId, body: { ok: true, content: 'late' } }),
        (e) => e.code === 'tool_call_expired' && e.httpStatus === 409);
      const row = (await rowsOf(pool, 'SELECT status, result FROM agent_tool_calls WHERE call_id = $1', [callId]))[0];
      assert.equal(row.status, status, '不改行');
      assert.equal(row.result, null);
      const au = await rowsOf(pool, "SELECT target, details FROM audit_log WHERE action = 'agent_api.tool_result' AND target = $1", [callId]);
      assert.equal(au.length, 1, '迟到结果必须审计');
      const details = typeof au[0].details === 'string' ? JSON.parse(au[0].details) : au[0].details;
      assert.equal(details.status, status);
      assert.ok(!JSON.stringify(details).includes('late'), '审计不含结果正文');
    }
    assert.equal((await rowsOf(pool, "SELECT count(*)::int AS n FROM run_events WHERE type = 'agent_tool_result'"))[0].n, 0);
  });
});
