// portal/test/agent-revoke.test.js —— token 吊销取消在途 run 的**编排单测**（issue #1362 切片 3c-2，§7.1）。
//
// 分工（docs/testing.md §2.1）：本文件用内存 fake pool 钉「吊销之后动了谁、记了什么账」——
// 该令牌会话的 queued/running/cancelling portal run 收敛 `finished`+aborted / pending 工具调用置
// cancelled 且取消事件 seq 早于 `run_end` / `run_end` 恰一条 / 审计只放 id / 别人的 run 不误伤 /
// 重复调用幂等 / 单 run 失败不牵连别的 run / 失败先重试一次、仍失败兜底置 `cancelling`（评审
// cp-2701020150-hps6de #1）/ `pool.connect()` 抛不跳出循环（同评审 #3）/ 兜底扫
// `cancelRunsOfRevokedTokens`。SQL 真执行与约束真在 ⇒ 真库腿 `agent-revoke-db.test.js`；
// 整条链（建会话→起 run→工具调用→结果→历史→吊销）与 DELETE 路由本身 ⇒ 同文件的端到端组合腿与 HTTP 腿。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { cancelPortalRunsForToken, cancelRunsOfRevokedTokens } from '../src/agent-run.js';

const NO_LOG = { warn() {}, info() {}, error() {} };
function uuid() { return crypto.randomUUID(); }

/**
 * 迷你 fake pool：只服务 `cancelPortalRunsForToken` 真发出去的那几条语句（find / runs FOR UPDATE /
 * pending CAS / allocSeq / run_events / converge 的 UPDATE runs / 审计），按语句意图记账。
 * 口径照 `agent-run.test.js` 的 fake pool（同一条 `allocSeq`、同一套 run_events 去重规则）。
 */
function makeFakePool({ sessions = [], runs = [], toolCalls = [] } = {}) {
  const state = {
    sessions: new Map(),   // sessionId → {id, user_id, subject_type, subject_id, last_seq}
    runs: new Map(),       // runId → {id, session_id, user_id, status, executor, termination, usage, rounds, error, ended_at}
    toolCalls: new Map(),  // call_id → {call_id, run_id, session_id, tool_name, status, error}
    events: [],            // {run_id, session_id, seq, client_event_id, type, payload}
    auditRows: [],         // {actor_id, action, target, details}
    notified: [],          // [sessionId, events[]]
    queries: [],
  };
  for (const s of sessions) state.sessions.set(s.id, { last_seq: 0, ...s });
  for (const r of runs) state.runs.set(r.id, { termination: null, usage: null, rounds: 0, error: null, ended_at: null, ...r });
  for (const c of toolCalls) state.toolCalls.set(c.call_id, { status: 'pending', error: null, ...c });

  function rows(sql, params = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    state.queries.push(s);

    if (s.startsWith('BEGIN') || s.startsWith('COMMIT') || s.startsWith('ROLLBACK')) return [];

    // ── 兜底扫（`cancelRunsOfRevokedTokens`）：不分令牌，扫「属主令牌已吊销」的活跃 run ──
    // ⚠ 必须排在下面的按令牌 find **之前**：这条 SQL 也含 `cs.subject_type = 'agent_api'`，
    //   而且它的 params[0] 是 limit 而不是令牌 id（抢错了会按「令牌 id = 100」去查 ⇒ 零行假绿）。
    if (s.includes('JOIN api_tokens t ON t.id::text = cs.subject_id')) {
      const revoked = state.revokedTokenIds ?? new Set();
      const out = [];
      for (const r of state.runs.values()) {
        if (r.executor !== 'portal' || !['queued', 'running', 'cancelling'].includes(r.status)) continue;
        const sess = state.sessions.get(r.session_id);
        if (!sess || sess.subject_type !== 'agent_api' || !revoked.has(sess.subject_id)) continue;
        out.push({ id: r.id, session_id: r.session_id, user_id: r.user_id, token_id: sess.subject_id });
      }
      return out.slice(0, params[0] ?? 100);
    }

    // ── find：按令牌作用域找活跃 portal run（本 helper 唯一的「读谁」语句）──
    if (s.includes("cs.subject_type = 'agent_api'")) {
      const subjectId = params[0];
      const out = [];
      for (const r of state.runs.values()) {
        const sess = state.sessions.get(r.session_id);
        if (!sess || sess.subject_type !== 'agent_api' || sess.subject_id !== subjectId) continue;
        if (r.executor !== 'portal') continue;
        if (!['queued', 'running', 'cancelling'].includes(r.status)) continue;
        out.push({ id: r.id, session_id: r.session_id, user_id: r.user_id, token_id: sess.subject_id });
      }
      return out;
    }

    // ── 锁 run 行（与 finalizeTerminal/recover 同一条语句形状）──
    if (s.includes('SELECT status FROM runs WHERE id = $1 FOR UPDATE')) {
      const r = state.runs.get(params[0]);
      return r ? [{ status: r.status }] : [];
    }

    // ── allocSeq ──
    if (s.includes('SET last_seq = last_seq + 1')) {
      const sess = state.sessions.get(params[0]);
      if (!sess) throw new Error(`allocSeq: 会话不存在 ${params[0]}`);
      sess.last_seq += 1;
      return [{ last_seq: sess.last_seq }];
    }

    // ── markPendingCallsCancelledTx：该 run 的 pending → cancelled ──
    if (s.includes("SET status = 'cancelled', completed_at = now(), error = $3")) {
      const [runId, sessionId] = params;
      const out = [];
      for (const row of state.toolCalls.values()) {
        if (row.run_id === runId && row.session_id === sessionId && row.status === 'pending') {
          row.status = 'cancelled';
          row.error = JSON.parse(params[2]);
          row.completed_at = new Date();
          out.push({ call_id: row.call_id, tool_name: row.tool_name });
        }
      }
      return out;
    }

    // ── 取消事务两次都失败后的兜底：置 cancelling（评审 #1）──
    if (s.includes("SET status = 'cancelling', cancel_requested_at = COALESCE(cancel_requested_at, now())")) {
      const r = state.runs.get(params[0]);
      if (r && ['queued', 'running', 'cancelling'].includes(r.status)) {
        r.status = 'cancelling';
        r.cancel_requested_at = r.cancel_requested_at ?? new Date();
        state.fallbackCancelling = (state.fallbackCancelling ?? 0) + 1;
        return [{ rowCount: 1 }];
      }
      return [];
    }

    // ── converge：UPDATE runs 终态 ──
    if (s.includes('UPDATE runs SET status = $2, termination = $3')) {
      const [runId, stateVal, termJson, usageJson, rounds, errJson] = params;
      const r = state.runs.get(runId);
      if (r) {
        r.status = stateVal;
        r.termination = JSON.parse(termJson);
        r.usage = JSON.parse(usageJson);
        r.rounds = rounds;
        r.error = errJson ? JSON.parse(errJson) : null;
        r.ended_at = new Date();
      }
      return [];
    }

    // ── converge 的子 run 通知探测：普通 run ⇒ 0 行 ──
    if (s.includes("trigger_kind = 'subagent'")) return [];

    // ── run_events（`agent_tool_result` 与 `run_end` 都是 SQL 字面量 + payload = $5）──
    if (s.includes('INSERT INTO run_events')) {
      let run_id, session_id, seq, client_event_id, type, payloadJson;
      if (s.includes("'agent_tool_result'")) type = 'agent_tool_result';
      else if (s.includes("'run_end'")) type = 'run_end';
      else [run_id, session_id, seq, client_event_id, type, payloadJson] = params;
      if (type) [run_id, session_id, seq, client_event_id, payloadJson] = params;
      // ON CONFLICT (run_id, client_event_id) DO NOTHING：重复投同一条不落新行（幂等判据靠它）。
      if (!state.events.some((e) => e.run_id === run_id && e.client_event_id === client_event_id)) {
        state.events.push({ run_id, session_id, seq, client_event_id, type, payload: JSON.parse(payloadJson) });
        return [{ ts: new Date().toISOString(), id: state.events.length }];
      }
      return [];
    }

    if (s.includes('INSERT INTO audit_log')) {
      state.auditRows.push({ actor_id: params[0], action: params[1], target: params[2], details: JSON.parse(params[3]) });
      return [];
    }

    return [];
  }

  const client = {
    query: async (sql, params = []) => ({ rows: rows(sql, params), rowCount: 0 }),
    release() {},
  };
  const pool = {
    query: async (sql, params = []) => ({ rows: rows(sql, params), rowCount: 0 }),
    connect: async () => client,
  };
  const notify = (sessionId, events) => { state.notified.push([sessionId, events]); };
  return { state, pool, notify, rows };
}

/** 一套现场：一把 agent_api 令牌 + 它的会话 + 会话上的 run（可多把令牌/多种 run 并存）。 */
function makeScene({ tokens = 1, perToken = ['queued'], otherExecutors = false, pendingCalls = 0 } = {}) {
  const userId = uuid();
  const sessions = [];
  const runs = [];
  const toolCalls = [];
  const tokenIds = [];
  for (let t = 0; t < tokens; t += 1) {
    const tokenId = uuid();
    tokenIds.push(tokenId);
    const sessionId = uuid();
    sessions.push({ id: sessionId, user_id: userId, subject_type: 'agent_api', subject_id: tokenId });
    perToken.forEach((status, i) => {
      const runId = uuid();
      runs.push({ id: runId, session_id: sessionId, user_id: userId, status, executor: 'portal' });
      for (let c = 0; c < (i === 0 ? pendingCalls : 0); c += 1) {
        const callId = uuid();
        toolCalls.push({ call_id: callId, run_id: runId, session_id: sessionId, tool_name: 'lookup' });
      }
    });
  }
  if (otherExecutors) {
    // 同用户、同令牌，但执行体是容器（有 run_queue 那条腿）⇒ 不归本 helper 管。
    const sessionId = sessions[0].id;
    runs.push({ id: uuid(), session_id: sessionId, user_id: userId, status: 'running', executor: 'container' });
  }
  return { userId, tokenIds, sessions, runs, toolCalls, fp: makeFakePool({ sessions, runs, toolCalls }) };
}

// ── ① 主路径：三种活跃态都收敛，账与事件顺序都对 ──────────────────────────────────────
test('#1362 3c-2 ① 吊销取消该令牌会话的 queued/running/cancelling run：finished+aborted、pending 取消、run_end 一次', async () => {
  const scene = makeScene({ tokens: 1, perToken: ['queued', 'running', 'cancelling'], pendingCalls: 2 });
  const { pool, notify, state } = scene.fp;
  const tokenId = scene.tokenIds[0];

  const settled = await cancelPortalRunsForToken(pool, { tokenId, actorId: scene.userId, log: NO_LOG, notify });

  assert.equal(settled.length, 3, '三条活跃 run 都该被收敛');
  for (const run of state.runs.values()) {
    assert.equal(run.status, 'finished', `run ${run.id} 该落 finished`);
    assert.deepEqual(run.termination, { reason: 'aborted' }, '终态形态与 offboard 同尺（§5.3 item 5）');
    assert.ok(run.ended_at, 'ended_at 必须落（终态三件套之一）');
    assert.equal(run.rounds, 0);
    assert.equal(run.error, null, 'aborted 不是 failed ⇒ 不带 error');

    const runEvents = state.events.filter((e) => e.run_id === run.id);
    const runEnds = runEvents.filter((e) => e.type === 'run_end');
    assert.equal(runEnds.length, 1, 'run_end 恰一条');
    assert.equal(runEnds[0].client_event_id, `${run.id}:final:run_end`, 'client_event_id 用终态稳定键（与容器/执行器同口径）');
    assert.equal(runEvents.filter((e) => e.type === 'agent_tool_result').length, runEvents.length - 1);
  }

  // pending 工具调用：全部 cancelled，且**取消事件的 seq 早于同一 run 的 run_end**（§6.6 顺序约定）。
  for (const call of state.toolCalls.values()) {
    assert.equal(call.status, 'cancelled');
    assert.equal(call.error.code, 'tool_cancelled');
    const resultEvent = state.events.find((e) => e.client_event_id === `${call.call_id}:result`);
    const runEnd = state.events.find((e) => e.type === 'run_end' && e.run_id === call.run_id);
    assert.ok(resultEvent, '每条被取消的调用都该有一条 agent_tool_result');
    assert.deepEqual(resultEvent.payload, { call_id: call.call_id, status: 'cancelled', ok: false });
    assert.ok(resultEvent.seq < runEnd.seq, '取消结果必须排在 run_end 之前（SSE 与历史同序）');
  }

  // 审计：每 run 一条 run_cancelled + 每条被取消的调用一条 tool_result；details 只放 id。
  const cancelAudits = state.auditRows.filter((a) => a.action === 'agent_api.run_cancelled');
  assert.equal(cancelAudits.length, 3);
  for (const a of cancelAudits) {
    assert.deepEqual(Object.keys(a.details).sort(), ['run_id', 'session_id', 'token_id'], 'details 只放 id');
    assert.equal(a.details.token_id, tokenId);
    assert.equal(a.actor_id, scene.userId);
  }
  assert.equal(state.auditRows.filter((a) => a.action === 'agent_api.tool_result').length, 2, '两条被取消的调用各记一条');

  // SSE 推送：每个 run 一次，顺序 = 取消结果在前、run_end 在后。
  assert.equal(state.notified.length, 3);
  for (const [, events] of state.notified) {
    const types = events.map((e) => e.type);
    assert.equal(types[types.length - 1], 'run_end', 'run_end 是该 run 推送的最后一条');
  }
});

// ── ② 作用域：别的令牌 / 别的执行体 / 已终态都不动 ─────────────────────────────────────
test('#1362 3c-2 ② 只动这把令牌的 portal run：别的令牌、容器 run、已终态 run 都不碰', async () => {
  const userId = uuid();
  const tokA = uuid();
  const tokB = uuid();
  const sessA = uuid();
  const sessB = uuid();
  const sessC = uuid(); // 同 tokA，但 run 是容器执行体
  const runA = uuid();
  const runB = uuid();
  const runC = uuid();
  const runDone = uuid();
  const sessions = [
    { id: sessA, user_id: userId, subject_type: 'agent_api', subject_id: tokA },
    { id: sessB, user_id: userId, subject_type: 'agent_api', subject_id: tokB },
    { id: sessC, user_id: userId, subject_type: 'agent_api', subject_id: tokA },
  ];
  const runs = [
    { id: runA, session_id: sessA, user_id: userId, status: 'running', executor: 'portal' },
    { id: runB, session_id: sessB, user_id: userId, status: 'running', executor: 'portal' },
    { id: runC, session_id: sessC, user_id: userId, status: 'running', executor: 'container' },
    { id: runDone, session_id: sessA, user_id: userId, status: 'finished', executor: 'portal', termination: { reason: 'end_turn' } },
  ];
  const fp = makeFakePool({ sessions, runs });

  const settled = await cancelPortalRunsForToken(fp.pool, { tokenId: tokA, log: NO_LOG, notify: fp.notify });

  assert.deepEqual(settled.map((s) => s.runId), [runA]);
  assert.equal(fp.state.runs.get(runA).status, 'finished');
  assert.equal(fp.state.runs.get(runB).status, 'running', '另一把令牌的 run 不动（作用域按 tokenId 精确）');
  assert.equal(fp.state.runs.get(runC).status, 'running', '容器执行体的 run 不动（归 terminateActiveRuns/租约那套管）');
  assert.equal(fp.state.runs.get(runDone).status, 'finished');
  assert.equal(fp.state.events.filter((e) => e.type === 'run_end' && e.run_id === runDone).length, 0, '已终态的 run 不补第二条 run_end');
  assert.equal(fp.state.events.filter((e) => e.run_id === runB).length, 0);
});

// ── ③ 幂等：重复吊销（`already` 分支也会调）不留残账 ──────────────────────────────────
test('#1362 3c-2 ③ 重复调用幂等：第二次什么都不做，run_end 与审计都不翻倍', async () => {
  const scene = makeScene({ tokens: 1, perToken: ['running'], pendingCalls: 1 });
  const { pool, notify, state } = scene.fp;
  const tokenId = scene.tokenIds[0];

  const first = await cancelPortalRunsForToken(pool, { tokenId, actorId: 'admin-1', log: NO_LOG, notify });
  const second = await cancelPortalRunsForToken(pool, { tokenId, actorId: 'admin-1', log: NO_LOG, notify });

  assert.equal(first.length, 1);
  assert.deepEqual(second, [], '第二次查不到活跃 run ⇒ 零动作');
  assert.equal(state.events.filter((e) => e.type === 'run_end').length, 1);
  assert.equal(state.auditRows.filter((a) => a.action === 'agent_api.run_cancelled').length, 1);
  assert.equal(state.auditRows.filter((a) => a.action === 'agent_api.tool_result').length, 1);

  // 即便 find 与 CAS 之间有人抢先把 run 终态了（fake 里直接改状态模拟），也不写第二条 run_end。
  const runId = first[0].runId;
  state.runs.get(runId).status = 'running'; // 极端：状态被外部改回活跃（真库里不会，只测守卫）
  const guard = await cancelPortalRunsForToken(pool, { tokenId, log: NO_LOG, notify });
  assert.equal(guard.length, 1, '守卫放行时仍走同一收敛路径');
  assert.equal(state.events.filter((e) => e.type === 'run_end' && e.run_id === runId).length, 1, 'run_end 的稳定 client_event_id 挡住双写');
});

// ── ④ 容器令牌不误伤：它名下没有 agent_api 会话 ────────────────────────────────────────
test('#1362 3c-2 ④ 容器令牌（kind=container）没有 agent_api 会话 ⇒ 零动作、不误伤同用户的 agent run', async () => {
  const scene = makeScene({ tokens: 2, perToken: ['running'], pendingCalls: 1 });
  const { pool, notify, state } = scene.fp;
  const containerTokenId = uuid(); // 库里 kind='container' 的令牌 id：没有任何会话以它为 subject

  const settled = await cancelPortalRunsForToken(pool, { tokenId: containerTokenId, log: NO_LOG, notify });

  assert.deepEqual(settled, []);
  assert.equal(state.events.length, 0, '不写任何事件');
  assert.equal(state.auditRows.length, 0, '不写任何审计');
  for (const run of state.runs.values()) assert.equal(run.status, 'running', '同用户另一把令牌的 run 不受影响');

  // 反证：拿真的 agent_api 令牌 id 来 ⇒ 立刻动
  const again = await cancelPortalRunsForToken(pool, { tokenId: scene.tokenIds[0], log: NO_LOG, notify });
  assert.equal(again.length, 1);
});

// ── ⑤ actor 口径：给了用管理员，没给回落 run 属主 ──────────────────────────────────────
test('#1362 3c-2 ⑤ 审计 actor：显式 actorId 优先，缺省回落 run 属主（不写 null 之外的野值）', async () => {
  const scene = makeScene({ tokens: 1, perToken: ['queued'] });
  const admin = uuid();
  await cancelPortalRunsForToken(scene.fp.pool, { tokenId: scene.tokenIds[0], actorId: admin, log: NO_LOG, notify: scene.fp.notify });
  assert.equal(scene.fp.state.auditRows.find((a) => a.action === 'agent_api.run_cancelled').actor_id, admin);

  const scene2 = makeScene({ tokens: 1, perToken: ['queued'] });
  await cancelPortalRunsForToken(scene2.fp.pool, { tokenId: scene2.tokenIds[0], log: NO_LOG, notify: scene2.fp.notify });
  const row = scene2.fp.state.auditRows.find((a) => a.action === 'agent_api.run_cancelled');
  assert.equal(row.actor_id, scene2.userId, '无管理员上下文（脚本/其它进程调用）时账记在属主名下，不留 null');

  // 空 tokenId 守卫：不查库、不动作。
  const scene3 = makeScene({ tokens: 1, perToken: ['running'] });
  assert.deepEqual(await cancelPortalRunsForToken(scene3.fp.pool, { log: NO_LOG, notify: scene3.fp.notify }), []);
  assert.equal(scene3.fp.state.queries.length, 0, 'tokenId 缺失时连查询都不该发');
});

// ── ⑥ 取消事务两次都失败 ⇒ 兜底置 `cancelling` 交给执行器接手（评审 #1）───────────────
test('#1362 3c-2 ⑥ 一个 run 收敛失败：重试一次仍失败 ⇒ 置 cancelling 交给执行器，不牵连下一个 run', async () => {
  const userId = uuid();
  const tokenId = uuid();
  const sessA = uuid();
  const sessB = uuid();
  const runA = uuid();
  const runB = uuid();
  const fp = makeFakePool({
    sessions: [
      { id: sessA, user_id: userId, subject_type: 'agent_api', subject_id: tokenId },
      { id: sessB, user_id: userId, subject_type: 'agent_api', subject_id: tokenId },
    ],
    runs: [
      { id: runA, session_id: sessA, user_id: userId, status: 'running', executor: 'portal' },
      { id: runB, session_id: sessB, user_id: userId, status: 'running', executor: 'portal' },
    ],
  });
  const warns = [];
  const inner = fp.pool.query;
  fp.pool.query = async (sql, params) => {
    if (String(sql).includes('UPDATE runs SET status = $2') && params[0] === runA) throw new Error('boom');
    return inner(sql, params);
  };
  fp.pool.connect = async () => ({
    query: async (sql, params = []) => {
      if (String(sql).includes('UPDATE runs SET status = $2') && params[0] === runA) throw new Error('boom');
      return { rows: (await fp.pool.query(sql, params)).rows, rowCount: 0 };
    },
    release() {},
  });

  const settled = await cancelPortalRunsForToken(fp.pool, { tokenId, log: { warn: (m) => warns.push(m) }, notify: fp.notify });

  assert.deepEqual(settled.map((s) => s.runId), [runB], '没收敛的那条不进结果');
  assert.equal(fp.state.runs.get(runB).status, 'finished', '另一条照常收敛（不整批回滚）');
  // P1：失败的 run 不能停在 `running` 等一个永远不会来的重试——它必须进到执行器能接手的形状。
  assert.equal(fp.state.runs.get(runA).status, 'cancelling', '两次失败 ⇒ 兜底置 cancelling');
  assert.ok(fp.state.runs.get(runA).cancel_requested_at, 'cancel_requested_at 一并落（COALESCE 不覆盖旧值）');
  assert.equal(fp.state.fallbackCancelling, 1, '兜底 UPDATE 只发一次');
  assert.equal(warns.length, 3, '两次尝试各一条 + 兜底一条（不静默）');
  assert.ok(warns[0].includes('第 1 次失败') && warns[1].includes('第 2 次失败'), `尝试次数进日志：${warns[0]} / ${warns[1]}`);
  assert.ok(warns[2].includes('已置 cancelling') && warns[2].includes(runA), `兜底也要留痕：${warns[2]}`);
  // 兜底不造双账：它没写 run_end、没写审计。
  assert.equal(fp.state.events.filter((e) => e.run_id === runA && e.type === 'run_end').length, 0, '兜底不写 run_end（否则接手时会双写）');
  assert.equal(fp.state.auditRows.filter((a) => a.action === 'agent_api.run_cancelled' && a.target === runA).length, 0);
});

// ── ⑦ 重试成功 ⇒ 不触发兜底（评审 #1：「先重试一次」得真被测到）───────────────────
test('#1362 3c-2 ⑦ 取消事务第一次失败、重试第二次成功 ⇒ 该 run 照常收敛且不触发兜底 UPDATE', async () => {
  const userId = uuid();
  const tokenId = uuid();
  const sess = uuid();
  const runId = uuid();
  const fp = makeFakePool({
    sessions: [{ id: sess, user_id: userId, subject_type: 'agent_api', subject_id: tokenId }],
    runs: [{ id: runId, session_id: sess, user_id: userId, status: 'running', executor: 'portal' }],
  });
  const warns = [];
  let failNext = true;
  fp.pool.connect = async () => ({
    query: async (sql, params = []) => {
      if (failNext && String(sql).includes('UPDATE runs SET status = $2') && params[0] === runId) {
        failNext = false;
        throw new Error('一次阵发（事务已 ROLLBACK）');
      }
      return { rows: fp.rows(sql, params), rowCount: 0 };
    },
    release() {},
  });

  const settled = await cancelPortalRunsForToken(fp.pool, { tokenId, log: { warn: (m) => warns.push(m) }, notify: fp.notify });

  assert.deepEqual(settled.map((s) => s.runId), [runId], '重试把这条救回来了');
  assert.equal(fp.state.runs.get(runId).status, 'finished');
  assert.equal(fp.state.runs.get(runId).termination.reason, 'aborted');
  assert.equal(fp.state.events.filter((e) => e.run_id === runId && e.type === 'run_end').length, 1, '第一次已 ROLLBACK ⇒ 重试不会双写 run_end');
  assert.equal(fp.state.auditRows.filter((a) => a.action === 'agent_api.run_cancelled').length, 1, '账也不翻倍');
  assert.equal(fp.state.fallbackCancelling ?? 0, 0, '重试成功 ⇒ 不该发兜底 UPDATE');
  assert.equal(warns.length, 1, '只留第一次失败那一条告警');
});

// ── ⑧ `pool.connect()` 抛：不跳出循环（评审 #3）─────────────────────────────
test('#1362 3c-2 ⑧ pool.connect() 抛 ⇒ 只影响那一个 run：后一个 run 照常收敛（旧实现会整批逸出）', async () => {
  const userId = uuid();
  const tokenId = uuid();
  const sessA = uuid();
  const sessB = uuid();
  const runA = uuid();
  const runB = uuid();
  const fp = makeFakePool({
    sessions: [
      { id: sessA, user_id: userId, subject_type: 'agent_api', subject_id: tokenId },
      { id: sessB, user_id: userId, subject_type: 'agent_api', subject_id: tokenId },
    ],
    runs: [
      { id: runA, session_id: sessA, user_id: userId, status: 'running', executor: 'portal' },
      { id: runB, session_id: sessB, user_id: userId, status: 'running', executor: 'portal' },
    ],
  });
  const warns = [];
  // 前两次 connect 抛（属于 runA 的两次尝试）；之后的 connect 正常。
  let connects = 0;
  const realConnect = fp.pool.connect;
  fp.pool.connect = async () => {
    connects += 1;
    if (connects <= 2) throw new Error('connection pool exhausted');
    return realConnect();
  };

  const settled = await cancelPortalRunsForToken(fp.pool, { tokenId, log: { warn: (m) => warns.push(m) }, notify: fp.notify });

  assert.deepEqual(settled.map((s) => s.runId), [runB], 'connect 抛不拖死循环：runB 仍被处理');
  assert.equal(fp.state.runs.get(runB).status, 'finished');
  assert.equal(fp.state.runs.get(runA).status, 'cancelling', 'connect 两次都抛 ⇒ 仍进兜底 cancelling');
  assert.equal(warns.filter((m) => m.includes('第 1 次失败') || m.includes('第 2 次失败')).length, 2, '两次 connect 失败各留一条');
  assert.ok(warns.some((m) => m.includes('已置 cancelling') && m.includes(runA)), '兜底也留痕');
});

// ── ⑨ 兜底扫：不分令牌，只扫「属主令牌已吊销」的活跃 run ───────────────────────
test('#1362 3c-2 ⑨ cancelRunsOfRevokedTokens ⇒ 已吊销令牌的 queued/running run 全收敛，未吊销与容器 run 不动', async () => {
  const userId = uuid();
  const tokGone = uuid();
  const tokAlive = uuid();
  const sessGone1 = uuid();
  const sessGone2 = uuid();
  const sessAlive = uuid();
  const sessContainer = uuid();
  const runQueued = uuid();
  const runRunning = uuid();
  const runAlive = uuid();
  const runContainer = uuid();
  const fp = makeFakePool({
    sessions: [
      { id: sessGone1, user_id: userId, subject_type: 'agent_api', subject_id: tokGone },
      { id: sessGone2, user_id: userId, subject_type: 'agent_api', subject_id: tokGone },
      { id: sessAlive, user_id: userId, subject_type: 'agent_api', subject_id: tokAlive },
      { id: sessContainer, user_id: userId, subject_type: 'agent_api', subject_id: tokGone },
    ],
    runs: [
      { id: runQueued, session_id: sessGone1, user_id: userId, status: 'queued', executor: 'portal' },
      { id: runRunning, session_id: sessGone2, user_id: userId, status: 'running', executor: 'portal' },
      { id: runAlive, session_id: sessAlive, user_id: userId, status: 'running', executor: 'portal' },
      { id: runContainer, session_id: sessContainer, user_id: userId, status: 'running', executor: 'container' },
    ],
  });
  fp.state.revokedTokenIds = new Set([tokGone]);

  const settled = await cancelRunsOfRevokedTokens(fp.pool, { actorId: userId, log: NO_LOG, notify: fp.notify });
  assert.deepEqual(settled.map((s) => s.runId).sort(), [runQueued, runRunning].sort(), 'queued 与 running 都收（执行器每拍调的就是它）');

  for (const runId of [runQueued, runRunning]) {
    assert.equal(fp.state.runs.get(runId).status, 'finished');
    assert.equal(fp.state.runs.get(runId).termination.reason, 'aborted');
    assert.equal(fp.state.events.filter((e) => e.run_id === runId && e.type === 'run_end').length, 1);
  }
  assert.equal(fp.state.runs.get(runAlive).status, 'running', '未吊销令牌的 run 不动');
  assert.equal(fp.state.runs.get(runContainer).status, 'running', '容器执行体的 run 不动');
  // 兜底扫背后没有管理员 ⇒ actor 回落 run 属主；details 的 token_id 取自行而不是调用参数。
  const audits = fp.state.auditRows.filter((a) => a.action === 'agent_api.run_cancelled');
  assert.equal(audits.length, 2);
  for (const a of audits) {
    assert.equal(a.actor_id, userId);
    assert.equal(a.details.token_id, tokGone, 'token_id 逐行取自会话而不是入参');
  }
  // 幂等：再扫一遍零动作。
  assert.deepEqual(await cancelRunsOfRevokedTokens(fp.pool, { log: NO_LOG, notify: fp.notify }), []);
});
