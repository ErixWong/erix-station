// portal/test/agent-api-endpoints.test.js —— issue #1356 切片 1：`/api/agent/*` 五端点 + 鉴权/幂等/历史投影。
//
// 判据（依 `docs/design/agent-api.md` §3/§4.5/§5.3/§6.1/§7）：
//   建会话（无 text→idle / 有 text→busy 且写锚点+run+run_start）/ 续会话 / 查询状态（state 映射）
//   / 历史投影（正文来自 transcript，不读 messages.content；agent_tool_calls 按 seq 合并；after_seq/limit）
//   / 取消（活跃 202 / 无活跃 409 no_active_run）；Idempotency-Key 强制 + 同键重放 + 异 body 409；
//   跨 token 404；无 LLM 绑定 409 llm_not_configured；活跃 run 续写 409 run_in_progress；
//   tools 与 recall_read 冲突 400；sessionListFilters 排除 agent_api；postMessage 拒绝 agent_api 会话。
// 隔离约定（docs/testing.md §2.1）：注入内存 fake pool，直调 `routeAgentApi` / 领域函数，不碰真实 DB、不起 HTTP。
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { routeAgentApi, __internals, __resetAgentRateLimitsForTests } from '../src/agent-api.js';
import { AGENT_SYSTEM_PROMPT_VERSION } from '../src/agent-prompt.js'; // #1362 3c-1：run_start 记账的 prompt 版本
import { listSessions, postMessage, fetchSession, getSession, stopSession } from '../src/sessions.js';
import * as internal from '../src/internal.js';

// 评审 #5：每 token 请求限流是进程内状态——本文件所有用例共用同一个 TOKEN_ID，
// 不重置就会第 61 个请求起假 429。每个用例前清空窗口（用例内部自己测限流时再单独重置）。
beforeEach(() => __resetAgentRateLimitsForTests());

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
import { createChannelHandler } from './fake-transcript-channels.js';

class FakeAgentPool {
  constructor(seed = {}) {
    this._channel = createChannelHandler();   // #261231-09：真通道腿（预写走 pending ⇒ 写 events 行）
    this.sessions = seed.sessions ?? [];           // chat_sessions 行（含 subject_type/subject_id/origin/last_seq/title）
    this.runs = seed.runs ?? [];                   // runs 行（含 status/termination/executor/tool_snapshot/queued_at）
    this.messages = seed.messages ?? [];
    this.runEvents = seed.runEvents ?? [];
    this.agentToolCalls = seed.agentToolCalls ?? [];
    this.transcriptRows = seed.transcriptRows ?? []; // transcript_rounds 行
    this.llmOk = seed.llmOk ?? true;
    this.auditRows = seed.auditRows ?? [];            // audit_log 行（action/target/actor_id/details）
    this.activePortalRuns = seed.activePortalRuns ?? 0; // 每 owner 并发 portal run 计数预置（限流测试用）
    // 工单 270102-25：每令牌活跃 run 计数（按 tokenId 预置）与 `runtime_settings` 表行（热读上限用）。
    // `runtimeSettingRows = null` 模拟「表里一行都没有」⇒ 上限落到 registry 默认 4。
    this.activeTokenRuns = seed.activeTokenRuns ?? {};
    this.runtimeSettingRows = seed.runtimeSettingRows ?? null;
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

    // ── 每 owner 并发上限的 advisory 事务锁（`SELECT pg_advisory_xact_lock(hashtext($1))`）──
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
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
    // 预写用户轮后的读回（按 ext_id）与已物化 host-input 的整会话读（selectMessageRows）都走真通道腿：
    // 空表⇒两读都空（与旧逐字不变）；有 seed⇒selectMessageRows 能看到物化行（#261231-09 评审 P1）。
    if (sql.includes('FROM transcript_messages')) {
      const chan = this._channel.handle(sql, params);
      if (chan) return chan;
      return { rows: [] };
    }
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
    // ── 审计写入（评审 SHOULD-FIX #6：`auth.audit` 同事务 INSERT INTO audit_log）──
    if (sql.includes('INSERT INTO audit_log')) {
      const [actorId, action, target, details] = params;
      this.auditRows.push({ actor_id: actorId, action, target, details });
      return { rows: [], rowCount: 1 };
    }

    // ── 运行时配置热读（工单 270102-25：每令牌活跃 run 上限，`SELECT key, value FROM runtime_settings`）──
    if (sql.includes('FROM runtime_settings')) {
      return { rows: this.runtimeSettingRows ?? [] };
    }
    // ── 每令牌活跃 run 计数（工单 270102-25）──
    // ⚠ 条件比下面那条 owner 计数更具体，**必须排在它之前**：两条 SQL 共用 `FROM runs r JOIN chat_sessions s`
    //   这个 join 形状，晚一步就被 owner 分支抢先命中（那后令牌闸看起来形同虚设）。
    if (sql.includes("s.subject_type = 'agent_api' AND s.subject_id = $1") && sql.includes('FROM runs r JOIN chat_sessions s')) {
      return { rows: [{ n: this.activeTokenRuns[params[0]] ?? 0 }] };
    }

    // ── 每 owner 并发 portal run 计数（评审 SHOULD-FIX #5：建 run 前的上限查面）──
    if (sql.includes('FROM runs r JOIN chat_sessions s')) {
      return { rows: [{ n: this.activePortalRuns }] };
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
    if (sql.includes('FROM run_events')) {
      // 回放读（SSE streamSessionEvents）：params [sessionId, lastEventId]，seq > lastEventId、排除 partial_output。
      // 写入测（INSERT）不读回；现有 5 端点不读 run_events ⇒ 仅影响显式 seed runEvents 的用例。
      const sessionId = params[0];
      const after = Number(params[1] ?? -1);
      const rows = this.runEvents
        .filter((e) => e.session_id === sessionId && Number(e.seq) > after && e.type !== 'partial_output')
        .sort((a, b) => Number(a.seq) - Number(b.seq));
      return { rows: rows.map((e) => ({ seq: e.seq, ts: e.ts, run_id: e.run_id, type: e.type, payload: e.payload })) };
    }
    // ── agent_tool_calls CAS UPDATE（#1359 工具结果端点）：params [callId, sessionId, status, result, error] ──
    // result/error 入参是 JSON 字符串（jsonb 列写侧），存时 parse 回值模拟 jsonb 读侧。仅改仍 pending 的行。
    if (sql.includes('UPDATE agent_tool_calls') && sql.includes("status = 'pending'") && sql.includes('RETURNING')) {
      const [callId, sessionId, status, resultCol, errorCol] = params;
      const r = this.agentToolCalls.find(
        (x) => x.call_id === callId && x.session_id === sessionId && x.status === 'pending');
      if (!r) return { rows: [], rowCount: 0 };
      r.status = status;
      r.result = resultCol == null ? null : JSON.parse(resultCol);
      r.error = errorCol == null ? null : JSON.parse(errorCol);
      r.completed_at = new Date().toISOString();
      return { rows: [{ id: r.id, run_id: r.run_id, session_id: r.session_id, status }], rowCount: 1 };
    }
    // ── agent_tool_calls 重读（CAS rowCount 0 后裁决）：params [callId, sessionId]，按 call_id 定位 ──
    if (sql.includes('FROM agent_tool_calls') && sql.includes('call_id = $1 AND session_id = $2')) {
      const [callId, sessionId] = params;
      const r = this.agentToolCalls.find((x) => x.call_id === callId && x.session_id === sessionId);
      return { rows: r ? [{ status: r.status, result: r.result ?? null, error: r.error ?? null, run_id: r.run_id }] : [] };
    }
    // ── agent_tool_calls pending / 历史（历史腿带 LIMIT $3，与锚点同窗）──
    if (sql.includes('FROM agent_tool_calls')) {
      const sessionId = params[0];
      const rows = this.agentToolCalls.filter((r) => r.session_id === sessionId);
      if (sql.includes("status = 'pending'")) return { rows: rows.filter((r) => r.status === 'pending') };
      const after = Number(params[1] ?? 0);
      const scoped = rows.filter((r) => Number(r.seq) > after).sort((a, b) => Number(a.seq) - Number(b.seq));
      const limit = Number(params[2]);
      return { rows: Number.isFinite(limit) && limit > 0 ? scoped.slice(0, limit) : scoped };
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
    // #261231-09（方案 C）：messages / events 两条通道走真仿真（与产品同一把尺）。
    const channelBranch = this._channel.handle(sqlRaw, params);
    if (channelBranch) return channelBranch;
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
  // §6.5：system prompt 版本随 run 记账（`run_start` payload，additive）。
  const start = pool.runEvents.find((e) => e.type === 'run_start');
  const startPayload = typeof start.payload === 'string' ? JSON.parse(start.payload) : start.payload;
  assert.equal(startPayload.prompt_version, AGENT_SYSTEM_PROMPT_VERSION);
  assert.ok(Array.isArray(startPayload.tool_snapshot), '既有 payload 形状不变（tool_snapshot 仍在）');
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

test('Idempotency 同键同 body 重放 → 回放同一响应、不再建 run；异 body → 409 idempotency_key_reuse', async () => {
  const pool = new FakeAgentPool();
  const args = (body, key = 'k1') => ({ method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': key }, body, pool, session: session(), ctx: {} });
  const first = await routeAgentApi(args({ text: 'hi', tools: [] }));
  const replay = await routeAgentApi(args({ text: 'hi', tools: [] }));
  assert.deepEqual(replay.body, first.body);
  assert.equal(pool.runs.length, 1); // 重放不产生第二次副作用
  await assert.rejects(
    () => routeAgentApi(args({ text: 'different', tools: [] })),
    // 评审 #7：同 key 已完成但 body 不同是 `idempotency_key_reuse`（`idempotency_conflict` 只用于
    // 并发未收敛）——`idempotency.js` 一直就是这个形状，文档与本断言对齐到实现。
    (e) => e.httpStatus === 409 && e.code === 'idempotency_key_reuse',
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

test('GET .../messages：run 未执行前（正文只在 input-pending 事件）仍显示用户输入（#261231-09 方案 C）', async () => {
  const pool = new FakeAgentPool({ sessions: [agentSessionRow({ last_seq: 1 })] });
  // 预写走 pending：用户锚点 content 为空（仅锚点），transcript_rounds 还没有任何轮行；
  // 正文只在 events 通道的 `input-pending` 行——getAgentHistory 必须把它投影回来。
  pool.messages = [{ id: 'u1', session_id: SESSION_ID, run_id: null, seq: 1, role: 'user', content: null, synthetic: false, attachments: [], cancelled_at: null, created_at: at(1) }];
  pool._channel.tables.events.push({
    transcript_key: SESSION_ID, event_key: 'input-pending:u1', kind: 'input-pending', round: null,
    payload: { extId: 'u1', message: { role: 'user', meta: { source: 'host-input', extId: 'u1' }, content: text('查一下上月订单') } },
    invocation_id: null, ts: at(1), append_seq: 1, extra: {},
  });
  const out = await routeAgentApi({ method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}/messages`, query: q(), headers: {}, body: null, pool, session: session(), ctx: {} });
  assert.equal(out.status, 200);
  const user = out.body.messages.find((m) => m.role === 'user');
  assert.ok(user, '有 user 消息');
  assert.match(user.content, /查一下上月订单/, 'run 未执行前正文来自 pending 事件（不丢）');
});

test('GET .../messages：已物化 host-input（messages 通道行 + 空 rounds）仍显示用户正文（#261231-09 评审 P1）', async () => {
  const pool = new FakeAgentPool({ sessions: [agentSessionRow({ last_seq: 1 })] });
  pool.messages = [{ id: 'u1', session_id: SESSION_ID, run_id: null, seq: 1, role: 'user', content: null, synthetic: false, attachments: [], cancelled_at: null, created_at: at(1) }];
  // 引擎已物化：正文在 transcript_messages 通道行（ext_id=u1、role=user、meta.source=host-input），transcript_rounds 空。
  pool._channel.tables.messages.push({
    transcript_key: SESSION_ID, ext_id: 'u1', role: 'user', origin: 'host', round: 1, seq: 0,
    message: { role: 'user', meta: { source: 'host-input', extId: 'u1' }, content: text('已物化的订单查询') },
    ts: at(1), append_seq: 1, extra: {},
  });
  const out = await routeAgentApi({ method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}/messages`, query: q(), headers: {}, body: null, pool, session: session(), ctx: {} });
  assert.equal(out.status, 200);
  const user = out.body.messages.find((m) => m.role === 'user');
  assert.ok(user, '有 user 消息');
  assert.match(user.content, /已物化的订单查询/, '物化后正文不丢（从 messages 通道投影）');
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

// ── 评审 cp-2612310958-m6d9g5 补测 ────────────────────────────────────────────────

// #2 create 幂等键按 token 作用域隔离
test('create 幂等键按 token 隔离：同用户两 token 同 key 同 body 各建自己的会话（互不回放）', async () => {
  const pool = new FakeAgentPool();
  const args = (token, key = 'same-key') => ({
    method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': key },
    body: { text: 'hi', tools: [{ name: 'sql_query' }] }, pool, session: session(token), ctx: {},
  });
  const a = await routeAgentApi(args(TOKEN_ID));
  const b = await routeAgentApi(args(OTHER_TOKEN_ID));
  assert.ok(a.body.session_id && b.body.session_id);
  assert.notEqual(a.body.session_id, b.body.session_id, '第二个 token 不得回放第一个 token 的会话');
  assert.equal(pool.sessions.length, 2, '两个 token 各建一条会话');
  assert.equal(pool.runs.length, 2, '两个 token 各起一个 run');
  // 同 token 同 key 仍是重放（不建第三条会话）
  const replay = await routeAgentApi(args(TOKEN_ID));
  assert.deepEqual(replay.body, a.body);
  assert.equal(pool.sessions.length, 2);
});

// #3 空会话不跑 LLM 预检
test('create 空会话不跑 LLM 预检：无绑定 + 无 text → 202 idle；有 text → 409 llm_not_configured', async () => {
  const pool = new FakeAgentPool({ llmOk: false });
  const out = await routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-no-llm' },
    body: {}, pool, session: session(), ctx: {},
  });
  assert.equal(out.status, 202);
  assert.equal(out.body.state, 'idle');
  assert.equal(pool.runs.length, 0);
  assert.ok(
    !pool.sqlLog.some((s) => s.sql.includes('FROM fde_llm_bindings')),
    '空会话不得触发 LLM 预检 SQL',
  );
  await assert.rejects(
    () => routeAgentApi({
      method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-no-llm-2' },
      body: { text: 'x', tools: [] }, pool, session: session(), ctx: {},
    }),
    (e) => (e.httpStatus ?? e.status) === 409 && e.code === 'llm_not_configured',
  );
});

// #4 历史 tool_calls 受 limit 约束
test('GET .../messages：limit 同时约束 tool_calls（与锚点同窗，不再全量投）', async () => {
  const pool = new FakeAgentPool({
    sessions: [agentSessionRow({ last_seq: 3 })],
    agentToolCalls: [
      { session_id: SESSION_ID, call_id: 'atc_1', seq: 1, tool_name: 'a', status: 'done', result: null, error: null, created_at: at(1), completed_at: at(1) },
      { session_id: SESSION_ID, call_id: 'atc_2', seq: 2, tool_name: 'b', status: 'done', result: null, error: null, created_at: at(2), completed_at: at(2) },
      { session_id: SESSION_ID, call_id: 'atc_3', seq: 3, tool_name: 'c', status: 'done', result: null, error: null, created_at: at(3), completed_at: at(3) },
    ],
  });
  const out = await routeAgentApi({
    method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}/messages`, query: q({ limit: '1' }),
    headers: {}, body: null, pool, session: session(), ctx: {},
  });
  assert.equal(out.body.tool_calls.length, 1);
  assert.equal(out.body.tool_calls[0].call_id, 'atc_1');
});

// #9 严格 UUID 形状
test(':id 非 UUID 形态（含 36 个连字符）→ 404 session_not_found，且不问 DB', async () => {
  const pool = new FakeAgentPool();
  for (const raw of ['-'.repeat(36), 'not-a-uuid', '50000000-0000-4000-8000-0000000000c', '%2050000000-0000-4000-8000-0000000000c1']) {
    await assert.rejects(
      () => routeAgentApi({ method: 'GET', pathname: `/api/agent/sessions/${raw}`, query: q(), headers: {}, body: null, pool, session: session(), ctx: {} }),
      (e) => e.httpStatus === 404 && e.code === 'session_not_found',
      `非法 id ${raw} 应 404`,
    );
  }
  assert.equal(pool.sqlLog.length, 0, '形状校验不过就不该发 SQL');
});

// #10 非对象 JSON body
test('非对象 JSON body（[] / "x" / 3 / true）→ 400 validation_failed details.field=body', async () => {
  const pool = new FakeAgentPool({ sessions: [agentSessionRow()] });
  for (const b of [[], 'x', 3, true]) {
    await assert.rejects(
      () => routeAgentApi({
        method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-body' },
        body: b, pool, session: session(), ctx: {},
      }),
      (e) => e.httpStatus === 400 && e.code === 'validation_failed' && e.details?.field === 'body',
      `body=${JSON.stringify(b)} 应 400`,
    );
  }
  // 合法形态仍通过：数组里的 tools 元素不受影响
  const out = await routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-body-ok' },
    body: { tools: [] }, pool, session: session(), ctx: {},
  });
  assert.equal(out.status, 202);
});

// #11 超大工具声明按 §6.4 clip 口径：入口不拒绝，快照存原声明
test('超大工具声明：入口不 400，tool_snapshot 原样保存（裁剪留给执行器 §6.4）', async () => {
  const pool = new FakeAgentPool();
  const bigDescription = 'x'.repeat(5000);
  const bigSchema = { type: 'object', properties: { blob: { type: 'string', description: 'y'.repeat(3000) } } };
  const out = await routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-big-tools' },
    body: { text: 'hi', tools: [{ name: 'big_tool', description: bigDescription, input_schema: bigSchema }] },
    pool, session: session(), ctx: {},
  });
  assert.equal(out.status, 202);
  const snap = JSON.parse(pool.runs[0].tool_snapshot);
  assert.equal(snap[0].description, bigDescription, 'description 原样入快照（不裁剪、不拒绝）');
  assert.equal(JSON.stringify(snap[0].input_schema), JSON.stringify(bigSchema), 'input_schema 原样入快照');
  // 类型仍校验：非字符串 description / 非对象 input_schema 一律 400
  await assert.rejects(
    () => routeAgentApi({
      method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-bad-tools' },
      body: { text: 'hi', tools: [{ name: 't', description: 42 }] }, pool, session: session(), ctx: {},
    }),
    (e) => e.httpStatus === 400 && e.code === 'validation_failed',
  );
  await assert.rejects(
    () => routeAgentApi({
      method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-bad-schema' },
      body: { text: 'hi', tools: [{ name: 't', input_schema: 'nope' }] }, pool, session: session(), ctx: {},
    }),
    (e) => e.httpStatus === 400 && e.code === 'validation_failed',
  );
});

// #5a 每 owner 并发 portal run 上限
test('每 owner 并发 portal run 上限（4）→ 429 rate_limited(retryable)；上限内放行', async () => {
  const limit = __internals.AGENT_MAX_ACTIVE_RUNS_PER_OWNER;
  const full = new FakeAgentPool({ sessions: [agentSessionRow()], activePortalRuns: limit });
  await assert.rejects(
    () => routeAgentApi({
      method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-quota-1' },
      body: { text: 'hi', tools: [] }, pool: full, session: session(), ctx: {},
    }),
    (e) => e.httpStatus === 429 && e.code === 'rate_limited' && e.retryable === true,
    'create 建 run 前撞并发上限',
  );
  assert.equal(full.runs.length, 0, '超限不建 run');
  await assert.rejects(
    () => routeAgentApi({
      method: 'POST', pathname: `/api/agent/sessions/${SESSION_ID}/messages`, query: q(),
      headers: { 'idempotency-key': 'k-quota-2' }, body: { text: 'hi', tools: [] }, pool: full, session: session(), ctx: {},
    }),
    (e) => e.httpStatus === 429 && e.code === 'rate_limited' && e.retryable === true,
    'continue 建 run 前撞并发上限',
  );
  // 上限之下照常起 run
  const ok = new FakeAgentPool({ activePortalRuns: limit - 1 });
  const out = await routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-quota-ok' },
    body: { text: 'hi', tools: [] }, pool: ok, session: session(), ctx: {},
  });
  assert.equal(out.status, 202);
  assert.equal(out.body.state, 'busy');
  // 空会话（不建 run）不受该上限影响
  const idleOut = await routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-quota-idle' },
    body: {}, pool: full, session: session(), ctx: {},
  });
  assert.equal(idleOut.status, 202);
  assert.equal(idleOut.body.state, 'idle');
});

// #5b 每 token 请求限流
test('每 token 请求限流：窗口内第 61 个请求 429 rate_limited(retryable)，别的 token 不受影响', async () => {
  const pool = new FakeAgentPool({ sessions: [agentSessionRow()] });
  __resetAgentRateLimitsForTests();
  const call = (token = TOKEN_ID) => routeAgentApi({
    method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}`, query: q(), headers: {}, body: null,
    pool, session: session(token), ctx: {},
  });
  for (let i = 0; i < __internals.AGENT_REQUEST_LIMIT; i += 1) await call();
  await assert.rejects(
    call,
    (e) => e.httpStatus === 429 && e.code === 'rate_limited' && e.retryable === true,
  );
  // 另一个 token 有独立窗口：它的请求能走到业务层（会话不属于它 ⇒ 404，而不是 429）。
  await assert.rejects(
    call(OTHER_TOKEN_ID),
    (e) => e.httpStatus === 404 && e.code === 'session_not_found',
    '跳 token 不受本 token 的窗口影响',
  );
  // 读端点同样计数：限流对该 token 的写端点同样生效
  await assert.rejects(
    () => routeAgentApi({
      method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-rl-write' },
      body: {}, pool, session: session(), ctx: {},
    }),
    (e) => e.httpStatus === 429 && e.code === 'rate_limited',
  );
  __resetAgentRateLimitsForTests();
});

// #6 三个写操作各留一条审计
test('审计：create / continue / cancel 各写一条 audit_log，actor=userId，details 不含正文', async () => {
  const pool = new FakeAgentPool({ sessions: [agentSessionRow()] });
  const created = await routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(), headers: { 'idempotency-key': 'k-audit-1' },
    body: { text: '正文不外泄', tools: [{ name: 'sql_query' }] }, pool, session: session(), ctx: {},
  });
  assert.equal(created.status, 202);
  const continued = await routeAgentApi({
    method: 'POST', pathname: `/api/agent/sessions/${SESSION_ID}/messages`, query: q(),
    headers: { 'idempotency-key': 'k-audit-2' }, body: { text: '正文不外泄2', tools: [] }, pool, session: session(), ctx: {},
  });
  assert.equal(continued.status, 202);
  // 取消：新建的会话带活跃 run，直接对既有会话取消
  const cancelled = await routeAgentApi({
    method: 'POST', pathname: `/api/agent/sessions/${SESSION_ID}/cancel`, query: q(), headers: {}, body: null,
    pool, session: session(), ctx: {},
  });
  assert.equal(cancelled.status, 202);

  const byAction = Object.fromEntries(pool.auditRows.map((r) => [r.action, r]));
  assert.deepEqual(
    pool.auditRows.map((r) => r.action).sort(),
    ['agent_api.message_posted', 'agent_api.run_cancelled', 'agent_api.session_created'],
  );
  for (const action of Object.keys(byAction)) {
    assert.equal(byAction[action].actor_id, USER_ID, `${action} actor_id=userId`);
    const details = JSON.parse(byAction[action].details);
    assert.ok(!JSON.stringify(details).includes('正文不外泄'), `${action} details 不含会话正文`);
    assert.ok(details.session_id, `${action} details 记 session_id`);
  }
  assert.equal(JSON.parse(byAction['agent_api.session_created'].details).tools_count, 1);
  assert.equal(byAction['agent_api.session_created'].target, created.body.session_id);
  assert.equal(byAction['agent_api.run_cancelled'].target, cancelled.body.run_id);
});

// ── #1359 切片 2：工具结果端点 POST /api/agent/sessions/:id/tool-calls/:call_id/result ──
const TOOL_CALL_PATH = `/api/agent/sessions/${SESSION_ID}/tool-calls/atc_0001/result`;
const toolCall = (o = {}) => ({
  id: 'atc_0001', call_id: 'atc_0001', session_id: SESSION_ID, run_id: RUN_ID, seq: 5,
  tool_name: 'grep', args: { p: 1 }, status: 'pending', result: null, error: null,
  created_at: at(1), completed_at: null, ...o,
});
// 属主会话（subject_id=TOKEN_ID）+ 一个 pending 工具调用。
const toolPool = (o = {}) => new FakeAgentPool({
  sessions: [agentSessionRow({ last_seq: o.lastSeq ?? 10 })],
  agentToolCalls: [o.toolCall ?? toolCall()],
});
const submit = (pool, body, path = TOOL_CALL_PATH, token = TOKEN_ID) => routeAgentApi({
  method: 'POST', pathname: path, query: q(), headers: {}, body, pool, session: session(token), ctx: {},
});

test('工具结果 pending→done：200 {call_id,status} + 同事务写 agent_tool_result 事件与审计', async () => {
  const pool = toolPool();
  const out = await submit(pool, { ok: true, content: 'file matched 3 lines' });
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { call_id: 'atc_0001', status: 'done' });
  const row = pool.agentToolCalls[0];
  assert.equal(row.status, 'done');
  assert.equal(row.result, 'file matched 3 lines');
  assert.equal(row.error, null);
  assert.ok(row.completed_at, 'completed_at 已写');
  // run_event agent_tool_result：run_id=行的、payload 带 call_id/status/ok、client_event_id 稳定。
  const ev = pool.runEvents.find((e) => e.type === 'agent_tool_result');
  assert.ok(ev, '写入了 agent_tool_result 事件');
  assert.equal(ev.run_id, RUN_ID);
  assert.equal(ev.client_event_id, 'atc_0001:result');
  assert.deepEqual(JSON.parse(ev.payload), { call_id: 'atc_0001', status: 'done', ok: true });
  // audit_log：action agent_api.tool_result，details 只放 id/status/ok（不放结果正文）。
  const au = pool.auditRows.find((a) => a.action === 'agent_api.tool_result');
  assert.ok(au, '写入了审计');
  const details = typeof au.details === 'string' ? JSON.parse(au.details) : au.details;
  assert.deepEqual(details, { session_id: SESSION_ID, run_id: RUN_ID, call_id: 'atc_0001', status: 'done', ok: true });
  assert.ok(!JSON.stringify(details).includes('file matched'), 'details 不含结果正文');
});

test('工具结果落库后推给在线 SSE 客户端（agent_tool_result），幂等重投不再推', async () => {
  const pool = toolPool();
  const res = {
    chunks: [], writableEnded: false, destroyed: false,
    write(c) { this.chunks.push(String(c)); return true; }, end() { this.writableEnded = true; },
  };
  const rec = internal.registerSessionClient(SESSION_ID, res);
  internal.sessionClientGoLive(SESSION_ID, rec, null);
  try {
    await submit(pool, { ok: true, content: 'pushed' });
    await submit(pool, { ok: true, content: 'pushed' }); // 幂等重投不推
  } finally {
    internal.unregisterSessionClient(SESSION_ID, rec);
  }
  const out = res.chunks.join('');
  assert.match(out, /event: agent_tool_result/, '在线客户端收到 agent_tool_result');
  assert.match(out, /"call_id":"atc_0001"/);
  assert.equal((out.match(/event: agent_tool_result/g) || []).length, 1, '只推一次');
});

test('工具结果 pending→error（ok:false）：200 status:error，error 入 error 列', async () => {
  const pool = toolPool();
  const out = await submit(pool, { ok: false, error: 'ENOENT: no such file' });
  assert.equal(out.status, 200);
  assert.equal(out.body.status, 'error');
  const row = pool.agentToolCalls[0];
  assert.equal(row.status, 'error');
  assert.equal(row.result, null);
  assert.equal(row.error, 'ENOENT: no such file');
  const ev = pool.runEvents.find((e) => e.type === 'agent_tool_result');
  assert.deepEqual(JSON.parse(ev.payload), { call_id: 'atc_0001', status: 'error', ok: false });
});

test('重复同结果 ⇒ 幂等 200（不新增事件/审计）；异结果 ⇒ 409 tool_call_already_resolved', async () => {
  const pool = toolPool();
  await submit(pool, { ok: true, content: 'same' });
  const evN = pool.runEvents.filter((e) => e.type === 'agent_tool_result').length;
  const auN = pool.auditRows.filter((a) => a.action === 'agent_api.tool_result').length;
  // 同结果重投 → CAS rowCount 0 → 重读 status=done 且 payload 一致 → 幂等 200。
  const dup = await submit(pool, { ok: true, content: 'same' });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.status, 'done');
  assert.equal(pool.runEvents.filter((e) => e.type === 'agent_tool_result').length, evN, '幂等不新增事件');
  assert.equal(pool.auditRows.filter((a) => a.action === 'agent_api.tool_result').length, auN, '幂等不新增审计');
  // 异结果 → 409。
  await assert.rejects(() => submit(pool, { ok: true, content: 'different' }),
    (e) => e.code === 'tool_call_already_resolved' && e.httpStatus === 409);
  // ok 翻转也算异结果。
  await assert.rejects(() => submit(pool, { ok: false, error: 'same' }),
    (e) => e.code === 'tool_call_already_resolved');
});

test('timeout / cancelled ⇒ 409 tool_call_expired（不改行、不写事件，但迟到结果必须审计）', async () => {
  for (const st of ['timeout', 'cancelled']) {
    const pool = toolPool({ toolCall: toolCall({ status: st }) });
    await assert.rejects(() => submit(pool, { ok: true, content: 'late' }),
      (e) => e.code === 'tool_call_expired' && e.httpStatus === 409, `${st} 应 409 expired`);
    assert.equal(pool.agentToolCalls[0].status, st, `${st} 不改行`);
    assert.equal(pool.runEvents.filter((e) => e.type === 'agent_tool_result').length, 0);
    const audits = pool.auditRows.filter((a) => a.action === 'agent_api.tool_result');
    assert.equal(audits.length, 1, `${st} 迟到结果写一条审计`);
    const details = typeof audits[0].details === 'string' ? JSON.parse(audits[0].details) : audits[0].details;
    assert.equal(details.status, st);
    assert.equal(details.ok, true);
    assert.ok(!JSON.stringify(details).includes('late'), '迟到结果审计不含结果正文');
  }
});

test('call_id 不属于该会话 ⇒ 404 tool_call_not_found；非法 call_id 形状 ⇒ 404', async () => {
  const pool = toolPool();
  // 同会话 id 但工具调用不存在（call_id 指向别的）。
  await assert.rejects(
    () => submit(pool, { ok: true, content: 'x' }, `/api/agent/sessions/${SESSION_ID}/tool-calls/atc_zzzz/result`),
    (e) => e.code === 'tool_call_not_found' && e.httpStatus === 404);
  // 非法形状（不是 atc_ 前缀）。
  await assert.rejects(
    () => submit(pool, { ok: true, content: 'x' }, `/api/agent/sessions/${SESSION_ID}/tool-calls/boom/result`),
    (e) => e.code === 'tool_call_not_found' && e.httpStatus === 404);
});

test('跨 token 的会话 ⇒ 404 session_not_found（assertAgentSession 先于工具调用查询）', async () => {
  // 会话归属 OTHER_TOKEN，用 TOKEN 去投结果 → assertAgentSession 失败。
  const pool = new FakeAgentPool({
    sessions: [agentSessionRow({ subject_id: OTHER_TOKEN_ID })],
    agentToolCalls: [toolCall()],
  });
  await assert.rejects(() => submit(pool, { ok: true, content: 'x' }),
    (e) => e.code === 'session_not_found' && e.httpStatus === 404);
});

test('结果正文 >20KiB ⇒ 入库前裁到 20KiB（头12+尾8，带省略标记）', async () => {
  const pool = toolPool();
  const big = 'H'.repeat(12288) + 'M'.repeat(20000) + 'T'.repeat(8192); // 40480 字节
  await submit(pool, { ok: true, content: big });
  const stored = pool.agentToolCalls[0].result;
  assert.ok(stored.includes('[truncated'), '含截断标记');
  assert.ok(Buffer.byteLength(stored.replace(/\n\n…\[truncated: \d+ bytes elided\]…\n\n/, ''), 'utf8') <= 20480, '保留内容 ≤ 20KiB');
  assert.ok(stored.startsWith('H'.repeat(100)), '保留头部');
  assert.ok(stored.endsWith('T'.repeat(100)), '保留尾部');
});

test('入参校验：ok 非布尔 400；ok:false 缺 error 400', async () => {
  await assert.rejects(() => submit(toolPool(), { content: 'x' }),
    (e) => e.code === 'validation_failed' && e.httpStatus === 400);
  await assert.rejects(() => submit(toolPool(), { ok: false }),
    (e) => e.code === 'validation_failed' && e.httpStatus === 400);
});

test('工具结果端点非 POST ⇒ 405 method_not_allowed', async () => {
  const pool = toolPool();
  await assert.rejects(() => routeAgentApi({
    method: 'GET', pathname: TOOL_CALL_PATH, query: q(), headers: {}, body: null, pool, session: session(), ctx: {},
  }), (e) => e.code === 'method_not_allowed' && e.httpStatus === 405);
});

// ── #1359 切片 2：SSE 端点路由/访问校验（routeAgentApi 侧；传输在 http.js streamSessionEvents）──
test('GET /api/agent/sessions/:id/events 在 routeAgentApi 侧只有非 GET → 405（GET 由 http.js 流式接管）', async () => {
  const pool = toolPool();
  const evPath = `/api/agent/sessions/${SESSION_ID}/events`;
  // POST /events 落到 routeAgentApi（http.js 只在 GET 时拦）→ 405。
  await assert.rejects(() => routeAgentApi({
    method: 'POST', pathname: evPath, query: q(), headers: {}, body: {}, pool, session: session(), ctx: {},
  }), (e) => e.code === 'method_not_allowed' && e.httpStatus === 405);
});

test('assertAgentSseAccess：跨 token 404、非法游标 400、越界 404、首连 null、合法游标回传', async () => {
  const { assertAgentSseAccess } = __internals;
  const mk = (pool, token, extra = {}) => assertAgentSseAccess({
    method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}/events`,
    query: q(extra.query || {}), headers: extra.headers || {}, pool, session: session(token),
  });
  // 跨 token 404。
  const cross = new FakeAgentPool({ sessions: [agentSessionRow({ subject_id: OTHER_TOKEN_ID, last_seq: 5 })] });
  await assert.rejects(() => mk(cross, TOKEN_ID), (e) => e.code === 'session_not_found' && e.httpStatus === 404);
  // 属主会话 last_seq=5。
  const ok = () => new FakeAgentPool({ sessions: [agentSessionRow({ last_seq: 5 })] });
  // 非法游标 400。
  await assert.rejects(() => mk(ok(), TOKEN_ID, { query: { last_event_id: 'x' } }),
    (e) => e.code === 'validation_failed' && e.httpStatus === 400);
  // 越界 404。
  await assert.rejects(() => mk(ok(), TOKEN_ID, { query: { last_event_id: '999' } }),
    (e) => e.code === 'not_found' && e.httpStatus === 404);
  // 首连无游标 → lastEventId null；成功连接写 agent_api.sse_connected 审计。
  const okPool = ok();
  assert.deepEqual(await mk(okPool, TOKEN_ID), { sessionId: SESSION_ID, lastEventId: null });
  const sseAudits = okPool.auditRows.filter((a) => a.action === 'agent_api.sse_connected');
  assert.equal(sseAudits.length, 1);
  assert.equal(sseAudits[0].target, SESSION_ID);
  assert.equal(sseAudits[0].actor_id, USER_ID);
  // header 游标合法。
  assert.deepEqual(await mk(ok(), TOKEN_ID, { headers: { 'last-event-id': '3' } }),
    { sessionId: SESSION_ID, lastEventId: 3 });
  // 非 events 路径 → null（回落分发）。
  assert.equal(await assertAgentSseAccess({
    method: 'GET', pathname: `/api/agent/sessions/${SESSION_ID}`, query: q(), headers: {}, pool: ok(), session: session(),
  }), null);
});

test('isAgentSsePath：命中回 sessionId、非法 id→null、非 events→null', () => {
  const { isAgentSsePath } = __internals;
  assert.equal(isAgentSsePath(`/api/agent/sessions/${SESSION_ID}/events`), SESSION_ID);
  assert.equal(isAgentSsePath('/api/agent/sessions/not-a-uuid/events'), null);
  assert.equal(isAgentSsePath(`/api/agent/sessions/${SESSION_ID}/messages`), null);
});

// ── 工单 270102-25：每令牌同时活跃 portal run 上限（管理台运行时配置，热读）───────────────────
// 与 owner 那道闸的分工：owner 上限是硬编码的 4（上面已钉），本闸门这一道**阈值住在管理台**
// （`agent_api.max_active_runs_per_token`，默认 4）。所以下面把上限调到 1，用来把它和 owner 那道
// 区分开：owner 只用了 1 个 run 也会被拦，且 details 带 `scope:'token'`。
const TOKEN_CAP_KEY = 'agent_api.max_active_runs_per_token';

test('每令牌活跃 run 上限（调到 1）：同令牌的 create 与 continue 都 429，details.scope=token', async () => {
  const pool = new FakeAgentPool({
    sessions: [agentSessionRow()],
    activeTokenRuns: { [TOKEN_ID]: 1 },
    runtimeSettingRows: [{ key: TOKEN_CAP_KEY, value: 1 }],
  });
  const calls = [
    ['create', () => routeAgentApi({
      method: 'POST', pathname: '/api/agent/sessions', query: q(),
      headers: { 'idempotency-key': 'k-tcap-1' }, body: { text: 'hi', tools: [] },
      pool, session: session(), ctx: {},
    })],
    ['continue', () => routeAgentApi({
      method: 'POST', pathname: `/api/agent/sessions/${SESSION_ID}/messages`, query: q(),
      headers: { 'idempotency-key': 'k-tcap-2' }, body: { text: 'hi', tools: [] },
      pool, session: session(), ctx: {},
    })],
  ];
  for (const [name, call] of calls) {
    await assert.rejects(call, (e) => {
      assert.equal(e.httpStatus, 429, `${name} 必须是 429`);
      assert.equal(e.code, 'rate_limited', `${name} 必须是 rate_limited`);
      assert.equal(e.retryable, true, `${name} 必须可重试`);
      assert.equal(e.details?.scope, 'token', `${name} 的 details 必须标出是令牌那道闸`);
      assert.equal(e.details?.limit, 1, `${name} 的 details.limit`);
      assert.equal(e.details?.active, 1, `${name} 的 details.active`);
      return true;
    }, `${name} 应被每令牌闸拦下`);
  }
  assert.equal(pool.runs.length, 0, '超限不建 run');
  // 计数口径钉住：按令牌归属 + 活跃三态（终态不计就是靠这个 status 集合）+ 只数 portal 执行器
  const tokenSql = pool.sqlLog.find((s) => s.sql.includes("s.subject_type = 'agent_api' AND s.subject_id = $1"));
  assert.ok(tokenSql, '必须发出按令牌的活跃 run 计数查询');
  assert.match(tokenSql.sql, /'queued', 'running', 'cancelling'/, '活跃集合必须与执行器共用同一份定义');
  assert.match(tokenSql.sql, /r\.executor = 'portal'/, '只数 portal 执行器的 run');
  // 不建 run 时也不该把上限读到事务里去（热读在 BEGIN 之前 ⇒ 事务内不再借第二条连接）
  const beginAt = pool.sqlLog.findIndex((s) => /^\s*BEGIN\b/i.test(s.sql));
  const readAt = pool.sqlLog.findIndex((s) => s.sql.includes('FROM runtime_settings'));
  assert.ok(beginAt === -1 || readAt < beginAt, '每令牌上限必须在开事务之前读');
});

test('每令牌上限不误伤：别的令牌照跑（owner 未满）；owner 那道闸仍按原 details 形状生效', async () => {
  // 上限 1，但活跃 run 都在**别的令牌**名下 ⇒ 本令牌照建（owner 只用了 0 个）
  const other = new FakeAgentPool({
    activeTokenRuns: { tok_other: 9 },
    runtimeSettingRows: [{ key: TOKEN_CAP_KEY, value: 1 }],
  });
  const out = await routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(),
    headers: { 'idempotency-key': 'k-tcap-other' }, body: { text: 'hi', tools: [] },
    pool: other, session: session(), ctx: {},
  });
  assert.equal(out.status, 202, '别的令牌的活跃 run 不占本令牌的额度');
  assert.equal(other.runs.length, 1);

  // owner 先到上限（owner 4、本令牌 0）⇒ 仍是 owner 那条闸报，details 形状保持不变（无 scope）
  const owner = new FakeAgentPool({
    activePortalRuns: __internals.AGENT_MAX_ACTIVE_RUNS_PER_OWNER,
    activeTokenRuns: { [TOKEN_ID]: 0 },
  });
  await assert.rejects(() => routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(),
    headers: { 'idempotency-key': 'k-tcap-owner' }, body: { text: 'hi', tools: [] },
    pool: owner, session: session(), ctx: {},
  }), (e) => {
    assert.equal(e.httpStatus, 429);
    assert.equal(e.code, 'rate_limited');
    assert.equal(e.details?.scope, undefined, 'owner 那条的 details 形状不许被改动');
    assert.equal(e.details?.limit, __internals.AGENT_MAX_ACTIVE_RUNS_PER_OWNER);
    assert.equal(e.details?.active, __internals.AGENT_MAX_ACTIVE_RUNS_PER_OWNER);
    return true;
  }, 'owner 上限仍生效（两个上限取更严者）');

  // 没有 `runtime_settings` 行（表空 / 读不到）⇒ 回落默认 4：3 个活跃放行、4 个活跃被拦
  const atDefault3 = new FakeAgentPool({ activeTokenRuns: { [TOKEN_ID]: 3 } });
  assert.equal((await routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(),
    headers: { 'idempotency-key': 'k-tcap-d3' }, body: { text: 'hi', tools: [] },
    pool: atDefault3, session: session(), ctx: {},
  })).status, 202, '默认上限 4 ⇒ 3 个活跃仍可建');
  const atDefault4 = new FakeAgentPool({ activeTokenRuns: { [TOKEN_ID]: 4 } });
  await assert.rejects(() => routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(),
    headers: { 'idempotency-key': 'k-tcap-d4' }, body: { text: 'hi', tools: [] },
    pool: atDefault4, session: session(), ctx: {},
  }), (e) => e.httpStatus === 429 && e.details?.scope === 'token' && e.details?.limit === 4,
    '读不到配置也要按默认 4 拦（不许把闸变成不设防）');
});

test('管理台改上限热生效：保存路径的失效钩子已登记，下一个建 run 就吃新值', async () => {
  const { HOT_READ_INVALIDATORS, invalidateAgentApiMaxActiveRunsPerTokenCache } =
    await import('../src/runtime-settings.js');
  assert.equal(HOT_READ_INVALIDATORS.get(TOKEN_CAP_KEY), invalidateAgentApiMaxActiveRunsPerTokenCache,
    'hot 旋钮必须登记失效钩子，否则「保存成功但下一个建 run 还吃旧值」');

  const pool = new FakeAgentPool({
    activeTokenRuns: { [TOKEN_ID]: 2 },
    runtimeSettingRows: [{ key: TOKEN_CAP_KEY, value: 2 }],
  });
  await assert.rejects(() => routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(),
    headers: { 'idempotency-key': 'k-tcap-hot1' }, body: { text: 'hi', tools: [] },
    pool, session: session(), ctx: {},
  }), (e) => e.httpStatus === 429 && e.details?.limit === 2, '改之前：上限 2 ⇒ 被拦');

  // 模拟管理台把上限改成 5 并保存（写侧会调用同一份失效钩子）
  pool.runtimeSettingRows = [{ key: TOKEN_CAP_KEY, value: 5 }];
  invalidateAgentApiMaxActiveRunsPerTokenCache();
  const out = await routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: q(),
    headers: { 'idempotency-key': 'k-tcap-hot2' }, body: { text: 'hi', tools: [] },
    pool, session: session(), ctx: {},
  });
  assert.equal(out.status, 202, '改完之后的下一个建 run 必须吃新上限');
});
