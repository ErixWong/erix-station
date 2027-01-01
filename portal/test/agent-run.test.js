// portal/test/agent-run.test.js —— portal 执行器**核心编排**的单测（issue #1362 切片 3a）。
//
// 分工（docs/testing.md §2.1）：本文件用**内存 fake pool + fake spawnWorker**测「执行器怎么编排」——
// 拾取 / 并发上限 / 单会话不重复 / 取消 / 超时 / 崩溃 / 启动回收 / 关闭 drain / 事件 tier 分流。
// SQL 层的真执行与落库真相（usage_ledger/run_end/锚点）由真库腿 `agent-run-db.test.js` 覆盖。
//
// fake pool 是一个**按 SQL 关键字分派**的迷你 DB：只服务执行器实际发出的那几条语句（pickup / CAS /
// provider / backstop / cancel / finalize / converge 写 / allocSeq / run_events / usage_ledger / messages），
// 语义按语句意图记账，不追求通用 SQL。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { createPortalRunExecutor, recoverPortalRuns } from '../src/agent-run.js';
import { notifyToolResultSettled } from '../src/agent-tools.js'; // 3b：模拟结果端点提交后的同进程唤醒
import { partialOutputs } from '../src/run-partial-buffer.js';

function uuid() { return crypto.randomUUID(); }

/** 迷你 fake pool：按 SQL 关键字分派，记账到 state。 */
function makeFakePool(initial = {}) {
  const state = {
    runs: new Map(initial.runs ?? []),           // id → {id,session_id,user_id,status,executor,started_at,ended_at,termination,usage,rounds,error}
    sessions: new Map(initial.sessions ?? []),   // sessionId → {id,user_id,last_seq,project_id}
    events: [],                                   // {run_id,session_id,seq,client_event_id,type,payload}
    usage: [],                                    // {user_id,run_id,input_tokens,output_tokens}
    messages: [],                                 // {session_id,run_id,role,seq,content}
    toolCalls: new Map(),                         // call_id → 中继行（#1362 3b：agent_tool_calls）
    auditRows: [],                                // {actor_id, action, target, details}
    queries: [],
  };
  function rows(sql, params = []) {
    state.queries.push(sql.replace(/\s+/g, ' ').trim());
    const s = sql.replace(/\s+/g, ' ').trim();

    // ── provider：getFdeLlmConfig 的绑定读 ──
    if (s.includes('FROM fde_llm_bindings')) {
      const userId = params[0];
      const binding = initial.bindings?.get(userId);
      if (!binding) return [];
      return [{ provider_id: 'litellm-cred', api_key: binding.api_key, gateway: 'litellm', gateway_user_id: null, key_id: null, key_alias: 'a', state: 'active', main_model_id: binding.main_model_id, main_model_name: binding.main_model_name, embedding_model_id: null, embedding_model_name: null, vision_model_id: null, vision_model_name: null, budget_usd: null, budget_period: null }];
    }

    // ── pickup：queued 候选 ──
    if (s.includes("r.executor = 'portal' AND r.status = 'queued'")) {
      const out = [];
      // 评审 cp-2701020232-tmy58q：真 SQL 带 LEFT JOIN api_tokens 的「已吊销/失踪令牌不拾」谓词 ⇒
      // fake 同口径模拟（`fp.state.revokedTokens` / `fp.state.missingTokens`）。SQL 里没这个 JOIN
      // 时不过滤（旧形状），否则本文件其余用例全红。
      const excludesRevoked = s.includes('LEFT JOIN api_tokens t');
      const revoked = state.revokedTokens ?? new Set();
      const missing = state.missingTokens ?? new Set();
      for (const r of state.runs.values()) {
        if (r.executor === 'portal' && r.status === 'queued') {
          if (excludesRevoked) {
            const sess = state.sessions.get(r.session_id);
            if (sess?.subject_type === 'agent_api'
              && (revoked.has(sess.subject_id) || missing.has(sess.subject_id))) continue;
          }
          out.push({ id: r.id, session_id: r.session_id, user_id: r.user_id, tool_snapshot: r.tool_snapshot ?? null });
        }
      }
      return out;
    }

    // ── CAS：queued → running ──
    if (s.includes("SET status = 'running', started_at = now()")) {
      const r = state.runs.get(params[0]);
      if (r && r.executor === 'portal' && r.status === 'queued') {
        r.status = 'running'; r.started_at = new Date();
        return [{ id: r.id }];
      }
      return [];
    }

    // ── finalize：当前状态 FOR UPDATE ──
    if (s.includes('SELECT id, status FROM runs WHERE id = $1 FOR UPDATE')) {
      const r = state.runs.get(params[0]);
      return r ? [{ id: r.id, status: r.status }] : [];
    }
    if (s.includes('SELECT status FROM runs WHERE id = $1 FOR UPDATE')) {
      const r = state.runs.get(params[0]);
      return r ? [{ status: r.status }] : [];
    }

    // ── backstop：running/cancelling ──
    if (s.includes("r.executor = 'portal' AND r.status IN ('running', 'cancelling')")) {
      const out = [];
      for (const r of state.runs.values()) {
        if (r.executor === 'portal' && (r.status === 'running' || r.status === 'cancelling')) out.push({ id: r.id, session_id: r.session_id, user_id: r.user_id, status: r.status });
      }
      return out;
    }

    // ── status 轮询（tick 对 live run 查当前状态：终态⇒停 Worker、cancelling⇒abort）──
    if (s.includes("executor = 'portal' AND id = ANY($1::uuid[])")) {
      const ids = params[0] ?? [];
      const out = [];
      for (const id of ids) { const r = state.runs.get(id); if (r) out.push({ id: r.id, status: r.status }); }
      return out;
    }

    // ── 吊销兜底扫（#1362 3c-2 评审 cp-2701020150-hps6de #1）──
    // ⚠ 必须排在下面的 recover 分支**之前**：这条 SQL 里含 recover 的同一段状态列表子串，
    //   谁在前谁抢走（抢错了会把**全部**活跃 run 当被吊销的处理，整文件测试一起红）。
    //   「哪些令牌算已吊销」由用例给：`fp.state.revokedTokens = new Set([tokenId])`（没给 ⇒ 零行，
    //   其余用例不受这一扫影响）。
    if (s.includes('JOIN api_tokens t ON t.id::text = cs.subject_id') && !s.includes('LEFT JOIN api_tokens t')) {
      if (state.failSweep) throw new Error('sweep scan is down');   // 评审 #2：兜底扫整条挂掉时要验证拾取自己挡住
      const revoked = state.revokedTokens ?? new Set();
      const out = [];
      for (const r of state.runs.values()) {
        if (r.executor !== 'portal' || !['queued', 'running', 'cancelling'].includes(r.status)) continue;
        const sess = state.sessions.get(r.session_id);
        if (!sess || sess.subject_type !== 'agent_api' || !revoked.has(sess.subject_id)) continue;
        out.push({ id: r.id, session_id: r.session_id, user_id: r.user_id, token_id: sess.subject_id });
      }
      return out.slice(0, params[0] ?? 100);
    }

    // ── 取消事务两次都失败后的兜底：置 cancelling（评审 #1）──
    if (s.includes("SET status = 'cancelling', cancel_requested_at = COALESCE(cancel_requested_at, now())")) {
      const r = state.runs.get(params[0]);
      if (r && ['queued', 'running', 'cancelling'].includes(r.status)) {
        r.status = 'cancelling';
        r.cancel_requested_at = r.cancel_requested_at ?? new Date();
        return [{ rowCount: 1 }];
      }
      return [];
    }

    // ── recover：queued/running/cancelling 全扫 ──
    if (s.includes("r.executor = 'portal' AND r.status IN ('queued', 'running', 'cancelling')")) {
      const out = [];
      for (const r of state.runs.values()) {
        if (r.executor === 'portal' && ['queued', 'running', 'cancelling'].includes(r.status)) out.push({ id: r.id, session_id: r.session_id, user_id: r.user_id });
      }
      return out;
    }

    // ── converge：UPDATE runs 终态 ──
    if (s.includes('UPDATE runs SET status = $2, termination = $3')) {
      const [runId, stateVal, termJson, usageJson, rounds, errJson] = params;
      const r = state.runs.get(runId);
      if (r) {
        r.status = stateVal; r.termination = JSON.parse(termJson);
        r.usage = JSON.parse(usageJson); r.rounds = rounds;
        r.error = errJson ? JSON.parse(errJson) : null; r.ended_at = new Date();
      }
      return [];
    }

    // ── allocSeq ──
    if (s.includes('SET last_seq = last_seq + 1')) {
      const sess = state.sessions.get(params[0]);
      if (!sess) throw new Error(`allocSeq: 会话不存在 ${params[0]}`);
      sess.last_seq += 1;
      return [{ last_seq: sess.last_seq }];
    }

    // ── assistant 锚点 ──
    if (s.includes("INSERT INTO messages (session_id, run_id, seq, role, content, synthetic)")) {
      state.messages.push({ session_id: params[0], run_id: params[1], seq: params[2], role: 'assistant', content: params[3] });
      return [];
    }

    // ── usage_ledger ──
    if (s.includes('INSERT INTO usage_ledger')) {
      state.usage.push({ user_id: params[0], run_id: params[2], input_tokens: params[3], output_tokens: params[4] });
      return [];
    }

    // ── recordSubagentTerminalNotification：普通 run ⇒ 0 行 ──
    if (s.includes("trigger_kind = 'subagent'")) return [];

    // ── run_events / durable 事件 INSERT ──
    if (s.includes('INSERT INTO run_events')) {
      // converge 的 run_end / textualized：type 是 SQL 字面量、payload = $5（params[4]）；
      // durable 事件（handleEvent）：type = $5（params[4]）、payload = $6（params[5]）。两种形状分开解。
      let run_id, session_id, seq, client_event_id, type, payloadJson;
      if (s.includes("'run_end'")) {
        [run_id, session_id, seq, client_event_id, payloadJson] = params; type = 'run_end';
      } else if (s.includes("'textualized_tool_call'")) {
        [run_id, session_id, seq, client_event_id, payloadJson] = params; type = 'textualized_tool_call';
      } else if (s.includes("'agent_tool_call'")) {
        [run_id, session_id, seq, client_event_id, payloadJson] = params; type = 'agent_tool_call';
      } else if (s.includes("'agent_tool_result'")) {
        [run_id, session_id, seq, client_event_id, payloadJson] = params; type = 'agent_tool_result';
      } else {
        [run_id, session_id, seq, client_event_id, type, payloadJson] = params;
      }
      // ON CONFLICT (run_id, client_event_id) DO NOTHING；插入成功 ⇒ 回带一行（RETURNING id），
      // 与真库一致（durable 事件推送守卫 `ins.rows.length > 0` 靠它）。
      if (!state.events.some((e) => e.run_id === run_id && e.client_event_id === client_event_id)) {
        state.events.push({ run_id, session_id, seq, client_event_id, type, payload: JSON.parse(payloadJson) });
        return [{ id: state.events.length }];
      }
      return [];
    }

    // ── caller 工具中继（#1362 3b）：agent_tool_calls 行与它的 CAS ──
    if (s.includes('INSERT INTO agent_tool_calls')) {
      const [id, sessionId, runId, seq, toolName, argsJson] = params;
      state.toolCalls.set(id, {
        id, call_id: id, session_id: sessionId, run_id: runId, seq: Number(seq),
        tool_name: toolName, args: JSON.parse(argsJson ?? 'null'), status: 'pending', result: null, error: null,
      });
      return [];
    }
    if (s.includes('SELECT call_id, run_id, session_id, status, result, error FROM agent_tool_calls')) {
      const row = state.toolCalls.get(params[0]);
      return row ? [row] : [];
    }
    if (s.includes("SET status = 'timeout'")) {
      const row = state.toolCalls.get(params[0]);
      if (row && row.status === 'pending') {
        row.status = 'timeout'; row.error = JSON.parse(params[2]); row.completed_at = new Date();
        return [{ run_id: row.run_id }];
      }
      return [];
    }
    if (s.includes("SET status = 'cancelled'")) {
      if (s.includes('WHERE run_id = $1')) {
        const [runId, sessionId] = params;
        const out = [];
        for (const row of state.toolCalls.values()) {
          if (row.run_id === runId && row.session_id === sessionId && row.status === 'pending') {
            row.status = 'cancelled'; row.error = JSON.parse(params[2]);
            out.push({ call_id: row.call_id, tool_name: row.tool_name });
          }
        }
        return out;
      }
      const row = state.toolCalls.get(params[0]);
      if (row && row.status === 'pending') {
        row.status = 'cancelled'; row.error = JSON.parse(params[2]);
        return [{ run_id: row.run_id }];
      }
      return [];
    }
    if (s.includes('INSERT INTO audit_log')) {
      state.auditRows.push({ actor_id: params[0], action: params[1], target: params[2], details: JSON.parse(params[3]) });
      return [];
    }

    // ── 事务控制 / 其它 SELECT ──
    if (s.startsWith('BEGIN') || s.startsWith('COMMIT') || s.startsWith('ROLLBACK')) return [];

    return [];
  }

  const client = {
    query: async (sql, params = []) => ({ rows: rows(sql, params), rowCount: 0 }),
    release() {},
  };
  return {
    state,
    client,
    pool: {
      query: async (sql, params = []) => ({ rows: rows(sql, params), rowCount: 0 }),
      connect: async () => client,
    },
  };
}

/** fake spawnWorker：每个 run 一个可控 handle，测试手动驱动事件/终态/崩溃。 */
function makeFakeSpawn() {
  const registry = new Map();
  const spawnWorker = (init, { onMessage, onExit }) => {
    const posted = [];
    const handle = {
      init,
      posted,
      sentAbort: false,
      postMessage(m) {
        posted.push(m);
        if (m.type === 'abort' || m.type === 'shutdown') handle.sentAbort = true;
      },
      async terminate() { handle.terminated = true; },
      // 测试驱动：
      emit(event) { return onMessage({ type: 'event', runId: init.runId, event }); },
      emitTerminal(msg) { return onMessage({ type: 'terminal', runId: init.runId, ...msg }); },
      emitStore(method, args) { return onMessage({ type: 'store', requestId: 'r', method, args }); },
      emitToolCall(m) { return onMessage({ type: 'tool_call', runId: init.runId, ...m }); },
      crash(code = 1) { return onExit({ code }); },
    };
    registry.set(init.runId, handle);
    return handle;
  };
  return { spawnWorker, registry };
}

/** 建一个已 queued 的 portal run + 会话（fake state）。 */
function seedRun(fp, { status = 'queued', executor = 'portal', sessionId, userId, toolSnapshot = null } = {}) {
  const runId = uuid();
  sessionId = sessionId ?? uuid();
  userId = userId ?? uuid();
  fp.state.sessions.set(sessionId, { id: sessionId, user_id: userId, last_seq: 0, project_id: null });
  fp.state.runs.set(runId, { id: runId, session_id: sessionId, user_id: userId, status, executor, tool_snapshot: toolSnapshot, started_at: null, ended_at: null, termination: null, usage: null, rounds: 0, error: null });
  return { runId, sessionId, userId };
}

// 快测用真实全局定时器：默认 wall timeout 30min ⇒ 快测内 wall timer 不触发；
// 显式超时测另注入一个能捕获回调的 timers。interval 仅在 start() 才建（本文件直接调 tick()，不起 interval）。
function immediateTimers() {
  return {
    setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (id) => clearInterval(id),
    setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id),
  };
}

const NO_LOG = { warn() {}, info() {}, error() {} };

test('串行化：先 event 后 terminal ⇒ round_end 落库 seq < run_end seq（不乱序/不竞态）', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  const h = registry.get(runId);
  // 不 await 中间：连发两条 durable event + 一条 stream + 一条 terminal，全靠串行链定序。
  // 若各自 async 并发，terminal（run_end）可能抢到 event 前面落库。
  const p1 = h.emit({ type: 'round_start', payload: { round: 1 } });
  const p2 = h.emit({ type: 'round_end', payload: { final_text: 'r1' } });
  const p3 = h.emit({ type: 'assistant_delta', payload: { text: 'hi' } });
  const pt = h.emitTerminal({ status: 'terminal', termination: { reason: 'end_turn' }, usage: null, rounds: 1, finalText: 'x' });
  await Promise.all([p1, p2, p3, pt]);
  const evs = fp.state.events.filter((e) => e.run_id === runId);
  const types = evs.map((e) => e.type);
  assert.ok(types.includes('round_start'), 'durable round_start 落库');
  assert.ok(types.includes('round_end'), 'durable round_end 落库');
  assert.ok(!types.includes('assistant_delta'), 'stream 不落库');
  assert.ok(types.includes('run_end'), 'run_end 落库');
  // run_end 必须排最后（seq 最大）：证明终态没抢到前面事件。
  const bySeq = [...evs].sort((a, b) => a.seq - b.seq);
  assert.equal(bySeq[bySeq.length - 1].type, 'run_end', 'run_end seq 最大（事件全部先于它）');
  // 且两条 durable 事件 seq 递增且 < run_end.seq。
  const rs = evs.find((e) => e.type === 'round_start').seq;
  const re = evs.find((e) => e.type === 'round_end').seq;
  const end = evs.find((e) => e.type === 'run_end').seq;
  assert.ok(rs < re && re < end, 'seq 严格递增：round_start < round_end < run_end');
  assert.equal(fp.state.runs.get(runId).status, 'finished');
});

test('串行化：exit 排在 event/terminal 之后 ⇒ terminal 已处理时不误记 worker_crashed', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  const h = registry.get(runId);
  // terminal 与 exit 几乎同时到（都入队）：terminal 先到→finished；随后 exit 看到已 finalize ⇒ 不崩溃。
  const pt = h.emitTerminal({ status: 'terminal', termination: { reason: 'end_turn' }, usage: null, rounds: 1, finalText: 'ok' });
  const pe = h.crash(1);
  await Promise.all([pt, pe]);
  const r = fp.state.runs.get(runId);
  assert.equal(r.status, 'finished', '终态以 terminal 为准，不被 exit 误判崩溃');
  assert.equal(r.termination.reason, 'end_turn');
  assert.equal(fp.state.events.filter((e) => e.type === 'run_end' && e.run_id === runId).length, 1, 'run_end 恰一条');
});

test('无绑定：provider 解析失败时标 failed（不启 Worker）', async () => {
  const fp = makeFakePool({ bindings: new Map() }); // 无任何绑定
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });

  const { runId } = seedRun(fp, { userId: uuid() });
  await ex.tick();
  assert.equal(fp.state.runs.get(runId).status, 'failed');
  assert.equal(fp.state.runs.get(runId).error.code, 'llm_not_configured');
  assert.equal(ex.activeCount(), 0, '无绑定不占 live');
  void registry;
});

test('有绑定：拾取→running→Worker 报终态→finished + usage_ledger + run_end + 锚点', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'sk-secret', main_model_id: 'm1', main_model_name: 'gpt-main' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });

  const { runId, sessionId } = seedRun(fp, { userId });
  await ex.tick();
  assert.equal(fp.state.runs.get(runId).status, 'running', '拾取后应标 running');
  assert.equal(ex.activeCount(), 1);
  const handle = registry.get(runId);
  assert.equal(handle.init.provider.baseUrl, 'http://gw');
  assert.equal(handle.init.provider.model, 'gpt-main');
  assert.equal(handle.init.provider.apiKey, 'sk-secret');

  await handle.emitTerminal({ status: 'terminal', termination: { reason: 'end_turn' }, usage: { input_tokens: 3, output_tokens: 7 }, rounds: 2, finalText: 'hello world' });
  const r = fp.state.runs.get(runId);
  assert.equal(r.status, 'finished');
  assert.deepEqual(r.termination, { reason: 'end_turn' });
  assert.deepEqual(r.usage, { input_tokens: 3, output_tokens: 7 });
  assert.equal(r.rounds, 2);
  assert.equal(ex.activeCount(), 0, '终态后从 live 移除');
  // usage_ledger 一条
  assert.equal(fp.state.usage.length, 1);
  assert.deepEqual({ i: fp.state.usage[0].input_tokens, o: fp.state.usage[0].output_tokens }, { i: 3, o: 7 });
  // assistant 锚点一条（finalText 非空）
  assert.equal(fp.state.messages.length, 1);
  assert.equal(fp.state.messages[0].role, 'assistant');
  // run_end 恰好一条
  const runEnds = fp.state.events.filter((e) => e.type === 'run_end');
  assert.equal(runEnds.length, 1);
  assert.equal(runEnds[0].client_event_id, `${runId}:final:run_end`);
  void sessionId;
});

test('取消：Worker 报 aborted 终态 ⇒ finished + termination.reason=aborted', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  // 模拟取消端点：DB 置 cancelling（fake：直接改 state），下一拍下发 abort。
  fp.state.runs.get(runId).status = 'cancelling';
  await ex.tick();
  assert.equal(registry.get(runId).sentAbort, true, 'cancel 应下发 abort');
  // Worker 走 aborted 终态
  await registry.get(runId).emitTerminal({ status: 'terminal', termination: { reason: 'aborted' }, usage: { input_tokens: 1, output_tokens: 1 }, rounds: 1, finalText: '' });
  const r = fp.state.runs.get(runId);
  assert.equal(r.status, 'finished');
  assert.equal(r.termination.reason, 'aborted');
});

test('requestCancel 直连：不等轮询即发 abort', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  ex.requestCancel(runId);
  assert.equal(registry.get(runId).sentAbort, true);
});

test('超时：wallTimeout 触发 ⇒ failed + timeout error + abort 下发', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  let wallCb = null;
  const timers = {
    setInterval: () => ({}), clearInterval: () => {},
    setTimeout: (fn) => { wallCb = fn; return { unref() {} }; }, clearTimeout: () => {},
  };
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers, wallTimeoutMs: 1000, log: NO_LOG });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  assert.ok(wallCb, '应挂了 wall timer');
  await wallCb();
  const r = fp.state.runs.get(runId);
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'timeout');
  assert.equal(r.termination.reason, 'timeout');
  assert.equal(registry.get(runId).sentAbort, true);
  assert.ok(registry.get(runId).terminated, '超时后应 terminate worker');
});

test('崩溃：Worker exit 非 0 且未收到 terminal ⇒ failed + worker_crashed', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  await registry.get(runId).crash(1);
  const r = fp.state.runs.get(runId);
  assert.equal(r.status, 'failed');
  assert.equal(r.termination.reason, 'worker_crashed');
  assert.equal(ex.activeCount(), 0);
});

test('启动孤儿回收：queued/running/cancelling 遗留全标 failed(portal_restarted) + run_end', async () => {
  const fp = makeFakePool({ bindings: new Map() });
  const a = seedRun(fp, { status: 'queued' });
  const b = seedRun(fp, { status: 'running' });
  const c = seedRun(fp, { status: 'cancelling' });
  const n = await recoverPortalRuns(fp.pool, { log: NO_LOG });
  assert.equal(n, 3);
  for (const { runId } of [a, b, c]) {
    const r = fp.state.runs.get(runId);
    assert.equal(r.status, 'failed');
    assert.equal(r.termination.reason, 'portal_restarted');
    assert.equal(fp.state.events.filter((e) => e.type === 'run_end' && e.run_id === runId).length, 1);
  }
});

test('backstop：running 但不在 live（进程重启后遗留）⇒ failed(portal_restarted)', async () => {
  const fp = makeFakePool({ bindings: new Map() });
  const orphan = seedRun(fp, { status: 'running' }); // 不在 live map
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker: makeFakeSpawn().spawnWorker, timers: immediateTimers(), log: NO_LOG });
  await ex.tick();
  assert.equal(fp.state.runs.get(orphan.runId).status, 'failed');
  assert.equal(fp.state.runs.get(orphan.runId).termination.reason, 'portal_restarted');
});

test('关闭 drain：stop() abort 在途 run，宽限期内收敛 + done resolve', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG, shutdownGraceMs: 120 });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  const stopP = ex.stop();
  // Worker 收到 shutdown/abort 后自行报 aborted（模拟 drain 内收敛）
  await new Promise((r) => setImmediate(r));
  await registry.get(runId).emitTerminal({ status: 'terminal', termination: { reason: 'aborted' }, usage: null, rounds: 0, finalText: '' });
  await stopP;
  const r = fp.state.runs.get(runId);
  assert.ok(r.status === 'finished' || r.status === 'failed');
  assert.equal(ex.activeCount(), 0);
});

test('关闭 drain 到点强收敛：Worker 不回终态 ⇒ stop 兜底 failed(portal_restarted)', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG, shutdownGraceMs: 60 });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  await ex.stop(); // worker 不回终态 ⇒ 到点兜底
  const r = fp.state.runs.get(runId);
  assert.equal(r.status, 'failed');
  assert.equal(r.termination.reason, 'portal_restarted');
  assert.ok(registry.get(runId).terminated);
});

test('并发上限：超限不拾取，终态后补位', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG, concurrency: 2 });
  const runs = [seedRun(fp, { userId }), seedRun(fp, { userId }), seedRun(fp, { userId }), seedRun(fp, { userId }), seedRun(fp, { userId })];
  await ex.tick();
  assert.equal(ex.activeCount(), 2, '并发上限 2');
  // 释放一个
  await registry.get(runs[0].runId).emitTerminal({ status: 'terminal', termination: { reason: 'end_turn' }, usage: null, rounds: 0, finalText: 'x' });
  await ex.tick();
  assert.equal(ex.activeCount(), 2, '补位后仍 2（第 3 个被拾起）');
  assert.equal(fp.state.runs.get(runs[0].runId).status, 'finished');
});

test('单会话不重复：同会话两个 queued 只拾一个', async () => {
  const userId = uuid();
  const sessionId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG, concurrency: 4 });
  const r1 = seedRun(fp, { userId, sessionId });
  const r2 = seedRun(fp, { userId, sessionId });
  await ex.tick();
  assert.equal(ex.activeCount(), 1, '同会话只起一个');
  assert.equal(fp.state.runs.get(r1.runId).status, 'running');
  assert.equal(fp.state.runs.get(r2.runId).status, 'queued', '第二个不动');
});

test('事件 tier 分流：assistant_delta 不落库（stream），round_end 落 run_events（durable）', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const pushed = [];
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG, notify: (sid, evs) => pushed.push(...evs) });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  const h = registry.get(runId);
  await h.emit({ type: 'assistant_delta', payload: { text: 'hi' } });
  await h.emit({ type: 'round_end', payload: { final_text: 'r1' } });
  // stream：不落 run_events，但推了 SSE 帧（seq=null）
  assert.ok(!fp.state.events.some((e) => e.type === 'assistant_delta'), 'assistant_delta 不落库');
  assert.ok(pushed.some((e) => e.type === 'assistant_delta' && e.seq === null));
  // durable：落 run_events，带真实 seq
  assert.ok(fp.state.events.some((e) => e.type === 'round_end' && e.run_id === runId), 'round_end 落库');
  const durablePushed = pushed.find((e) => e.type === 'round_end');
  assert.ok(durablePushed.seq > 0, 'durable 帧带真实 seq');
});

test('无绑定：provider 解析失败 ⇒ failed(llm_not_configured)，仍写 run_end', async () => {
  const fp = makeFakePool({ bindings: new Map() }); // 无任何 binding
  const { spawnWorker } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
  const { runId } = seedRun(fp, { userId: uuid() });
  await ex.tick();
  const r = fp.state.runs.get(runId);
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'llm_not_configured');
  assert.equal(fp.state.events.filter((e) => e.type === 'run_end').length, 1);
});

// ── 评审返修新测（#2/#3/#5/#4）─────────────────────────────────────────────────
test('缺口#2：DB 被外部标 finished 后，下一拍停掉 live Worker（abort+terminate，不双写 run_end）', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG, shutdownGraceMs: 0 });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  const h = registry.get(runId);
  assert.ok(h, 'worker 已起');
  // 模拟 provisioner/offboard：直接把 DB 置 finished + 写了 run_end。
  const run = fp.state.runs.get(runId);
  run.status = 'finished'; run.termination = { reason: 'aborted' };
  fp.state.events.push({ run_id: runId, session_id: run.session_id, seq: 99, client_event_id: 'prov:run_end', type: 'run_end', payload: {} });
  await ex.tick();
  assert.equal(h.terminated, true, '下一拍 terminate Worker');
  assert.equal(h.sentAbort, true, '发了 abort');
  assert.equal(ex.activeCount(), 0, 'live 已清');
  assert.equal(fp.state.events.filter((e) => e.type === 'run_end' && e.run_id === runId).length, 1, 'run_end 恰一条（stopLiveRun 不 finalize）');
  assert.equal(fp.state.runs.get(runId).status, 'finished');
});

test('缺口#3：provider resolve 挂起时占位计入 live（重叠 tick 不误标 portal_restarted）；shutdown 能收敛 starting 占位', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  let release;
  const providerGate = new Promise((r) => { release = r; });
  const resolveProvider = async () => { await providerGate; return { baseUrl: 'http://gw', apiKey: 'k', model: 'gpt' }; };
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG, resolveProvider, shutdownGraceMs: 0 });
  const { runId } = seedRun(fp, { userId });
  const t1 = ex.tick(); // 不 await：拾取后卡在 provider resolve（starting 占位已 live.set）
  await new Promise((r) => setImmediate(r)); // 让 t1 跑到 await resolveProvider
  assert.equal(ex.activeCount(), 1, 'provider 挂起期间占位计入 live（计并发）');
  assert.ok(ex.__live.get(runId)?.starting === true, '处于 starting 占位');
  // 重叠 tick：backstop 不能把这条无 handle 的 starting run 误标 portal_restarted。
  await ex.tick();
  assert.equal(fp.state.runs.get(runId).status, 'running', '重叠 tick 未误标');
  // shutdown 要能收敛 starting 占位（grace=0 立即）：标 portal_restarted 并清 live。
  await ex.stop();
  assert.equal(fp.state.runs.get(runId).status, 'failed', 'starting 占位被 stop 收敛');
  assert.equal(fp.state.runs.get(runId).error.code, 'portal_restarted');
  assert.equal(ex.activeCount(), 0);
  assert.ok(!registry.get(runId), '从未 spawn 过 Worker（resolve 未释放）');
  release(); await t1; // 收尾挂起的 t1
});

test('缺口#5：provider 查询抛异常 ⇒ failed(llm_binding_lookup_failed, 可重试)，不伪装 llm_not_configured', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker } = makeFakeSpawn();
  const resolveProvider = async () => { throw new Error('connection reset'); };
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG, resolveProvider });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  const r = fp.state.runs.get(runId);
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'llm_binding_lookup_failed');
  assert.equal(r.error.retryable, true, 'DB 查询异常可重试');
  assert.equal(fp.state.events.filter((e) => e.type === 'run_end').length, 1);
});

test('缺口#5：provider 解析为 null ⇒ 仍 llm_not_configured（与查询异常区分）', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map() });
  const { spawnWorker } = makeFakeSpawn();
  const resolveProvider = async () => null;
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG, resolveProvider });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  assert.equal(fp.state.runs.get(runId).error.code, 'llm_not_configured');
});

test('缺口#4：stream 碎片后取消 ⇒ run_end 含 partial_text；round_end 后不再重复写 partial_text', async () => {
  partialOutputs.clear();
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  const h = registry.get(runId);
  await h.emit({ type: 'round_start', payload: { round: 1 } });
  await h.emit({ type: 'assistant_delta', payload: { text: '半截正文' } });
  // round_end 前取消 ⇒ run_end 从缓冲拿 partial_text。
  await h.emitTerminal({ status: 'terminal', termination: { reason: 'aborted' }, usage: null, rounds: 1, finalText: '' });
  const runEnd = fp.state.events.find((e) => e.type === 'run_end' && e.run_id === runId).payload;
  assert.equal(runEnd.partial_text, '半截正文', '取消在 round_end 前 ⇒ run_end 带已流出的半截正文');
  assert.equal(ex.activeCount(), 0, 'settleRun 已 drop 缓冲');
  assert.equal(partialOutputs.snapshot(runId), null, '缓冲已回收');

  // 第二轮：round_end 后缓冲正文已 closeRound 清 ⇒ run_end 不再重复写 partial_text。
  partialOutputs.clear();
  const { runId: runId2 } = seedRun(fp, { userId });
  await ex.tick();
  const h2 = registry.get(runId2);
  await h2.emit({ type: 'round_start', payload: { round: 1 } });
  await h2.emit({ type: 'assistant_delta', payload: { text: '已完成一轮' } });
  await h2.emit({ type: 'round_end', payload: { final_text: '已完成一轮' } }); // durable closeRound 清正文槽
  await h2.emitTerminal({ status: 'terminal', termination: { reason: 'aborted' }, usage: null, rounds: 1, finalText: '' });
  const runEnd2 = fp.state.events.find((e) => e.type === 'run_end' && e.run_id === runId2).payload;
  assert.ok(runEnd2.partial_text === undefined, 'round_end 后不再重复写 partial_text');
});

test('缺口(P1)：resolve 挂起期间取消 ⇒ resolve 后新 Worker 立刻收到 abort（取消不丢、不跑到底）', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  let release;
  const gate = new Promise((r) => { release = r; });
  const resolveProvider = async () => { await gate; return { baseUrl: 'http://gw', apiKey: 'k', model: 'gpt' }; };
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG, resolveProvider });
  const { runId } = seedRun(fp, { userId });
  const t1 = ex.tick(); // 拾取→占位→卡在 resolve
  await new Promise((r) => setImmediate(r));
  assert.ok(ex.__live.get(runId)?.starting === true, '处于 starting 占位');
  // 用户在 resolve 期间取消：DB 置 cancelling，下一拍 tick → requestCancel（handle 仍 null，只能标记）。
  fp.state.runs.get(runId).status = 'cancelling';
  await ex.tick();
  assert.ok(ex.__live.get(runId)?.abortSent === true, '占位阶段已记 abortSent');
  assert.ok(!registry.get(runId), 'resolve 未释放前 Worker 未起');
  release(); await t1; // resolve 完成 → 起 Worker → 立刻补发 abort
  const h = registry.get(runId);
  assert.ok(h, 'Worker 起了');
  assert.equal(h.sentAbort, true, 'resolve 后立刻补发了 abort（取消没丢）');
  // 按 abort 终态收敛（finished + aborted）。
  await h.emitTerminal({ status: 'terminal', termination: { reason: 'aborted' }, usage: null, rounds: 1, finalText: '' });
  assert.equal(fp.state.runs.get(runId).status, 'finished');
  assert.equal(fp.state.runs.get(runId).termination.reason, 'aborted');
});

test('缺口(P2)：spawnWorker 同步抛 ⇒ run failed(worker_spawn_failed)，live 归零、后续可拾取', async () => {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const spawnThrow = () => { throw new Error('spawn boom'); };
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker: spawnThrow, timers: immediateTimers(), log: NO_LOG });
  const { runId } = seedRun(fp, { userId });
  await ex.tick();
  const r = fp.state.runs.get(runId);
  assert.equal(r.status, 'failed', '起 Worker 抛 ⇒ 终态 failed，不留永久 running');
  assert.equal(r.error.code, 'worker_spawn_failed');
  assert.equal(ex.activeCount(), 0, '占位已清，释放并发');
  assert.equal(fp.state.events.filter((e) => e.type === 'run_end' && e.run_id === runId).length, 1);
  // 并发未被永久占用：再种一条 queued，用正常 spawn 的新执行器能拾起。
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex2 = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
  const { runId: runId2 } = seedRun(fp, { userId });
  await ex2.tick();
  assert.ok(registry.get(runId2), '后续 queued 能被拾取（并发没被永久占）');
});

// ── 3b：caller 工具中继接线（issue #1362 切片 3b，§6.1–§6.4/§6.6）───────────────────────
// 中继本体（写账/等待/超时/取消的语义）由 `agent-tools.test.js` 钉；这里只钉**执行器怎么用它**：
// 快照→工具面、tool_call→落账→回带、并行配对、不顶住 store 通道、终态收敛 pending、中继炸了不弄死 run。

async function waitFor(cond, what = '条件', timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    if (cond()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** 带工具面的执行器夹具（provider 直接给，不起真 Worker）。 */
function toolFixture({ toolSnapshot = null, toolTimeoutMs, extraOpts = {} } = {}) {
  const userId = uuid();
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({
    pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG,
    toolPollMs: 5, toolTimeoutMs, ...extraOpts,
  });
  const seeded = seedRun(fp, { userId, toolSnapshot });
  return { fp, ex, registry, ...seeded };
}

/** 模拟 §2.18.7 结果端点的胜出写入（CAS 已由端点做，这里只落终态 + 唤醒同进程等待者）。 */
function resolveToolCall(fp, callId, { ok = true, value = 'answer' } = {}) {
  const row = fp.state.toolCalls.get(callId);
  row.status = ok ? 'done' : 'error';
  if (ok) row.result = value; else row.error = value;
  notifyToolResultSettled(callId);
  return row;
}

test('3b：tool_snapshot 裁剪后进 init.toolDeclarations（引擎形状 + 工具超时随 init 下发）', async () => {
  const snapshot = [
    { name: 'lookup', description: '查一下', input_schema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe' },
    { name: 'bare' },
  ];
  const t = toolFixture({ toolSnapshot: snapshot });
  await t.ex.tick();
  const init = t.registry.get(t.runId).init;
  assert.deepEqual(init.toolDeclarations.map((d) => d.name), ['lookup', 'bare']);
  assert.deepEqual(init.toolDeclarations[0].inputSchema, { type: 'object', properties: { q: { type: 'string' } } }, '键名是引擎的 inputSchema');
  assert.ok(!('replay' in init.toolDeclarations[0]), 'caller 的 replay 不下发（宿主事实）');
  assert.equal(init.toolTimeoutMs, 60000, 'Worker 的回包兜底知道 portal 的超时');

  const empty = toolFixture(); // 无快照
  await empty.ex.tick();
  assert.deepEqual(empty.registry.get(empty.runId).init.toolDeclarations, [], '空快照 ⇒ 空工具面');
});

test('3b：tool_call → pending 账（行+同 seq 事件+审计）→ 结果端点写入 → tool_result 回 Worker → run 正常完成', async () => {
  const t = toolFixture();
  await t.ex.tick();
  const h = t.registry.get(t.runId);
  h.emitToolCall({ callId: 'tu_1', name: 'lookup', args: { q: 'hello-caller' } });
  await waitFor(() => t.fp.state.toolCalls.size === 1, 'pending 行落库');

  const [callId, row] = [...t.fp.state.toolCalls.entries()][0];
  assert.equal(row.status, 'pending');
  assert.equal(row.tool_name, 'lookup');
  assert.deepEqual(row.args, { q: 'hello-caller' });
  assert.equal(row.run_id, t.runId);
  assert.equal(row.session_id, t.sessionId);

  const call = t.fp.state.events.find((e) => e.type === 'agent_tool_call');
  assert.equal(call.seq, row.seq, '事件与行共用同一个 seq（§6.6）');
  assert.equal(call.client_event_id, `${callId}:call`);
  assert.deepEqual(call.payload, { call_id: callId, tool: 'lookup', args: { q: 'hello-caller' } });

  const au = t.fp.state.auditRows.find((a) => a.action === 'agent_api.tool_call');
  assert.equal(au.target, callId);
  assert.equal(au.details.tool, 'lookup');
  assert.ok(!JSON.stringify(au.details).includes('hello-caller'), 'args 正文不进审计（§6.4）');

  // caller 回带结果 ⇒ 回包给 Worker（引擎 id 配对，不是 atc id）
  resolveToolCall(t.fp, callId, { value: 'the answer' });
  await waitFor(() => h.posted.some((m) => m.type === 'tool_result'), 'tool_result 回带');
  const tr = h.posted.find((m) => m.type === 'tool_result');
  assert.equal(tr.callId, 'tu_1', '按 Worker 发来的 callId 配对');
  assert.equal(tr.ok, true);
  assert.equal(tr.content, 'the answer');

  await h.emitTerminal({ status: 'terminal', termination: { reason: 'end_turn' }, usage: null, rounds: 2, finalText: 'done' });
  assert.equal(t.fp.state.runs.get(t.runId).status, 'finished', '工具调用不影响 run 终态');
});

test('3b：并行两次 tool_call 按 callId 配对（先答的后答也不串台）', async () => {
  const t = toolFixture();
  await t.ex.tick();
  const h = t.registry.get(t.runId);
  h.emitToolCall({ callId: 'tu_a', name: 'a', args: { n: 1 } });
  h.emitToolCall({ callId: 'tu_b', name: 'b', args: { n: 2 } });
  await waitFor(() => t.fp.state.toolCalls.size === 2, '两条 pending 落库');

  const rows = [...t.fp.state.toolCalls.values()];
  const rowA = rows.find((r) => r.tool_name === 'a');
  const rowB = rows.find((r) => r.tool_name === 'b');

  resolveToolCall(t.fp, rowB.call_id, { value: 'B-first' });
  await waitFor(() => h.posted.some((m) => m.type === 'tool_result' && m.callId === 'tu_b'), 'B 的回包');
  assert.ok(!h.posted.some((m) => m.type === 'tool_result' && m.callId === 'tu_a'), 'A 未答 ⇒ 不能被 B 的回包顶掉');

  resolveToolCall(t.fp, rowA.call_id, { ok: false, value: { name: 'CallerError', message: 'boom', code: 'caller_error' } });
  await waitFor(() => h.posted.some((m) => m.type === 'tool_result' && m.callId === 'tu_a'), 'A 的回包');
  const ra = h.posted.find((m) => m.type === 'tool_result' && m.callId === 'tu_a');
  assert.equal(ra.ok, false, 'error 行 ⇒ ok:false（工具错误，不是 run 失败）');
  assert.equal(ra.error.code, 'caller_error');
});

test('3b：tool_call 在途时 store 通道不被顶住（中继不进串行链）', async () => {
  const t = toolFixture();
  await t.ex.tick();
  const h = t.registry.get(t.runId);
  h.emitToolCall({ callId: 'tu_slow', name: 'slow', args: {} });
  await waitFor(() => t.fp.state.toolCalls.size === 1, 'pending 落库');
  // 工具还挂着：Worker 的另一路 store 问一答必须还能过（否则 60s 等待会冻住整个 run）
  h.emitStore('load', [t.sessionId]);
  await waitFor(() => h.posted.some((m) => m.type === 'store_result'), 'store 回包');
  assert.equal(t.fp.state.toolCalls.size, 1, '工具调用仍在途');
});

test('3b：run 终态时 pending 工具调用被 cancelled，事件 seq 排在 run_end 之前', async () => {
  const t = toolFixture();
  await t.ex.tick();
  const h = t.registry.get(t.runId);
  h.emitToolCall({ callId: 'tu_x', name: 'x', args: {} });
  await waitFor(() => t.fp.state.toolCalls.size === 1, 'pending 落库');
  const callId = [...t.fp.state.toolCalls.keys()][0];

  await h.emitTerminal({ status: 'terminal', termination: { reason: 'end_turn' }, usage: null, rounds: 1, finalText: 'ok' });
  assert.equal(t.fp.state.toolCalls.get(callId).status, 'cancelled', 'caller 没答 ⇒ 随 run 终态收敛（§6.3）');
  const resEv = t.fp.state.events.find((e) => e.type === 'agent_tool_result');
  const runEnd = t.fp.state.events.find((e) => e.type === 'run_end');
  assert.ok(resEv && runEnd, '两条事件都在');
  assert.ok(resEv.seq < runEnd.seq, '取消事件排在 run_end 之前（不把终态写到事件流末尾之后）');
  assert.equal(resEv.payload.status, 'cancelled');
  assert.equal(
    t.fp.state.auditRows.filter((a) => a.action === 'agent_api.tool_result' && a.details.status === 'cancelled').length,
    1, '一次取消恰好一条账（不重记）',
  );
  assert.equal(t.fp.state.runs.get(t.runId).status, 'finished');
});

test('3b：工具超时（注入 toolTimeoutMs）⇒ 行 timeout + 回 tool-error，run 继续到终态', async () => {
  const t = toolFixture({ toolTimeoutMs: 40 });
  await t.ex.tick();
  const h = t.registry.get(t.runId);
  h.emitToolCall({ callId: 'tu_slow', name: 'slow', args: {} });
  await waitFor(() => h.posted.some((m) => m.type === 'tool_result'), '超时回包');
  const tr = h.posted.find((m) => m.type === 'tool_result');
  assert.equal(tr.ok, false);
  assert.equal(tr.error.code, 'tool_timeout');
  const row = [...t.fp.state.toolCalls.values()][0];
  assert.equal(row.status, 'timeout');

  await h.emitTerminal({ status: 'terminal', termination: { reason: 'end_turn' }, usage: null, rounds: 3, finalText: 'still fine' });
  assert.equal(t.fp.state.runs.get(t.runId).status, 'finished', '§6.3：工具超时不失败整个 run');
});

test('3b：中继写账抛错 ⇒ 回结构化 tool-error，run 不因此失败', async () => {
  const failing = {
    relayCall: async () => { throw new Error('db is down'); },
    cancelPending: async () => 0,
    timeoutMs: 60000,
  };
  const t = toolFixture({ extraOpts: { toolRelay: failing } });
  await t.ex.tick();
  const h = t.registry.get(t.runId);
  h.emitToolCall({ callId: 'tu_fail', name: 'x', args: {} });
  await waitFor(() => h.posted.some((m) => m.type === 'tool_result'), '失败回包');
  const tr = h.posted.find((m) => m.type === 'tool_result');
  assert.equal(tr.ok, false);
  assert.equal(tr.error.code, 'tool_relay_failed');
  await h.emitTerminal({ status: 'terminal', termination: { reason: 'end_turn' }, usage: null, rounds: 1, finalText: 'ok' });
  assert.equal(t.fp.state.runs.get(t.runId).status, 'finished');
});

test('3b：backstop 收敛遗留 run 时一并收敛它的 pending 中继（收敛写在 finalize 里 ⇒ 漏不掉）', async () => {
  const fp = makeFakePool({ bindings: new Map() });
  const { runId, sessionId } = seedRun(fp, { status: 'running' }); // 不在 live：backstop 会捞它
  fp.state.toolCalls.set('atc_backstop12345678', {
    id: 'atc_backstop12345678', call_id: 'atc_backstop12345678', session_id: sessionId, run_id: runId,
    seq: 1, tool_name: 'orphan', args: {}, status: 'pending', result: null, error: null,
  });
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker: makeFakeSpawn().spawnWorker, timers: immediateTimers(), log: NO_LOG });
  await ex.tick();
  assert.equal(fp.state.runs.get(runId).status, 'failed');
  assert.equal(fp.state.toolCalls.get('atc_backstop12345678').status, 'cancelled', '遗留 run 的 pending 不能留在 pending');
  const ev = fp.state.events.find((e) => e.type === 'agent_tool_result');
  const runEnd = fp.state.events.find((e) => e.type === 'run_end');
  assert.ok(ev && runEnd && ev.seq < runEnd.seq, '取消事件排在 run_end 之前');
  assert.equal(fp.state.auditRows.filter((a) => a.action === 'agent_api.tool_result' && a.details.status === 'cancelled').length, 1);
});

test('3b：recoverPortalRuns（启动回收）也收敛遗留 pending 中继', async () => {
  const fp = makeFakePool({ bindings: new Map() });
  const { runId, sessionId } = seedRun(fp, { status: 'running' });
  fp.state.toolCalls.set('atc_recover1234567', {
    id: 'atc_recover1234567', call_id: 'atc_recover1234567', session_id: sessionId, run_id: runId,
    seq: 1, tool_name: 'orphan', args: {}, status: 'pending', result: null, error: null,
  });
  const n = await recoverPortalRuns(fp.pool, { log: NO_LOG });
  assert.equal(n, 1);
  assert.equal(fp.state.toolCalls.get('atc_recover1234567').status, 'cancelled');
  assert.ok(fp.state.events.some((e) => e.type === 'agent_tool_result' && e.client_event_id === 'atc_recover1234567:result'));
  assert.equal(fp.state.auditRows.filter((a) => a.action === 'agent_api.tool_result').length, 1);
});

// #1362 3c-2（评审 cp-2701020150-hps6de #1）：执行器每拍的**吊销兜底扫**。
// 钉三件事：① HTTP 侧没人调用时它自己能把被吊销令牌的 run 收敛掉；② 排在拾取之前 ⇒ queued run
// 不会被白拾起来跑一轮；③ 幂等 ⇒ 下一拍零动作，不双写 run_end。
test('吊销兜底扫：属主令牌已吊销的 queued run 不被拾取，同一拍直接收敛 finished+aborted', async () => {
  const fp = makeFakePool({ bindings: new Map() });
  const tokenId = uuid();
  const { runId, sessionId } = seedRun(fp, { status: 'queued' });
  // seedRun 不写 subject 列（其余用例不需要）⇒ 这里把会话补成 agent_api 会话，subject 就是令牌 id。
  Object.assign(fp.state.sessions.get(sessionId), { subject_type: 'agent_api', subject_id: tokenId });
  fp.state.revokedTokens = new Set([tokenId]);
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });

  await ex.tick();
  const run = fp.state.runs.get(runId);
  assert.equal(run.status, 'finished', '兜底扫在拾取之前把它收敛了（不是先拾后杀）');
  assert.equal(run.termination.reason, 'aborted');
  assert.equal(ex.activeCount(), 0, '根本没起 Worker');
  assert.equal(registry.size, 0, 'spawnWorker 没被调用');
  assert.equal(fp.state.events.filter((e) => e.run_id === runId && e.type === 'run_end').length, 1);

  await ex.tick();   // 幂等：已终态 ⇒ 扫不到行 ⇒ 零动作
  assert.equal(fp.state.events.filter((e) => e.run_id === runId && e.type === 'run_end').length, 1, '不双写 run_end');
  await ex.stop();
});

// #1362 3c-2（评审 cp-2701020232-tmy58q）：**拾取自己**必须排除已吊销令牌的 queued run。
// 上一版只靠兜底扫：它每拍有 LIMIT（默认 100），超额的、以及取消与兜底置 cancelling 都失败的
// queued run，会在**同一拍**被 pickup 起来白跑一轮 Worker。下面两条钉「拾取不依赖兜底扫」。
test('拾取排除已吊销令牌的 run：兜底扫整条挂掉也不起 Worker，同批未吊销的照常拾取', async () => {
  const userId = uuid();
  // 给属主绑上 LLM：否则「无绑定」路径不启 Worker，本用例的 registry 断言就区分不出谁被拾了。
  const fp = makeFakePool({ bindings: new Map([[userId, { api_key: 'k', main_model_id: 'm', main_model_name: 'gpt' }]]) });
  const tokGone = uuid();
  const tokAlive = uuid();
  const gone = seedRun(fp, { status: 'queued', userId });   // agent_api 会话 + 已吊销令牌
  Object.assign(fp.state.sessions.get(gone.sessionId), { subject_type: 'agent_api', subject_id: tokGone });
  const alive = seedRun(fp, { status: 'queued', userId });  // agent_api 会话 + 未吊销令牌
  Object.assign(fp.state.sessions.get(alive.sessionId), { subject_type: 'agent_api', subject_id: tokAlive });
  const plain = seedRun(fp, { status: 'queued', userId });  // 普通会话（无 subject）
  fp.state.revokedTokens = new Set([tokGone]);
  fp.state.failSweep = true;                        // 兜底扫彻底挂 ⇒ 只能靠拾取谓词
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });

  await ex.tick();
  assert.equal(fp.state.runs.get(gone.runId).status, 'queued', '被吊销令牌的 queued run 没被拾（留给下一拍兜底扫）');
  assert.equal(fp.state.runs.get(alive.runId).status, 'running', '未吊销令牌的 agent run 照常拾（没有过度排除）');
  assert.equal(fp.state.runs.get(plain.runId).status, 'running', '普通会话不受影响');
  assert.equal(registry.size, 2, `只该起两个 Worker，实际 ${[...registry.keys()].length} 个`);
  assert.ok(!registry.has(gone.runId), '绝不能给被吊销令牌的 run 起 Worker');
  // 机制钉住：安全不只在兜底扫——拾取那条 SELECT 自己带了排除谓词。
  assert.ok(fp.state.queries.some((q) => q.includes('LEFT JOIN api_tokens t') && q.includes("NOT (cs.subject_type = 'agent_api' AND (t.id IS NULL OR t.revoked_at IS NOT NULL))")),
    'pickup 的 SQL 必须自带「已吊销/失踪令牌不拾」谓词');
  await ex.stop();
});

test('拾取排除已吊销令牌的 run：兜底扫被 LIMIT 截断（101 条）⇒ 一拍收 100、剩下 1 条也不起 Worker', async () => {
  const fp = makeFakePool({ bindings: new Map() });
  const tokGone = uuid();
  const ids = [];
  for (let i = 0; i < 101; i += 1) {
    const r = seedRun(fp, { status: 'queued' });
    Object.assign(fp.state.sessions.get(r.sessionId), { subject_type: 'agent_api', subject_id: tokGone });
    ids.push(r.runId);
  }
  fp.state.revokedTokens = new Set([tokGone]);
  const { spawnWorker, registry } = makeFakeSpawn();
  const ex = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });

  await ex.tick();
  const converged = ids.filter((id) => fp.state.runs.get(id).status === 'finished');
  const stillQueued = ids.filter((id) => fp.state.runs.get(id).status === 'queued');
  assert.equal(converged.length, 100, '兜底扫一拍收 100 条（LIMIT 真的在生效）');
  assert.equal(stillQueued.length, 1, `剩一条等下一拍，实际 ${stillQueued.length}`);
  assert.equal(registry.size, 0, '一条都没被拾起来 ⇒ 安全不依赖兜底扫的额度');
  assert.equal(ex.activeCount(), 0);
  await ex.stop();

  // 下一拍把剩下的那条也收掉（不靠人重删令牌）。
  fp.state.failSweep = false;
  const ex2 = createPortalRunExecutor({ pool: fp.pool, gatewayUrl: 'http://gw', spawnWorker, timers: immediateTimers(), log: NO_LOG });
  await ex2.tick();
  assert.equal(fp.state.runs.get(stillQueued[0]).status, 'finished', '下一拍兜底扫收尾');
  assert.equal(registry.size, 0, '收尾也不起 Worker');
  await ex2.stop();
});
