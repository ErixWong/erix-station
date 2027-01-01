// portal/test/agent-tools.test.js —— caller 工具中继的**编排/写账**单测（issue #1362 切片 3b）。
//
// 分工（docs/testing.md §2.1）：本文件用内存 fake pool 钉「写了什么账、等什么、怎么收敛」——
// 声明裁剪与 `inputSchema` 映射 / pending 行 + 同 seq 事件 + 审计同事务 / 等结果（唤醒与轮询两路）/
// 超时 CAS + 事件 + 审计 / 输给结果端点时不谎报超时 / 取消与 abort 收敛 / 审计不泄露 args 正文。
// 真库腿（SQL 真能跑、约束真在）在 `agent-tools-db.test.js`；端到端接线在 `agent-run.test.js`。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  sanitizeToolDeclarations, clipToolDescription, clipToolInputSchema,
  createToolRelay, notifyToolResultSettled, pendingResultSettlerKeys,
  TOOL_DECL_DESCRIPTION_MAX_CHARS, TOOL_DECL_SCHEMA_MAX_CHARS,
  DEFAULT_TOOL_TIMEOUT_MS,
} from '../src/agent-tools.js';

const NO_LOG = { warn() {}, info() {}, error() {} };

function uuid() { return crypto.randomUUID(); }

/** 迷你 fake pool：只服务中继真发出去的那几条语句，按语句意图记账。 */
function makeFakePool() {
  const state = {
    sessions: new Map(),      // sessionId → {id, last_seq}
    toolCalls: new Map(),     // call_id → row（含 status/result/error/seq/args）
    events: [],               // {run_id,session_id,seq,client_event_id,type,payload}
    auditRows: [],            // {actor_id, action, target, details}
    queries: [],
    runStatuses: new Map(),   // runId → 状态（缺省 'running'；显式 null ⇒ run 行不存在）
  };

  function rows(sql, params = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    state.queries.push(s);

    if (s.startsWith('BEGIN') || s.startsWith('COMMIT') || s.startsWith('ROLLBACK')) return [];

    // run 状态：beginCall 先锁 run 行（与终态化同锁序），不在 queued/running 就不插 pending
    if (s.includes('SELECT status FROM runs WHERE id = $1 FOR UPDATE')) {
      const st = state.runStatuses.get(params[0]);
      if (st === undefined) return [{ status: 'running' }];
      return st === null ? [] : [{ status: st }];
    }

    // allocSeq
    if (s.includes('SET last_seq = last_seq + 1')) {
      const sess = state.sessions.get(params[0]);
      if (!sess) throw new Error(`allocSeq: 会话不存在 ${params[0]}`);
      sess.last_seq += 1;
      return [{ last_seq: sess.last_seq }];
    }

    // pending 中继行（id 与 call_id 同值：VALUES ($1, $1, …)）
    if (s.includes('INSERT INTO agent_tool_calls')) {
      const [id, sessionId, runId, seq, toolName, argsJson] = params;
      state.toolCalls.set(id, {
        id, call_id: id, session_id: sessionId, run_id: runId, seq: Number(seq),
        tool_name: toolName, args: JSON.parse(argsJson ?? 'null'), status: 'pending',
        result: null, error: null,
      });
      return [];
    }

    // 读一行（等结果循环）
    if (s.includes('SELECT call_id, run_id, session_id, status, result, error FROM agent_tool_calls')) {
      const row = state.toolCalls.get(params[0]);
      return row ? [row] : [];
    }

    // 超时 CAS：pending → timeout（按 call_id）
    if (s.includes("SET status = 'timeout'")) {
      const row = state.toolCalls.get(params[0]);
      if (row && row.status === 'pending') {
        row.status = 'timeout'; row.error = JSON.parse(params[2]); row.completed_at = new Date();
        return [{ run_id: row.run_id }];
      }
      return [];
    }

    // 取消：按 run 全量（markPendingCallsCancelledTx）或按 call_id（abort）
    if (s.includes("SET status = 'cancelled'")) {
      if (s.includes('WHERE run_id = $1')) {
        const [runId, sessionId] = params;
        const out = [];
        for (const row of state.toolCalls.values()) {
          if (row.run_id === runId && row.session_id === sessionId && row.status === 'pending') {
            row.status = 'cancelled'; row.error = JSON.parse(params[2]); row.completed_at = new Date();
            out.push({ call_id: row.call_id, tool_name: row.tool_name });
          }
        }
        return out;
      }
      const row = state.toolCalls.get(params[0]);
      if (row && row.status === 'pending') {
        row.status = 'cancelled'; row.error = JSON.parse(params[2]); row.completed_at = new Date();
        return [{ run_id: row.run_id }];
      }
      return [];
    }

    // 事件行（agent_tool_call / agent_tool_result 两条都是 type 写在 SQL 字面量里、payload = $5）
    if (s.includes('INSERT INTO run_events')) {
      const type = s.includes("'agent_tool_call'") ? 'agent_tool_call' : 'agent_tool_result';
      const [run_id, session_id, seq, client_event_id, payloadJson] = params;
      if (!state.events.some((e) => e.run_id === run_id && e.client_event_id === client_event_id)) {
        state.events.push({ run_id, session_id, seq: Number(seq), client_event_id, type, payload: JSON.parse(payloadJson) });
        return [{ ts: new Date().toISOString() }];
      }
      return [];
    }

    // 审计（auth.audit 走 pool.query）
    if (s.includes('INSERT INTO audit_log')) {
      state.auditRows.push({ actor_id: params[0], action: params[1], target: params[2], details: JSON.parse(params[3]) });
      return [];
    }

    return [];
  }

  const client = { query: async (sql, params = []) => ({ rows: rows(sql, params), rowCount: 1 }), release() {} };
  return {
    state,
    pool: { query: async (sql, params = []) => ({ rows: rows(sql, params), rowCount: 1 }), connect: async () => client },
  };
}

function seedSession(fp, lastSeq = 7) {
  const sessionId = uuid();
  state(fp).sessions.set(sessionId, { id: sessionId, last_seq: lastSeq });
  return sessionId;
}
function state(fp) { return fp.state; }

function makeRelay(fp, opts = {}) {
  const pushed = [];
  const relay = createToolRelay({
    pool: fp.pool, log: NO_LOG,
    notify: (sessionId, events) => pushed.push({ sessionId, events }),
    pollMs: 5, ...opts,
  });
  return { relay, pushed };
}

// ── ① 声明裁剪与引擎形状映射（§6.1/§6.4）───────────────────────────────────────────
test('sanitizeToolDeclarations：空快照 ⇒ 空数组；非数组同样 ⇒ 空数组（不让脏快照弄死 run）', () => {
  assert.deepEqual(sanitizeToolDeclarations([]), []);
  assert.deepEqual(sanitizeToolDeclarations(null), []);
  assert.deepEqual(sanitizeToolDeclarations(undefined), []);
  assert.deepEqual(sanitizeToolDeclarations('nope'), []);
  assert.deepEqual(sanitizeToolDeclarations([null, 7, { name: '' }, { no: 'name' }]), [], '非法项跳过');
});

test('sanitizeToolDeclarations：input_schema → inputSchema；description 缺省不写键；replay 不透传', () => {
  const out = sanitizeToolDeclarations([
    { name: 'lookup', description: '查一下', input_schema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe' },
    { name: 'bare' },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(Object.keys(out[0]).sort(), ['description', 'inputSchema', 'name']);
  assert.equal(out[0].name, 'lookup');
  assert.deepEqual(out[0].inputSchema, { type: 'object', properties: { q: { type: 'string' } } });
  assert.equal(out[0].description, '查一下');
  assert.ok(!('replay' in out[0]), 'caller 提供的 replay 一律不透传（缺省即引擎 unsafe）');
  assert.ok(!('input_schema' in out[0]), '不保留 snake 键（引擎只认 inputSchema）');
  // 没声明 schema 的工具：给「任意对象」的中立 schema，而不是把 undefined 递给 provider
  assert.deepEqual(out[1], { name: 'bare', inputSchema: { type: 'object', additionalProperties: true } });
});

test('sanitizeToolDeclarations：description 截 300、schema 序列化后截 600（超长降级为合法 schema + 原文头部）', () => {
  const long = '啊'.repeat(TOOL_DECL_DESCRIPTION_MAX_CHARS + 50);
  assert.equal(clipToolDescription(long).length, TOOL_DECL_DESCRIPTION_MAX_CHARS);
  assert.equal(clipToolDescription('short'), 'short');
  assert.equal(clipToolDescription(42), null);

  const big = { type: 'object', properties: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`field_${i}`, { type: 'string', description: 'x'.repeat(20) }])) };
  assert.ok(JSON.stringify(big).length > TOOL_DECL_SCHEMA_MAX_CHARS, '夹具确实超限');
  const clipped = clipToolInputSchema(big);
  assert.equal(clipped.type, 'object');
  assert.ok(clipped.description.length <= TOOL_DECL_SCHEMA_MAX_CHARS);
  assert.ok(clipped.description.startsWith('{"type":"object"'), '保留原文头部给模型看形状');
  assert.ok(!('properties' in clipped), '半个 JSON 结构不再下发（provider 会 400）');
  assert.deepEqual(clipToolInputSchema([1, 2]), { type: 'object', additionalProperties: true }, '数组不是合法 schema');
  assert.deepEqual(clipToolInputSchema({ type: 'object' }), { type: 'object' }, '未超限原样保留结构');
});

test('sanitizeToolDeclarations：重名只留第一条', () => {
  const out = sanitizeToolDeclarations([{ name: 'a' }, { name: 'a', description: 'second' }, { name: ' b ' }]);
  assert.deepEqual(out.map((t) => t.name), ['a', 'b']);
});

// ── ② 落账：pending 行 + 同 seq 事件 + 审计（§6.6）─────────────────────────────────
test('beginCall：pending 行 + 同 seq 的 agent_tool_call 事件 + 审计，提交后才推 SSE', async () => {
  const fp = makeFakePool();
  const sessionId = seedSession(fp, 7);
  const runId = uuid();
  const userId = uuid();
  const { relay, pushed } = makeRelay(fp);

  const { callId, seq } = await relay.beginCall({
    sessionId, runId, toolName: 'lookup', args: { q: 'secret-query' }, actorId: userId,
  });

  assert.match(callId, /^atc_[2-9a-z]{16}$/, 'atc_ ordered ID');
  assert.equal(seq, 8, 'seq 由 last_seq 分配器发号');
  const row = fp.state.toolCalls.get(callId);
  assert.equal(row.status, 'pending');
  assert.equal(row.id, callId, 'id 与 call_id 同值');
  assert.equal(row.seq, seq, '行与事件共用同一个 seq（§6.6）');
  assert.deepEqual(row.args, { q: 'secret-query' });

  const ev = fp.state.events.find((e) => e.type === 'agent_tool_call');
  assert.equal(ev.seq, seq, '事件 seq == 行 seq（SSE 补发不重复的约定）');
  assert.equal(ev.client_event_id, `${callId}:call`, '稳定 client_event_id（重放幂等）');
  assert.deepEqual(ev.payload, { call_id: callId, tool: 'lookup', args: { q: 'secret-query' } });

  const au = fp.state.auditRows.find((a) => a.action === 'agent_api.tool_call');
  assert.equal(au.target, callId);
  assert.equal(au.actor_id, userId);
  assert.deepEqual(au.details, { session_id: sessionId, run_id: runId, call_id: callId, tool: 'lookup' });
  assert.ok(!JSON.stringify(au.details).includes('secret-query'), '§6.4：args 正文不进审计');

  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].sessionId, sessionId);
  assert.equal(pushed[0].events[0].type, 'agent_tool_call');
  assert.equal(pushed[0].events[0].seq, seq);
});

// ── ③ 等结果：唤醒 / 轮询 / 结果正文原样回带 ──────────────────────────────────────
test('waitForResult：结果端点写行 + notifyToolResultSettled ⇒ 回 ok 结果（20KiB 正文原样）', async () => {
  const fp = makeFakePool();
  const sessionId = seedSession(fp);
  const runId = uuid();
  const { relay } = makeRelay(fp);
  const { callId } = await relay.beginCall({ sessionId, runId, toolName: 'lookup', args: {} });

  const big = 'y'.repeat(20 * 1024); // 结果端点已裁到 20KiB，中继不再裁
  const waiting = relay.waitForResult({ sessionId, runId, callId });
  // 模拟 §2.18.7 的胜出写入：CAS pending → done
  const row = fp.state.toolCalls.get(callId);
  row.status = 'done'; row.result = big; row.completed_at = new Date();
  notifyToolResultSettled(callId);

  const out = await waiting;
  assert.equal(out.ok, true);
  assert.equal(out.status, 'done');
  assert.equal(out.content, big);
  assert.equal(pendingResultSettlerKeys().includes(callId), false, '等待者已注销（不泄漏登记表条目）');
});

test('waitForResult：没有唤醒也靠轮询兜住（丢唤醒不悬死）；error 行回结构化错误', async () => {
  const fp = makeFakePool();
  const sessionId = seedSession(fp);
  const runId = uuid();
  const { relay } = makeRelay(fp);
  const { callId } = await relay.beginCall({ sessionId, runId, toolName: 'boom', args: {} });
  const waiting = relay.waitForResult({ sessionId, runId, callId });
  // **不**调 notifyToolResultSettled：只靠 pollMs=5 的兜底轮询
  setTimeout(() => {
    const row = fp.state.toolCalls.get(callId);
    row.status = 'error'; row.error = { name: 'CallerError', message: '远端炸了', code: 'caller_error' };
  }, 20);
  const out = await waiting;
  assert.equal(out.ok, false);
  assert.equal(out.status, 'error');
  assert.equal(out.error.code, 'caller_error');
});

// ── ④ 超时（§6.3）──────────────────────────────────────────────────────────────────
test('超时：CAS pending→timeout + agent_tool_result 事件 + 审计，回 tool-error（run 不失败）', async () => {
  const fp = makeFakePool();
  const sessionId = seedSession(fp);
  const runId = uuid();
  const { relay, pushed } = makeRelay(fp, { toolTimeoutMs: 30 });
  const { callId } = await relay.beginCall({ sessionId, runId, toolName: 'slow', args: {} });

  const out = await relay.waitForResult({ sessionId, runId, callId });
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'tool_timeout');
  assert.equal(fp.state.toolCalls.get(callId).status, 'timeout');

  const ev = fp.state.events.find((e) => e.type === 'agent_tool_result');
  assert.deepEqual(ev.payload, { call_id: callId, status: 'timeout', ok: false });
  assert.equal(ev.client_event_id, `${callId}:result`, '与结果端点同尺的稳定键（一个 call 只有一个终态赢家）');
  assert.ok(ev.seq > callIdSeq(fp, callId), '超时事件另取一个号（晚于调用行）');

  const au = fp.state.auditRows.find((a) => a.action === 'agent_api.tool_result');
  assert.deepEqual(au.details, { session_id: sessionId, run_id: runId, call_id: callId, status: 'timeout', ok: false });
  assert.ok(pushed.some((p) => p.events[0].type === 'agent_tool_result'));
});

test('超时时 caller 抢先答完（CAS 输）⇒ 不谎报超时，用真结果', async () => {
  const fp = makeFakePool();
  const sessionId = seedSession(fp);
  const runId = uuid();
  const { relay } = makeRelay(fp, { toolTimeoutMs: 20 });
  const { callId } = await relay.beginCall({ sessionId, runId, toolName: 'slow', args: {} });
  // 在等待窗口里让结果端点赢（fake 行直接改状态，模拟 CAS 先赢）
  setTimeout(() => {
    const row = fp.state.toolCalls.get(callId);
    row.status = 'done'; row.result = 'answered just in time';
  }, 5);
  const out = await relay.waitForResult({ sessionId, runId, callId });
  assert.equal(out.ok, true);
  assert.equal(out.content, 'answered just in time');
  assert.equal(fp.state.toolCalls.get(callId).status, 'done', '行仍是 done');
  assert.equal(fp.state.auditRows.filter((a) => a.action === 'agent_api.tool_result').length, 0, '输了不补 portal 侧的终态账');
});

test('默认超时 60s（§6.3）：不注入时 relay.timeoutMs = 60000', () => {
  const fp = makeFakePool();
  const { relay } = makeRelay(fp, { pollMs: undefined });
  assert.equal(relay.timeoutMs, DEFAULT_TOOL_TIMEOUT_MS);
  void seedSession;
});

// ── ⑤ 取消 / abort（§6.3）──────────────────────────────────────────────────────────
test('cancelPending：该 run 的 pending 一律 cancelled + 事件 + 审计，等待者被叫醒拿 cancelled', async () => {
  const fp = makeFakePool();
  const sessionId = seedSession(fp);
  const runId = uuid();
  const otherRun = uuid();
  const { relay } = makeRelay(fp);
  const a = await relay.beginCall({ sessionId, runId, toolName: 'a', args: {} });
  const b = await relay.beginCall({ sessionId, runId, toolName: 'b', args: {} });
  const c = await relay.beginCall({ sessionId, runId: otherRun, toolName: 'c', args: {} });

  const wa = relay.waitForResult({ sessionId, runId, callId: a.callId });
  const wb = relay.waitForResult({ sessionId, runId, callId: b.callId });

  const n = await relay.cancelPending({ sessionId, runId });
  assert.equal(n, 2, '只收敛该 run 的两条');
  assert.equal(fp.state.toolCalls.get(a.callId).status, 'cancelled');
  assert.equal(fp.state.toolCalls.get(b.callId).status, 'cancelled');
  assert.equal(fp.state.toolCalls.get(c.callId).status, 'pending', '别的 run 不动');

  const oa = await wa;
  const ob = await wb;
  assert.equal(oa.ok, false);
  assert.equal(oa.error.code, 'tool_cancelled');
  assert.equal(ob.status, 'cancelled');

  const results = fp.state.events.filter((e) => e.type === 'agent_tool_result');
  assert.equal(results.length, 2);
  assert.deepEqual(new Set(results.map((e) => e.client_event_id)), new Set([`${a.callId}:result`, `${b.callId}:result`]));
  assert.equal(fp.state.auditRows.filter((a2) => a2.action === 'agent_api.tool_result' && a2.details.status === 'cancelled').length, 2);
});

test('abort signal：等待中 abort ⇒ 该 call 置 cancelled 并回 tool_cancelled（不悬挂）', async () => {
  const fp = makeFakePool();
  const sessionId = seedSession(fp);
  const runId = uuid();
  const { relay } = makeRelay(fp);
  const { callId } = await relay.beginCall({ sessionId, runId, toolName: 'slow', args: {} });
  const ac = new AbortController();
  const waiting = relay.waitForResult({ sessionId, runId, callId, signal: ac.signal });
  setTimeout(() => ac.abort(), 10);
  const out = await waiting;
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'tool_cancelled');
  assert.equal(fp.state.toolCalls.get(callId).status, 'cancelled');
  assert.equal(fp.state.events.filter((e) => e.type === 'agent_tool_result').length, 1);
});

test('已终态的行不再等待：done 行直接回结果（取消/超时后不会再挂一次）', async () => {
  const fp = makeFakePool();
  const sessionId = seedSession(fp);
  const runId = uuid();
  const { relay } = makeRelay(fp);
  const { callId } = await relay.beginCall({ sessionId, runId, toolName: 'x', args: {} });
  fp.state.toolCalls.get(callId).status = 'timeout';
  const out = await relay.waitForResult({ sessionId, runId, callId });
  assert.equal(out.error.code, 'tool_timeout');
});

function callIdSeq(fp, callId) { return fp.state.toolCalls.get(callId).seq; }

// ── ⑤ beginCall 与 run 终态化的串行（评审 cp-2701011809-6yze8f P1）───────────────────────
// 中继是 fire-and-forget，而终态化会「扫 pending」——两者必须二选一，否则在 run_end 之后提交的
// pending 行永远没人取消（SSE 每次重连补发死调用、迟到结果还能被接走）。手段：beginCall 在同一
// 事务里先 `SELECT status FROM runs … FOR UPDATE`（与 finalizeTerminal/terminateActiveRuns 同锁序）。
// 这里的 fake pool 不阻塞，钉的是「看见非活跃态就一律不写」；真锁的先后由 `agent-tools-db.test.js` 钉。

test('beginCall：run 已终态 ⇒ 一律不写（行/事件/审计都零），回 tool_run_finished', async () => {
  const fp = makeFakePool();
  const sessionId = seedSession(fp);
  const runId = uuid();
  fp.state.runStatuses.set(runId, 'finished');
  const { relay } = makeRelay(fp);

  const out = await relay.relayCall({ sessionId, runId, toolName: 'lookup', args: { q: 1 } });
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'tool_run_finished');
  assert.equal(out.status, 'error', '§5.7 词表：既不是超时也不是本次被取消 ⇒ error');
  assert.equal(fp.state.toolCalls.size, 0, '不插 pending 行');
  assert.equal(fp.state.events.length, 0, '不写 agent_tool_call 事件（也就没有 run_end 之后冒出来的事件）');
  assert.equal(fp.state.auditRows.length, 0, '不写审计');
  assert.deepEqual(fp.state.sessions.get(sessionId).last_seq, 7, '没发号（不占会话游标）');
});

test('beginCall：run 正在 cancelling ⇒ 拒收为 cancelled；run 行不存在同样拒（不插孤儿行）', async () => {
  const fp = makeFakePool();
  const sessionId = seedSession(fp);
  const { relay } = makeRelay(fp);
  fp.state.runStatuses.set('run_cancelling', 'cancelling');
  const a = await relay.relayCall({ sessionId, runId: 'run_cancelling', toolName: 't', args: {} });
  assert.equal(a.error.code, 'tool_cancelled');
  assert.equal(a.status, 'cancelled');

  fp.state.runStatuses.set('run_missing', null);
  const b = await relay.relayCall({ sessionId, runId: 'run_missing', toolName: 't', args: {} });
  assert.equal(b.error.code, 'tool_run_finished');
  assert.match(b.error.message, /not found/);
  assert.equal(fp.state.toolCalls.size, 0);

  fp.state.runStatuses.set('run_failed', 'failed');
  assert.equal((await relay.relayCall({ sessionId, runId: 'run_failed', toolName: 't', args: {} })).error.code, 'tool_run_finished');
  assert.equal(fp.state.toolCalls.size, 0);
});

test('beginCall：queued 也算活跃（拾取前的一瞬也要能落账），running 正常落账', async () => {
  const fp = makeFakePool();
  const sessionId = seedSession(fp);
  const { relay } = makeRelay(fp);
  fp.state.runStatuses.set('run_queued', 'queued');
  const r = await relay.beginCall({ sessionId, runId: 'run_queued', toolName: 't', args: {} });
  assert.ok(r.callId, 'queued 时照旧插 pending');
  assert.equal(r.outcome, null);
  assert.equal(fp.state.toolCalls.size, 1);
});

test('失败结果一律带 status：timeout / cancelled / error 三档（不留 undefined）', async () => {
  const fp = makeFakePool();
  const sessionId = seedSession(fp);
  const runId = uuid();
  const { relay } = makeRelay(fp, { toolTimeoutMs: 5 });
  const timed = await relay.relayCall({ sessionId, runId, toolName: 'slow', args: {} });
  assert.equal(timed.error.code, 'tool_timeout');
  assert.equal(timed.status, 'timeout');
  assert.equal(fp.state.toolCalls.get([...fp.state.toolCalls.keys()][0]).status, 'timeout');

  const fp2 = makeFakePool();
  const s2 = seedSession(fp2);
  const r2 = uuid();
  const { relay: relay2 } = makeRelay(fp2);
  const begun = await relay2.beginCall({ sessionId: s2, runId: r2, toolName: 'x', args: {} });
  const waiting = relay2.waitForResult({ sessionId: s2, runId: r2, callId: begun.callId });
  await relay2.cancelPending({ sessionId: s2, runId: r2 });
  const cancelled = await waiting;
  assert.equal(cancelled.error.code, 'tool_cancelled');
  assert.equal(cancelled.status, 'cancelled');

  const missing = await relay2.waitForResult({ sessionId: s2, runId: r2, callId: 'atc_nosuchcall' });
  assert.equal(missing.error.code, 'tool_call_not_found');
  assert.equal(missing.status, 'error', '行没了也算 error（既非超时也非本次取消）');
});
