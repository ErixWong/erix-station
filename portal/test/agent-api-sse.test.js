// portal/test/agent-api-sse.test.js —— issue #1359 切片 2：agent SSE 传输核心（streamSessionEvents）。
// 直接驱动 http.js 抽取出的共享传输核心（不另写第二套），用 fake req/res + 最小 fake pool 验证：
//   ① 首连（无游标）不补历史但补发本会话 pending caller 工具调用（§3.4）；
//   ② 重连按 Last-Event-ID 回放 run_events（事件类型透传，含 agent_tool_result），
//      pending 只发本次补发未覆盖的（seq ≤ lastEventId 的补发，seq > lastEventId 的跳过——留给 live hub）；
//   ③ 15s 心跳定时器在连接关闭时被清理（用 req.close 触发 cleanup，防测试进程挂起）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { streamSessionEvents } from '../src/http.js';
import * as internal from '../src/internal.js';

const SESSION_ID = '50000000-0000-4000-8000-0000000000c1';

/** 最小 fake pool：只接 SSE 传输会发的两条读（run_events 回放、agent_tool_calls pending）。 */
class MiniPool {
  constructor({ runEvents = [], pending = [] } = {}) { this.runEvents = runEvents; this.pending = pending; }
  async query(sql) {
    if (sql.includes('FROM run_events')) {
      const [sessionId, after] = [arguments[1][0], arguments[1][1]];
      const rows = this.runEvents
        .filter((e) => e.session_id === sessionId && Number(e.seq) > Number(after) && e.type !== 'partial_output')
        .sort((a, b) => Number(a.seq) - Number(b.seq))
        .map((e) => ({ seq: e.seq, ts: null, run_id: e.run_id, type: e.type, payload: e.payload }));
      return { rows };
    }
    if (sql.includes('FROM agent_tool_calls')) {
      const sessionId = arguments[1][0];
      return { rows: this.pending.filter((r) => r.session_id === sessionId) };
    }
    return { rows: [] };
  }
}

class FakeRes extends EventEmitter {
  constructor() { super(); this.chunks = []; this.writableEnded = false; this.destroyed = false; }
  writeHead() { this.headersSent = true; return this; }
  flushHeaders() {}
  write(c) { this.chunks.push(String(c)); return true; }
  end() { this.writableEnded = true; }
  text() { return this.chunks.join(''); }
}
class FakeReq extends EventEmitter { constructor() { super(); this.headers = {}; } }

// 驱动一次流：拿到写入内容后立即用 req.close 触发 cleanup（清掉 15s 心跳定时器）。
async function drive(pool, lastEventId) {
  const req = new FakeReq();
  const res = new FakeRes();
  try {
    await streamSessionEvents(req, res, { pool }, SESSION_ID, lastEventId, { pendingToolCalls: true });
  } finally {
    req.emit('close');
    res.emit('close');
  }
  return res.text();
}

test('首连（无游标）不补历史，但补发本会话 pending caller 工具调用为 agent_tool_call 事件', async () => {
  const pool = new MiniPool({
    pending: [
      { call_id: 'atc_a', seq: 5, tool_name: 'grep', args: { p: 1 }, session_id: SESSION_ID },
      { call_id: 'atc_b', seq: 6, tool_name: 'read', args: null, session_id: SESSION_ID },
    ],
  });
  const out = await drive(pool, null);
  assert.match(out, /: connected/, '首连写 connected 注释（不补历史）');
  assert.match(out, /event: agent_tool_call/, '补发 pending 工具调用');
  assert.match(out, /"call_id":"atc_a"/);
  assert.match(out, /"call_id":"atc_b"/);
  assert.match(out, /"tool":"grep"/);
  assert.match(out, /event: ping/, '有 ping 事件');
  // 帧带 id（seq），供客户端维护 Last-Event-ID。
  assert.match(out, /id: 5\n/);
});

test('重连按 Last-Event-ID 回放 run_events（类型透传），pending 只发本次补发未覆盖的', async () => {
  const pool = new MiniPool({
    runEvents: [
      { session_id: SESSION_ID, seq: 2, run_id: 'r1', type: 'run_end', payload: { reason: 'ok' } },
      { session_id: SESSION_ID, seq: 3, run_id: 'r1', type: 'agent_tool_result', payload: { call_id: 'atc_x', status: 'done', ok: true } },
      { session_id: SESSION_ID, seq: 9, run_id: 'r1', type: 'partial_output', payload: { text: 'x' } }, // 被排除
    ],
    pending: [
      { call_id: 'atc_old', seq: 1, tool_name: 'grep', args: null, session_id: SESSION_ID }, // ≤ lastEventId → 补发
      { call_id: 'atc_new', seq: 7, tool_name: 'read', args: null, session_id: SESSION_ID }, // > lastEventId → 跳过
    ],
  });
  const out = await drive(pool, 4); // lastEventId=4 ⇒ 持久事件 seq>4 才回放（本例 run_end2/result3 均≤4 ⇒ 不回放）；partial_output9 恒被排除
  assert.ok(out.includes('event: agent_tool_call'), '仍补发 pending');
  assert.match(out, /"call_id":"atc_old"/, 'seq≤游标的 pending 被补发（上次见过但仍未答）');
  assert.ok(!out.includes('atc_new'), 'seq>游标的 pending 跳过（本次补发会覆盖/留给 live hub）');
  assert.ok(!out.includes('partial_output'), 'partial_output 不从库里补发');
});

test('重连 lastEventId=1：回放 seq>1 的持久事件（含 agent_tool_result 透传），pending 全补', async () => {
  const pool = new MiniPool({
    runEvents: [
      { session_id: SESSION_ID, seq: 2, run_id: 'r1', type: 'agent_tool_result', payload: { call_id: 'atc_x', status: 'done', ok: true } },
    ],
    pending: [{ call_id: 'atc_p', seq: 1, tool_name: 'grep', args: { q: 1 }, session_id: SESSION_ID }], // seq≤游标 → 重连重发
  });
  const out = await drive(pool, 1);
  assert.match(out, /event: agent_tool_result/, 'agent_tool_result 事件类型透传');
  assert.match(out, /"call_id":"atc_x"/);
  assert.match(out, /event: agent_tool_call/, 'pending 补发');
  assert.match(out, /"call_id":"atc_p"/);
});

test('浏览器流（pendingToolCalls:false）不补发 pending 工具调用', async () => {
  const pool = new MiniPool({ pending: [{ call_id: 'atc_a', seq: 5, tool_name: 'grep', args: null, session_id: SESSION_ID }] });
  const req = new FakeReq();
  const res = new FakeRes();
  try {
    await streamSessionEvents(req, res, { pool }, SESSION_ID, null, { pendingToolCalls: false });
  } finally {
    req.emit('close');
    res.emit('close');
  }
  assert.ok(!res.text().includes('atc_a'), '浏览器流不注入 pending 工具调用');
});

test('pending 回放与注册窗口内到达的同一 seq 事件不双写（goLive 跳过已直接发过的 seq）', async () => {
  const pendingRow = { call_id: 'atc_a', seq: 5, tool_name: 'grep', args: { p: 1 }, session_id: SESSION_ID };
  const pool = new MiniPool({ pending: [pendingRow] });
  const orig = pool.query.bind(pool);
  pool.query = async (sql, params) => {
    if (String(sql).includes('FROM agent_tool_calls')) {
      // pending 查询窗口内同一事件经 live hub 到达（注册在先 ⇒ 进 rec.buffer）。
      internal.notifySessionEvents(SESSION_ID, [{
        seq: 5, ts: '2026-01-01T00:00:00.000Z', run_id: 'r1', type: 'agent_tool_call',
        payload: { call_id: 'atc_a', tool: 'grep', args: { p: 1 } },
      }]);
    }
    return orig(sql, params);
  };
  const out = await drive(pool, null);
  assert.equal((out.match(/"call_id":"atc_a"/g) || []).length, 1, '同一 pending 调用只能发一次');
});

test('转 live 后同一 seq 再经 hub 到达也不双写（notifySessionEvents 跳过已登记 seq）', async () => {
  const pendingRow = { call_id: 'atc_live', seq: 7, tool_name: 'read', args: null, session_id: SESSION_ID };
  const pool = new MiniPool({ pending: [pendingRow] });
  const req = new FakeReq();
  const res = new FakeRes();
  try {
    await streamSessionEvents(req, res, { pool }, SESSION_ID, null, { pendingToolCalls: true });
    internal.notifySessionEvents(SESSION_ID, [{
      seq: 7, ts: '2026-01-01T00:00:00.000Z', run_id: 'r1', type: 'agent_tool_call',
      payload: { call_id: 'atc_live', tool: 'read', args: null },
    }]);
  } finally {
    req.emit('close');
    res.emit('close');
  }
  assert.equal((res.text().match(/"call_id":"atc_live"/g) || []).length, 1, 'live hub 不得重发 pending 回放已发过的 seq');
});
