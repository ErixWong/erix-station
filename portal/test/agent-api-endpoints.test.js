// portal/test/agent-api-endpoints.test.js —— issue #1356 切片 1：`/api/agent/*` 五端点 + 鉴权/幂等/历史投影。
//
// 判据（依 `docs/design/agent-api.md` §3/§4.5/§5.3/§6.1/§7）：
//   建会话（无 text→idle / 有 text→busy 且写锚点+run+run_start）/ 续会话 / 查询状态（state 映射）
//   / 历史投影（正文来自 transcript，不读 messages.content；agent_tool_calls 按 seq 合并；after_seq/limit）
//   / 取消（活跃 202 / 无活跃 409 no_active_run）；Idempotency-Key 强制 + 同键重放 + 异 body 409；
//   跨 token 404；无 LLM 绑定 409 llm_not_configured；活跃 run 续写 409 run_in_progress；
//   tools 与 recall_read 冲突 400；sessionListFilters 排除 agent_api；postMessage 拒绝 agent_api 会话。
// 隔离约定（docs/testing.md §2.1）：注入内存 fake pool，直调 `routeAgentApi` / 领域函数，不碰真实 DB、不起 HTTP。
import test from 'node:test';
import assert from 'node:assert/strict';
import { routeAgentApi, __internals } from '../src/agent-api.js';
import { listSessions, postMessage, fetchSession, getSession, stopSession } from '../src/sessions.js';

const USER_ID = '30000000-0000-4000-8000-000000000001';
const TOKEN_ID = '40000000-0000-4000-8000-0000000000aa';
const OTHER_TOKEN_ID = '40000000-0000-4000-8000-0000000000bb';
const SESSION_ID = '50000000-0000-4000-8000-0000000000c1';
const RUN_ID = '60000000-0000-4000-8000-0000000000d1';
const at = (second) => new Date(Date.UTC(2026, 9, 7, 0, 0, second));
const text = (value) => [{ type: 'text', text: value }];

const session = (token = TOKEN_ID) => ({ user: { id: USER_ID }, token: { id: token } });
const q = (params = {}) => new URLSearchParams(params);

/** 内存 fake pool：扮 agent-api + idempotency + postMessage/listSessions 用到的核心 SQL。 */
class FakeAgentPool {
  constructor(seed = {}) {
    this.sessions = seed.sessions ?? [];           // chat_sessions 行（含 subject_type/subject_id/origin/last_seq/title）
    this.runs = seed.runs ?? [];                   // runs 行（含 status/termination/executor/tool_snapshot/queued_at）
    this.messages = seed.messages ?? [];
    this.runEvents = seed.runEvents ?? [];
    this.agentToolCalls = seed.agentToolCalls ?? [];
    this.transcriptRows = seed.transcriptRows ?? []; // transcript_rounds 行
    this.llmOk = seed.llmOk ?? true;
    this.idem = new Map();
    this.seq = seed.seq ?? 0;
    this.connects = 0;
    this.sqlLog = [];
  }

  _nextSeq() { this.seq += 1; return this.seq; }

  async query(sqlRaw, params = []) {
    const sql = String(sqlRaw);
    this.sqlLog.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });

    // ── 事务控制 / 会话锁──
    if (/^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(sql)) return { rows: [], rowCount: 0 };

    // ── 幂等台账（内存模拟 idempotency_keys）──
    if (sql.includes('INSERT INTO idempotency_keys')) {
      const [userId, endpoint, key, hash, claimToken] = params;
      const k = `${userId}|${endpoint}|${key}`;
      if (this.idem.has(k)) return { rows: [], rowCount: 0 };
      this.idem.set(k, { state: 'in_progress', request_hash: hash, claim_token: claimToken, status_code: null, response: null, created_at: new Date() });
      return { rows: [{ claimed: 1 }], rowCount: 1 };
    }
    if (sql.includes('FROM idempotency_keys') && sql.includes("state = 'done'")) {
      const [userId, endpoint, key] = params;
      const row = this.idem.get(`${userId}|${endpoint}|${key}`);
      return { rows: row && row.state === 'done' ? [row] : [] };
    }
    if (sql.includes('UPDATE idempotency_keys') && sql.includes("SET state = 'done'")) {
      const [userId, endpoint, key, statusCode, response, claimToken] = params;
      const row = this.idem.get(`${userId}|${endpoint}|${key}`);
      if (!row || row.state !== 'in_progress' || row.claim_token !== claimToken) return { rows: [], rowCount: 0 };
      row.state = 'done'; row.status_code = statusCode; row.response = JSON.parse(response);
      return { rows: [{ state: 'done' }], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM idempotency_keys') && params.length === 4) {
      const [userId, endpoint, key, claimToken] = params;
      const k = `${userId}|${endpoint}|${key}`;
      const row = this.idem.get(k);
      if (row && row.state === 'in_progress' && row.claim_token === claimToken) this.idem.delete(k);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM idempotency_keys')) { // findRow（claim 失败后的归属判定）
      const [userId, endpoint, key] = params;
      const row = this.idem.get(`${userId}|${endpoint}|${key}`);
      return { rows: row ? [row] : [] };
    }

    // ── LLM 上游预检第一道（active litellm 绑定存在性：`SELECT 1 FROM fde_llm_bindings ...`）──
    // ⚠ fetchSession / listSessions 的大 SELECT 内嵌 `FROM fde_llm_bindings` 子查询（模型派生列），
    //   会被本分支抢先命中——预检语句**不**含 `FROM chat_sessions`，用它排除。
    if (sql.includes('FROM fde_llm_bindings') && sql.includes("state = 'active'") && !sql.includes('FROM chat_sessions')) {
      return { rows: this.llmOk ? [{ ok: 1 }] : [] };
    }

    // ── 续会话事务内 session 行锁（`SELECT id FROM chat_sessions WHERE id = $1 FOR UPDATE`）──
    if (sql.includes('FROM chat_sessions WHERE id = $1 FOR UPDATE')) {
      const [id] = params;
      const row = this.sessions.find((s) => s.id === id);
      return { rows: row ? [{ id: row.id }] : [] };
    }
    // ── assertAgentSession（:id 归属）──
    if (sql.includes('FROM chat_sessions') && sql.includes("subject_type = 'agent_api'") && sql.includes('AND subject_id = $3')) {
      const [id, userId, subjectId] = params;
      const row = this.sessions.find((s) => s.id === id && s.user_id === userId && s.subject_type === 'agent_api' && s.subject_id === subjectId);
      return { rows: row ? [row] : [] };
    }
    // ── chat_sessions INSERT（建会话）──
    if (sql.includes('INSERT INTO chat_sessions')) {
      const [userId, title, subjectId] = params;
      const id = `new-session-${this.sessions.length + 1}`;
      const row = { id, user_id: userId, title, title_source: 'auto', status: 'active', origin: 'agent_api', subject_type: 'agent_api', subject_id: subjectId, mode: 'writable', cwd: null, project_id: null, kind: 'main', last_seq: 0 };
      this.sessions.push(row);
      // 建会话后的 seq 计数按会话独立；本 fake 用全局 seq 足够（单会话测试）。
      return { rows: [{ id, last_seq: 0 }] };
    }

    // ── seq 分配器（last_seq +1）──
    if (sql.includes('UPDATE chat_sessions SET last_seq = last_seq + 1')) {
      return { rows: [{ last_seq: this._nextSeq() }] };
    }
    // ── messages 锚点 INSERT / run_id 回填 ──
    if (sql.includes('INSERT INTO messages')) {
      const [sessionId, seq] = params;
      const id = `msg-${seq}`;
      this.messages.push({ id, session_id: sessionId, seq: Number(seq), role: 'user', content: '', run_id: null, synthetic: false, attachments: [], created_at: at(Number(seq)) });
      return { rows: [{ id, seq: Number(seq) }] };
    }
    if (sql.includes('UPDATE messages SET run_id')) {
      const [messageId, runId] = params;
      const m = this.messages.find((x) => x.id === messageId);
      if (m) m.run_id = runId;
      return { rows: [], rowCount: 1 };
    }
    // ── transcript：appendUserInputTurn 写 / 历史读 ──
    if (sql.includes('INSERT INTO transcript_rounds') || sql.includes('INSERT INTO transcript_messages')) {
      // 无既有同 dedup_key 行⇒插入成功（返一行=无冲突）；ON CONFLICT DO NOTHING 未命中不报错。
      return { rows: [{ id: `tr-${this.sqlLog.length}` }], rowCount: 1 };
    }
    // 预写用户轮后的读回（transcript_messages / transcript_rounds 空⇒无既有行）。
    if (sql.includes('FROM transcript_messages')) return { rows: [] };
    if (sql.includes('FROM transcript_rounds')) {
      return { rows: [...this.transcriptRows] };
    }
    // ── messages 读：锚点窗口（`FROM messages`）/ userAnchors（`role = 'user'`）──
    if (sql.includes('FROM messages')) {
      const sessionId = params[0];
      const after = Number(params[1] ?? 0);
      const rows = this.messages.filter((m) => m.session_id === sessionId && Number(m.seq) > after)
        .sort((a, b) => Number(a.seq) - Number(b.seq));
      if (sql.includes("role = 'user'")) {
        return { rows: rows.filter((m) => m.role === 'user').map((m) => ({ id: m.id, run_id: m.run_id ?? null, seq: Number(m.seq), synthetic: !!m.synthetic, anchor_text: m.content ?? '', created_at: m.created_at })) };
      }
      const limit = Number(params[2]);
      const windowed = Number.isFinite(limit) && limit > 0 ? rows.slice(0, limit) : rows;
      return { rows: windowed.map((m) => ({ id: m.id, run_id: m.run_id ?? null, seq: Number(m.seq), role: m.role, content: m.synthetic ? (m.content ?? '') : null, synthetic: !!m.synthetic, attachments: m.attachments ?? [], cancelled_at: m.cancelled_at ?? null, created_at: m.created_at })) };
    }
    // ── runs INSERT / active / last / cancel UPDATE ──
    if (sql.includes('INSERT INTO runs')) {
      const [id, sessionId, toolSnapshot] = params;
      this.runs.push({ id, session_id: sessionId, status: 'queued', trigger_kind: 'user_send', executor: 'portal', tool_snapshot: toolSnapshot, termination: null, queued_at: at(1) });
      return { rows: [{ id, status: 'queued' }] };
    }
    if (sql.includes('UPDATE runs SET status = ') && sql.includes('cancel_requested_at')) {
      const [runId] = params;
      const r = this.runs.find((x) => x.id === runId);
      if (r) r.status = 'cancelling';
      return { rows: [], rowCount: 1 };
    }
    // run_events INSERT（type/ts 为 SQL 内联字面量，不入 params）
    if (sql.includes('INSERT INTO run_events')) {
      const [runId, sessionId, seq, clientEventId, payload] = params;
      const tail = (sql.match(/VALUES[\s\S]*\)/) || [''])[0];
      const type = (tail.match(/'([a-z_]+)'/) || [])[1] || null;
      this.runEvents.push({ run_id: runId, session_id: sessionId, seq: Number(seq), client_event_id: clientEventId, type, payload });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM run_events')) return { rows: [] };
    // ── agent_tool_calls pending / 历史 ──
    if (sql.includes('FROM agent_tool_calls')) {
      const sessionId = params[0];
      const rows = this.agentToolCalls.filter((r) => r.session_id === sessionId);
      if (sql.includes("status = 'pending'")) return { rows: rows.filter((r) => r.status === 'pending') };
      const after = Number(params[1] ?? 0);
      return { rows: rows.filter((r) => Number(r.seq) > after) };
    }
    // ── runs 读：active（IN ACTIVE_RUN_STATES）与 last（finished/failed）——靠 SQL 文本分岔 ──
    if (sql.includes('FROM runs') && sql.includes('ORDER BY queued_at DESC LIMIT 1')) {
      const sessionId = params[0];
      const scoped = this.runs.filter((r) => r.session_id === sessionId);
      if (sql.includes("status IN ('finished', 'failed')")) {
        const last = scoped.filter((r) => r.status === 'finished' || r.status === 'failed').sort((a, b) => b.queued_at - a.queued_at)[0];
        return { rows: last ? [last] : [] };
      }
      // active
      const active = scoped.filter((r) => ['queued', 'running', 'cancelling'].includes(r.status)).sort((a, b) => b.queued_at - a.queued_at)[0];
      return { rows: active ? [active] : [] };
    }
    if (sql.includes('FROM runs')) { // 活跃 run 存在性检查（continue）
      const sessionId = params[0];
      const active = this.runs.find((r) => r.session_id === sessionId && ['queued', 'running', 'cancelling'].includes(r.status));
      return { rows: active ? [active] : [] };
    }
    // ── postMessage 的 fetchSession（`FROM chat_sessions s WHERE s.id = $1`）──
    if (sql.includes('FROM chat_sessions s') && /WHERE s\.id = \$1/.test(sql)) {
      const row = this.sessions.find((s) => s.id === params[0]);
      return { rows: row ? [row] : [] };
    }
    // ── listSessions / sessionListFilters：捕获 where，返回空 ──
    if (sql.includes('FROM chat_sessions s')) {
      return { rows: [] };
    }
    if (sql.includes('COUNT')) return { rows: [{ total: 0 }] };
    throw new Error(`FakeAgentPool: 未识别的 SQL: ${sql.replace(/\s+/g, ' ').trim().slice(0, 120)}`);
  }

  async connect() {
    this.connects += 1;
    const pool = this;
    return { query: (sql, params) => pool.query(sql, params), release() {} };
  }
}

const agentSessionRow = (overrides = {}) => ({
  id: SESSION_ID, user_id: USER_ID, title: 't', title_source: 'auto', status: 'active',
  origin: 'agent_api', subject_type: 'agent_api', subject_id: TOKEN_ID, mode: 'writable',
  cwd: null, project_id: null, kind: 'main', last_seq: 0, ...overrides,
});

// ── 建会话 ───────────────────────────────────────────────────────────────────────
test('POST /api/agent/sessions（无 text）→ 202 {session_id, state:idle}，不建 run', async () => {
  const pool = new FakeAgentPool();
  const out = await routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k1' },
    body: {}, pool, session: session(), ctx: {},
  });
  assert.equal(out.status, 202);
  assert.ok(out.body.session_id);
  assert.equal(out.body.state, 'idle');
  assert.equal(out.body.run_id, undefined);
  assert.equal(pool.runs.length, 0);
});

test('POST /api/agent/sessions（有 text+tools）→ 202 busy，写锚点 + run(executor=portal,无 run_queue) + run_start', async () => {
  const pool = new FakeAgentPool();
  const out = await routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k1' },
    body: { text: '查上月订单量', tools: [{ name: 'sql_query', input_schema: { type: 'object' } }] },
    pool, session: session(), ctx: {},
  });
  assert.equal(out.status, 202);
  assert.equal(out.body.state, 'busy');
  assert.ok(out.body.run_id);
  assert.equal(pool.runs.length, 1);
  assert.equal(pool.runs[0].executor, 'portal');
  assert.equal(pool.runs[0].status, 'queued');
  assert.ok(JSON.parse(pool.runs[0].tool_snapshot).some((t) => t.name === 'sql_query'));
  assert.equal(pool.messages.length, 1);          // 用户锚点
  assert.equal(pool.messages[0].role, 'user');
  assert.equal(pool.messages[0].run_id, out.body.run_id); // 锚点已关联 run
  assert.ok(pool.runEvents.some((e) => e.type === 'run_start'));
});

test('POST /api/agent/sessions（有 text 缺 tools）→ 400 validation_failed', async () => {
  const pool = new FakeAgentPool();
  await assert.rejects(
    () => routeAgentApi({ method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k1' }, body: { text: 'x' }, pool, session: session(), ctx: {} }),
    (e) => e.httpStatus === 400 && e.code === 'validation_failed',
  );
});

test('POST /api/agent/sessions（缺 Idempotency-Key）→ 400 validation_failed', async () => {
  const pool = new FakeAgentPool();
  await assert.rejects(
    () => routeAgentApi({ method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: {}, body: {}, pool, session: session(), ctx: {} }),
    (e) => e.httpStatus === 400 && e.code === 'validation_failed' && e.details.field === 'Idempotency-Key',
  );
});

test('Idempotency 同键同 body 重放 → 回放同一响应、不再建 run；异 body → 409 idempotency_conflict', async () => {
  const pool = new FakeAgentPool();
  const args = (body, key = 'k1') => ({ method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': key }, body, pool, session: session(), ctx: {} });
  const first = await routeAgentApi(args({ text: 'hi', tools: [] }));
  const replay = await routeAgentApi(args({ text: 'hi', tools: [] }));
  assert.deepEqual(replay.body, first.body);
  assert.equal(pool.runs.length, 1); // 重放不产生第二次副作用
  await assert.rejects(
    () => routeAgentApi(args({ text: 'different', tools: [] })),
    (e) => e.httpStatus === 409,
  );
});

test('create：text 给了空串 → 400 validation_failed（不落到下游 appendUserInputTurn 的 TypeError/500）', async () => {
  const pool = new FakeAgentPool();
  await assert.rejects(
    () => routeAgentApi({ method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-empty' }, body: { text: '  ', tools: [] }, pool, session: session(), ctx: {} }),
    (e) => e.httpStatus === 400 && e.code === 'validation_failed' && e.details.field === 'text',
  );
  assert.equal(pool.sessions.length, 0);
});

test('tools 名与 recall_read 冲突 → 400 validation_failed details.conflicting', async () => {
  const pool = new FakeAgentPool();
  await assert.rejects(
    () => routeAgentApi({ method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k1' }, body: { text: 'x', tools: [{ name: 'recall_read' }] }, pool, session: session(), ctx: {} }),
    (e) => e.httpStatus === 400 && e.code === 'validation_failed' && Array.isArray(e.details.conflicting) && e.details.conflicting.includes('recall_read'),
  );
});

test('create：无 LLM 绑定 → 409 llm_not_configured（不建会话/run）', async () => {
  const pool = new FakeAgentPool({ llmOk: false });
  await assert.rejects(
    () => routeAgentApi({ method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k1' }, body: { text: 'x', tools: [] }, pool, session: session(), ctx: {} }),
    (e) => (e.httpStatus ?? e.status) === 409 && e.code === 'llm_not_configured',
  );
  assert.equal(pool.runs.length, 0);
});

// ── 续会话 ───────────────────────────────────────────────────────────────────────
test('POST .../messages 续会话 → 202 {run_id, state:busy}', async () => {
  const pool = new FakeAgentPool({ sessions: [agentSessionRow()] });
  const out = await routeAgentApi({
    method: 'POST', pathname: `/api/agent/sessions/${SESSION_ID}/messages`, query: q(),
    headers: { 'idempotency-key': 'k2' }, body: { text: '按周分布', tools: [] }, pool, session: session(), ctx: {},
  });
  assert.equal(out.status, 202);
  assert.equal(out.body.state, 'busy');
  assert.ok(out.body.run_id);
});

test('POST .../messages：同会话已有活跃 run → 409 run_in_progress', async () => {
  const pool = new FakeAgentPool({
    sessions: [agentSessionRow()],
    runs: [{ id: RUN_ID, session_id: SESSION_ID, status: 'running', queued_at: at(1) }],
  });
  await assert.rejects(
    () => routeAgentApi({ method: 'POST', pathname: `/api/agent/sessions/${SESSION_ID}/messages`, query: q(), headers: { 'idempotency-key': 'k2' }, body: { text: 'x', tools: [] }, pool, session: session(), ctx: {} }),
    (e) => e.httpStatus === 409 && e.code === 'run_in_progress',
  );
});

test('POST .../messages：text/tools 必填；缺 → 400', async () => {
  const pool = new FakeAgentPool({ sessions: [agentSessionRow()] });
  await assert.rejects(
    () => routeAgentApi({ method: 'POST', pathname: `/api/agent/sessions/${SESSION_ID}/messages`, query: q(), headers: { 'idempotency-key': 'k2' }, body: { tools: [] }, pool, session: session(), ctx: {} }),
    (e) => e.httpStatus === 400 && e.code === 'validation_failed',
  );
});

test('跨 token 访问（不同 subject_id）→ 404 session_not_found（不泄露存在性）', async () => {
  const pool = new FakeAgentPool({ sessions: [agentSessionRow()] });
  await assert.rejects(
    () => routeAgentApi({ method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}`, query: q(), headers: {}, body: null, pool, session: session(OTHER_TOKEN_ID), ctx: {} }),
    (e) => e.httpStatus === 404 && e.code === 'session_not_found',
  );
});

// ── 查询状态 ─────────────────────────────────────────────────────────────────────
test('GET /api/agent/sessions/:id：busy（有活跃 run，含 current_run + pending_tool_calls）', async () => {
  const pool = new FakeAgentPool({
    sessions: [agentSessionRow({ last_seq: 5 })],
    runs: [{ id: RUN_ID, session_id: SESSION_ID, status: 'running', queued_at: at(1) }],
    agentToolCalls: [{ session_id: SESSION_ID, call_id: 'atc_1', seq: 4, tool_name: 'sql_query', args: { sql: 'select 1' }, status: 'pending', created_at: at(2) }],
  });
  const out = await routeAgentApi({ method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}`, query: q(), headers: {}, body: null, pool, session: session(), ctx: {} });
  assert.equal(out.status, 200);
  assert.equal(out.body.state, 'busy');
  assert.equal(out.body.last_seq, 5);
  assert.equal(out.body.current_run.run_id, RUN_ID);
  assert.deepEqual(out.body.pending_tool_calls.map((p) => p.call_id), ['atc_1']);
});

test('GET：state 映射 done / error（末个 run 终态）+ idle（无 run）', async () => {
  const mk = (runs, lastSeq = 3) => new FakeAgentPool({ sessions: [agentSessionRow({ last_seq: lastSeq })], runs });
  const done = await routeAgentApi({ method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}`, query: q(), headers: {}, body: null, pool: mk([{ id: RUN_ID, session_id: SESSION_ID, status: 'finished', termination: { reason: 'end_turn' }, queued_at: at(1) }]), session: session(), ctx: {} });
  assert.equal(done.body.state, 'done');
  const errAbort = await routeAgentApi({ method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}`, query: q(), headers: {}, body: null, pool: mk([{ id: RUN_ID, session_id: SESSION_ID, status: 'finished', termination: { reason: 'aborted' }, queued_at: at(1) }]), session: session(), ctx: {} });
  assert.equal(errAbort.body.state, 'error');
  const errFailed = await routeAgentApi({ method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}`, query: q(), headers: {}, body: null, pool: mk([{ id: RUN_ID, session_id: SESSION_ID, status: 'failed', termination: null, queued_at: at(1) }]), session: session(), ctx: {} });
  assert.equal(errFailed.body.state, 'error');
  const idle = await routeAgentApi({ method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}`, query: q(), headers: {}, body: null, pool: mk([]), session: session(), ctx: {} });
  assert.equal(idle.body.state, 'idle');
});

// ── 历史投影 ─────────────────────────────────────────────────────────────────────
test('GET .../messages：正文来自 transcript 投影（不读 messages.content），合并 agent_tool_calls，支持 after_seq/limit', async () => {
  const anchors = [
    { id: 'u1', run_id: RUN_ID, seq: 1, role: 'user', content: null, synthetic: false, attachments: [], cancelled_at: null, created_at: at(1) },
    { id: 'a1', run_id: RUN_ID, seq: 2, role: 'assistant', content: null, synthetic: false, attachments: [], cancelled_at: null, created_at: at(2) },
  ];
  const transcriptRows = [
    { run_id: RUN_ID, round: 0, dedup_key: `${SESSION_ID}:input:u1`, record: { round: 0, roundKey: `${SESSION_ID}:round:0`, dedupKey: `${SESSION_ID}:input:u1`, messages: [{ role: 'user', content: text('查订单') }] }, created_at: at(1) },
    { run_id: RUN_ID, round: 1, dedup_key: `${SESSION_ID}:engine:round:1`, record: { round: 1, roundKey: `${SESSION_ID}:round:1`, dedupKey: `${SESSION_ID}:engine:round:1`, messages: [{ role: 'assistant', content: text('一万单') }], response: { content: text('一万单'), stopReason: 'end_turn' } }, created_at: at(2) },
  ];
  const pool = new FakeAgentPool({
    sessions: [agentSessionRow({ last_seq: 4 })],
    transcriptRows,
    agentToolCalls: [{ session_id: SESSION_ID, call_id: 'atc_9', seq: 3, tool_name: 'sql_query', args: {}, status: 'done', result: { ok: true, content: 'x' }, error: null, created_at: at(3), completed_at: at(3) }],
  });
  // 让 fake 的 messages 读返回种子锚点（覆盖默认空）——用 messages 表。
  pool.messages = anchors.map((a) => ({ ...a, session_id: SESSION_ID }));

  const out = await routeAgentApi({ method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}/messages`, query: q(), headers: {}, body: null, pool, session: session(), ctx: {} });
  assert.equal(out.status, 200);
  assert.equal(out.body.last_seq, 4);
  // 正文来自 transcript（'一万单'），锚点 content 是 null → 若误读 messages.content 会是 ''。
  const assistant = out.body.messages.find((m) => m.role === 'assistant');
  assert.ok(assistant, '有 assistant 消息');
  assert.match(assistant.content, /一万单/);
  const user = out.body.messages.find((m) => m.role === 'user');
  assert.match(user.content, /查订单/);
  // tool_calls 按 seq 合并
  assert.deepEqual(out.body.tool_calls.map((t) => t.call_id), ['atc_9']);
  assert.equal(out.body.tool_calls[0].seq, 3);
});

test('GET .../messages：after_seq 游标只回更新的消息/工具调用', async () => {
  const pool = new FakeAgentPool({
    sessions: [agentSessionRow({ last_seq: 4 })],
    agentToolCalls: [
      { session_id: SESSION_ID, call_id: 'atc_1', seq: 1, tool_name: 'a', status: 'done', result: null, error: null, created_at: at(1), completed_at: at(1) },
      { session_id: SESSION_ID, call_id: 'atc_2', seq: 3, tool_name: 'b', status: 'done', result: null, error: null, created_at: at(2), completed_at: at(2) },
    ],
  });
  const out = await routeAgentApi({ method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}/messages`, query: q({ after_seq: '2' }), headers: {}, body: null, pool, session: session(), ctx: {} });
  assert.deepEqual(out.body.tool_calls.map((t) => t.call_id), ['atc_2']);
});

// ── 取消 ─────────────────────────────────────────────────────────────────────────
test('POST .../cancel：有活跃 run → 202 {run_id, state:busy} 并置 cancelling', async () => {
  const pool = new FakeAgentPool({
    sessions: [agentSessionRow()],
    runs: [{ id: RUN_ID, session_id: SESSION_ID, status: 'queued', queued_at: at(1) }],
  });
  const out = await routeAgentApi({ method: 'POST', pathname: `/api/agent/sessions/${SESSION_ID}/cancel`, query: q(), headers: {}, body: null, pool, session: session(), ctx: {} });
  assert.equal(out.status, 202);
  assert.equal(out.body.run_id, RUN_ID);
  assert.equal(pool.runs[0].status, 'cancelling');
});

test('POST .../cancel：无活跃 run → 409 no_active_run', async () => {
  const pool = new FakeAgentPool({ sessions: [agentSessionRow()], runs: [] });
  await assert.rejects(
    () => routeAgentApi({ method: 'POST', pathname: `/api/agent/sessions/${SESSION_ID}/cancel`, query: q(), headers: {}, body: null, pool, session: session(), ctx: {} }),
    (e) => e.httpStatus === 409 && e.code === 'no_active_run',
  );
});

// ── 方法校验 / 未知子路径 ──────────────────────────────────────────────────────────
test('GET /api/agent/sessions → 405（v1 无列表端点）；未知子路径 → 404', async () => {
  const pool = new FakeAgentPool();
  await assert.rejects(
    () => routeAgentApi({ method: 'GET', pathname: '/api/agent/sessions', query: q(), headers: {}, body: null, pool, session: session(), ctx: {} }),
    (e) => e.httpStatus === 405,
  );
  await assert.rejects(
    () => routeAgentApi({ method: 'GET', pathname: '/api/agent/ping', query: q(), headers: {}, body: null, pool, session: session(), ctx: {} }),
    (e) => e.httpStatus === 404,
  );
});

// ── 既有面收口 ────────────────────────────────────────────────────────────────────
test('sessionListFilters 默认排除 origin/subject_type=agent_api', async () => {
  const pool = new FakeAgentPool();
  await listSessions(pool, { userId: USER_ID });
  const sql = pool.sqlLog.map((s) => s.sql).join('\n');
  assert.match(sql, /s\.origin IS NULL OR s\.origin <> 'agent_api'/);
  assert.match(sql, /s\.subject_type IS NULL OR s\.subject_type <> 'agent_api'/);
});

test('postMessage 对 agent_api 会话拒绝（会话已先被 fetchSession 挡为 404，不泄露存在性）', async () => {
  // issue #1356 评审 cp-2612310958-m6d9g5（BLOCKING）：agent-api 会话在既有人机面一律 404。
  // postMessage 内那条 `session_read_only` 守卫保留作防御（直调/调用序变了也不会漏），
  // 但实际命中顺序是 fetchSession 先抛 404 ⇒ 断言 404。
  const pool = new FakeAgentPool({ llmOk: true });
  pool.sessions = [agentSessionRow({ id: SESSION_ID })];
  await assert.rejects(
    () => postMessage(pool, { userId: USER_ID, sessionId: SESSION_ID, content: 'hi' }),
    (e) => e.httpStatus === 404 && e.code === 'not_found',
  );
});

// 评审 BLOCKING 补测：owner cookie 侧（人机面）读写 agent_api 会话一律 404（不泄露存在性）。
test('owner 人机面读/停 agent_api 会话 → 404（fetchSession / getSession / stopSession）', async () => {
  for (const row of [
    agentSessionRow({ id: SESSION_ID }),
    agentSessionRow({ id: SESSION_ID, subject_type: 'human', origin: 'agent_api' }),
  ]) {
    const pool = new FakeAgentPool({ llmOk: true });
    pool.sessions = [{ ...row }];
    await assert.rejects(
      () => fetchSession(pool, SESSION_ID, USER_ID),
      (e) => e.httpStatus === 404 && e.code === 'not_found',
      'fetchSession 404',
    );
    await assert.rejects(
      () => getSession(pool, { userId: USER_ID, sessionId: SESSION_ID }),
      (e) => e.httpStatus === 404 && e.code === 'not_found',
      'getSession 404',
    );
    await assert.rejects(
      () => stopSession(pool, { userId: USER_ID, sessionId: SESSION_ID }),
      (e) => e.httpStatus === 404 && e.code === 'not_found',
      'stopSession 404',
    );
  }
});
