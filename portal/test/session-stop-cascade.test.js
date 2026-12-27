// issue #1302 T6：停父会话必须**级联停子**（portal 侧），agentd 离线时也要收敛。
//
// M1 之后的事实（判据的前提）：子 run 是子会话（`chat_sessions.kind='subagent'` +
// `parent_session_id`）上的一行普通 `runs`，执行体在 **agentd 另起的另一个 worker 进程**里。
// agentd 活着时它会级联 abort 前台子（`cascadeAbortForegroundChildren`）；**agentd 离线**
// （容器死 / 断链）时没人管子行，而旧 `stopSession` 只按 `session_id = 父会话` 查活跃 run ⇒
//   ① 父 run 已结束、子还在跑（父空闲）⇒ 停父 409 `no_active_run`，子永远挂 `running`；
//   ② 父 run 还在跑 ⇒ 只停父自己那一条，子留 `running` 等一个不会来的 worker。
//
// 隔离口径（docs/testing.md §2.1）：内存 fake pool 按 SQL 谓词真仿真（租约事实、状态集合、
// 会话 status='active' 过滤、run_events 三条唯一性都照 DDL 行为）。判据的支点是**谓词**：
// 产品把守卫删掉 ⇒ 仿真跟着变 ⇒ 断言红，而不是红在「fake 不认这条 SQL」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { stopSession, archiveSession, SessionError } from '../src/sessions.js';
// issue #1303 T10：本文件的后三段判据直接调 outbox 写侧（停父与子终态的竞态只能这样钉）。
import { insertTerminalNotification, recordSubagentTerminalNotification } from '../src/subagent-notify.js';

const UID = '00000000-0000-4000-8000-0000000000a1';
const PARENT = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const CHILD = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const CHILD2 = 'cccccccc-3333-4333-8333-cccccccccccc';
const CID = 'c0000000-0000-4000-8000-0000000000c1';

class CascadePool {
  /**
   * @param {object} o
   *   - parentRun: 父会话上的 run（可空 = 父空闲）
   *   - children: [{sessionId, runId, status, lease:'live'|'expired'|'none', queueStatus, sessionStatus, kind}]
   */
  constructor({ parentRun = null, children = [], deadlockTimes = 0 } = {}) {
    const now = new Date('2026-12-26T00:00:00Z');
    // E3（评审 cp-2612262243）：前 N 次事务在**第一条语句**上报 `40P01 deadlock_detected`，
    // 验 `stopSession` 的外层重试（一次事务重来、只 COMMIT/notify 一次、预算耗尽后抛出）。
    this.deadlockRemaining = deadlockTimes;
    this.deadlockHits = 0;
    this.sessions = new Map([[PARENT, {
      id: PARENT, user_id: UID, project_id: null, cwd: '~/projects/a', title: '父', title_source: 'manual',
      model: null, status: 'active', kind: 'main', parent_session_id: null, last_seq: 10,
      created_at: now, updated_at: now,
    }]]);
    this.userStatus = 'active';   // 父会话属主（产品 SQL 会 JOIN users pu 判它是否还 active）
    this.runs = [];
    this.queue = [];
    this.messages = [];
    this.events = [];
    this.commits = 0;
    this.sqlJournal = [];
    if (parentRun) this.#addRun(PARENT, parentRun);
    for (const c of children) {
      this.sessions.set(c.sessionId, {
        id: c.sessionId, user_id: UID, project_id: null, cwd: '~/projects/a', title: '子', title_source: 'auto',
        model: null, status: c.sessionStatus ?? 'active', kind: c.kind ?? 'subagent',
        parent_session_id: c.parentSessionId ?? PARENT, last_seq: 3, created_at: now, updated_at: now,
      });
      if (c.runId) this.#addRun(c.sessionId, { ...c, id: c.runId });
    }
  }

  #addRun(sessionId, r) {
    this.runs.push({
      id: r.id, session_id: sessionId, status: r.status, termination: r.termination ?? null, error: null,
      // issue #1303 T10 评审 P1-1：真库里的子 run 一定带这两列（createSubagentSession 写的），而 outbox 的
      // 写侧判据现在看它们 ⇒ 夹具不带上就是「假池与真库不同形」。
      trigger_kind: r.trigger_kind ?? "subagent", background: r.background ?? false,
      usage: null, rounds: 0, cancel_requested_at: null, queued_at: new Date('2026-12-26T00:00:00Z'),
      started_at: r.status === 'queued' ? null : new Date(), ended_at: r.status === 'finished' ? new Date() : null,
    });
    const lease = r.lease ?? 'none';
    this.queue.push({
      run_id: r.id, container_id: CID, owner_container_id: lease === 'none' ? null : CID,
      claim_token: lease === 'none' ? null : 'tok', status: r.queueStatus ?? (lease === 'none' ? 'pending' : 'claimed'),
      attempts: r.attempts ?? (lease === 'none' ? 0 : 1), max_attempts: r.maxAttempts ?? 1,
      lease_until: lease === 'live' ? new Date(Date.now() + 60_000)
        : lease === 'expired' ? new Date(Date.now() - 60_000) : null,
      created_at: new Date(), claimed_at: lease === 'none' ? null : new Date(),
    });
    this.messages.push({ id: `m-${r.id}`, run_id: r.id, session_id: sessionId, role: 'user', content: '', cancelled_at: null });
  }

  run(id) { return this.runs.find((r) => r.id === id); }
  queueFor(id) { return this.queue.find((q) => q.run_id === id); }
  session(id) { return this.sessions.get(id); }
  eventsOf(runId, type = 'run_end') { return this.events.filter((e) => e.run_id === runId && e.type === type); }

  /** `q.status='claimed'` 且租约有效 = 「有活着的执行体会来报终态」（与产品 SQL 同一句话）。 */
  claimedLive(runId) {
    return this.queue.some((q) => q.run_id === runId && q.status === 'claimed'
      && q.lease_until != null && new Date(q.lease_until).getTime() > Date.now());
  }

  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ');
    this.sqlJournal.push(s);
    if (/^\s*BEGIN/i.test(s)) return { rows: [] };
    // E3：死锁注入放在**本事务第一条语句**（会话行 `FOR UPDATE`）上：那里还没写过任何东西，
    // 所以「重试是整段事务重来」这条能被伪证（如果产品复用了上一轮的部分结果，第二次会少语句）。
    if (this.deadlockRemaining > 0 && s.includes('FROM chat_sessions s')) {
      this.deadlockRemaining -= 1;
      this.deadlockHits += 1;
      throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
    }
    if (/^\s*COMMIT/i.test(s)) { this.commits += 1; return { rows: [] }; }
    if (/^\s*ROLLBACK/i.test(s)) return { rows: [] };

    // ---- #1302 级联：子会话读（只认 status='active' 的子；深度 1，按谓词真过滤）----
    if (s.includes('#1302 cascade children')) {
      const kids = [...this.sessions.values()]
        .filter((x) => x.parent_session_id === params[0] && x.status === 'active')
        .map((x) => ({ id: x.id }));
      return { rows: kids, rowCount: kids.length };
    }

    // ---- #1302 D3：级联开头的子会话预锁（`… ORDER BY id FOR UPDATE`）----
    // 不仿真锁语义，但必须**登记在日志里**：D3 的判据是「它排在任何子 `runs` 写之前」。
    if (s.includes('#1302 cascade lock children')) {
      const ids = params[0];
      const rows = [...this.sessions.values()]
        .filter((x) => ids.includes(x.id))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((x) => ({ id: x.id }));
      return { rows, rowCount: rows.length };
    }

    // ---- #1302 级联第 1 步：无活租约的活跃子 run ⇒ 直接终态（detail 按先态分两种真话）----
    if (s.includes('#1302 cascade terminal')) {
      const ids = params[0];
      // S1（评审 cp-2612262214）：**照真 PG 的 `RETURNING` 语义**——它回的是**更新后**的列。
      // 产品现在从 CTE 投影里取先态（`target.status AS previous_status`）⇒ 假池给先态；
      // 产若退回旧写法（`RETURNING … status AS previous_status`）⇒ 这里就得给**新值** `finished`，
      // 于是 `queued` 子的 `cancelled_at` 与 detail 判据当场红——以前是假池自己存了旧值，两边都不红。
      const priorFromCte = /target\.status AS previous_status/.test(s);
      const hit = this.runs.filter((r) => ids.includes(r.session_id)
        && ['queued', 'running'].includes(r.status) && !this.claimedLive(r.id));
      return { rows: hit.map((r) => {
        const before = r.status;
        r.status = 'finished';
        r.termination = { reason: 'aborted', detail: before === 'queued' ? 'cancelled_before_start' : 'cancelled_no_live_worker' };
        r.cancel_requested_at = r.cancel_requested_at ?? new Date();
        r.ended_at = new Date();
        // 列名照 SQL：CTE 投影叫 `run_id`（旧写法叫 `id`），假池按同样的名字回。
        const key = /RETURNING runs\.id AS run_id/.test(s) ? 'run_id' : 'id';
        return { [key]: r.id, id: r.id, run_id: r.id, session_id: r.session_id,
          previous_status: priorFromCte ? before : r.status };
      }), rowCount: hit.length };
    }

    // ---- #1302 级联第 2 步：有活租约（含「已领走但仍 queued」）⇒ cancelling ----
    if (s.includes('#1302 cascade cancelling')) {
      const ids = params[0];
      const hit = this.runs.filter((r) => ids.includes(r.session_id)
        && (r.status === 'running' || (r.status === 'queued' && this.claimedLive(r.id))));
      return { rows: hit.map((r) => {
        r.status = 'cancelling';
        r.cancel_requested_at = r.cancel_requested_at ?? new Date();
        return { id: r.id, session_id: r.session_id };
      }), rowCount: hit.length };
    }

    // ---- #1302 级联幂等重放读：已在 cancelling 的子（只报不改）----
    if (s.includes('#1302 cascade replay')) {
      const ids = params[0];
      return { rows: this.runs.filter((r) => ids.includes(r.session_id) && r.status === 'cancelling')
        .map((r) => ({ id: r.id, session_id: r.session_id })), rowCount: 0 };
    }

    // ---- #1302 归档子守卫 ----
    if (s.includes('#1302 archive child guard')) {
      const kids = [...this.sessions.values()]
        .filter((x) => x.parent_session_id === params[0] && x.status === 'active').map((x) => x.id);
      const n = this.runs.filter((r) => kids.includes(r.session_id)
        && ['queued', 'running', 'cancelling'].includes(r.status)).length;
      return { rows: [{ active_children: n }], rowCount: 1 };
    }

    // ---- 父会话自己的两步（SQL 与 #277 时代一字未动，本文件照旧谓词仿真）----
    if (s.includes('UPDATE runs') && s.includes("SET status = 'finished'") && s.includes("AND status = 'queued'")) {
      const hit = this.runs.filter((r) => r.session_id === params[0] && r.status === 'queued'
        && !this.claimedLive(r.id));
      return { rows: hit.map((r) => {
        r.status = 'finished';
        r.termination = { reason: 'aborted', detail: 'cancelled_before_start' };
        r.cancel_requested_at = r.cancel_requested_at ?? new Date();
        r.ended_at = new Date();
        return { id: r.id };
      }), rowCount: hit.length };
    }
    if (s.includes('UPDATE runs') && s.includes("SET status = 'cancelling'") && s.includes('session_id = $1')) {
      const hit = this.runs.filter((r) => r.session_id === params[0]
        && (r.status === 'running' || (r.status === 'queued' && this.claimedLive(r.id))));
      return { rows: hit.map((r) => {
        r.status = 'cancelling';
        r.cancel_requested_at = r.cancel_requested_at ?? new Date();
        return { id: r.id };
      }), rowCount: hit.length };
    }
    if (s.includes('FROM runs') && s.includes("status = 'cancelling'") && s.includes('cancelled_before_start')) {
      const hit = this.runs.filter((r) => r.session_id === params[0]
        && (r.status === 'cancelling' || (r.status === 'finished' && r.termination?.detail === 'cancelled_before_start')))
        .slice(0, 1);
      return { rows: hit.map((r) => ({ id: r.id, status: r.status })), rowCount: hit.length };
    }

    // ---- 归档：本会话活跃 run 检查 ----
    if (s.includes('SELECT 1 FROM runs WHERE session_id = $1 AND status IN')) {
      const hit = this.runs.filter((r) => r.session_id === params[0]
        && ['queued', 'running', 'cancelling'].includes(r.status)).slice(0, 1);
      return { rows: hit.length ? [{ '?column?': 1 }] : [], rowCount: hit.length };
    }

    // ---- 出队 ----
    if (s.includes('UPDATE run_queue') && s.includes("SET status = 'cancelled'")) {
      const q = this.queueFor(params[0]);
      if (!q) return { rows: [], rowCount: 0 };
      Object.assign(q, { status: 'cancelled', claim_token: null, owner_container_id: null, lease_until: null, claimed_at: null });
      return { rows: [{ attempts: q.attempts }], rowCount: 1 };
    }

    // ---- #346 未开始就停止 ⇒ 用户消息打删除标记（谓词逐项从 SQL 里读）----
    if (s.includes('UPDATE messages SET cancelled_at')) {
      const onlyUser = s.includes("role = 'user'");
      const onceOnly = s.includes('cancelled_at IS NULL');
      let n = 0;
      for (const m of this.messages) {
        if (m.run_id !== params[0]) continue;
        if (onlyUser && m.role !== 'user') continue;
        if (onceOnly && m.cancelled_at != null) continue;
        m.cancelled_at = new Date();
        n += 1;
      }
      return { rows: [], rowCount: n };
    }

    // ---- 合成 run_end：照 DDL 三条唯一性真仿真（幂等键 / 一 run 一条 run_end / (session,seq) 唯一）----
    if (s.includes('INSERT INTO run_events')) {
      const [run_id, session_id, seq, client_event_id, payloadJson] = params;
      if (this.events.some((e) => e.run_id === run_id && e.client_event_id === client_event_id)) {
        if (!/ON CONFLICT \(run_id, client_event_id\) DO NOTHING/i.test(s)) throw new Error('duplicate run_events client_event_id');
        return { rows: [], rowCount: 0 };
      }
      if (this.events.some((e) => e.run_id === run_id && e.type === 'run_end')) {
        throw new Error('duplicate key "run_events_run_end_key"（同一 run 第二条 run_end）');
      }
      if (this.events.some((e) => e.session_id === session_id && e.seq === seq)) {
        throw new Error('duplicate key "run_events_session_id_seq_key"（seq 分配串了会话？）');
      }
      this.events.push({ run_id, session_id, seq, client_event_id, type: 'run_end', payload: JSON.parse(payloadJson) });
      return { rows: [{}], rowCount: 1 };
    }

    // ---- allocSeq：`UPDATE chat_sessions SET last_seq = last_seq + 1 … WHERE id = $1` ----
    if (s.includes('UPDATE chat_sessions SET last_seq')) {
      const sess = this.sessions.get(params[0]);
      if (!sess) throw new Error(`allocSeq 给不存在的会话分配 seq: ${params[0]}`);
      sess.last_seq += 1;
      return { rows: [{ last_seq: sess.last_seq }], rowCount: 1 };
    }

    if (s.includes('UPDATE chat_sessions SET status')) {
      const sess = this.sessions.get(params[0]);
      if (sess) sess.status = 'archived';
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('FROM chat_sessions s')) {
      const sess = this.sessions.get(params[0]);
      const ok = sess && sess.user_id === UID && sess.status === 'active';
      return { rows: ok ? [{ ...sess }] : [], rowCount: ok ? 1 : 0 };
    }
    if (s.includes('UPDATE session_coach')) return { rows: [], rowCount: 0 };

    // ---- issue #1303 T10：子终态通知 outbox（读子与父 → INSERT 幂等 → 停父丢弃），状态可断言 ----
    if (s.includes("FROM runs r JOIN chat_sessions s ON s.id = r.session_id")) {
      const run = this.runs.find((r) => r.id === params[0]);
      const sess = run ? this.sessions.get(run.session_id) : null;
      // 假池必须**按产品 SQL 的文本**决定准入（本仓既有写法，见 queued-inputs.test.js 的 staleAware）：
      // 否则「实现里删掉这个谓词」测试仍绿——那格绿是在测假池的记性，不是在测实现。
      const bgAware = /r\.background = true/.test(s);
      const kindAware = /r\.trigger_kind = 'subagent'/.test(s);
      const blockAware = /p\.notify_blocked_at IS NULL/.test(s);
      const userAware = /LEFT JOIN users pu/.test(s);
      // 「父还肯收」= 父会话 active **且没被 notify_blocked_at 挡上**、且属主用户还 active
      const parent = sess?.parent_session_id ? this.sessions.get(sess.parent_session_id) : null;
      const accepting = Boolean(parent) && parent.status === 'active'
        && (!blockAware || !this.blocked?.has(parent.id)) && (!userAware || this.userStatus !== 'disabled');
      const ok = Boolean(run && sess?.parent_session_id
        && (!kindAware || run.trigger_kind === "subagent")
        && (!bgAware || run.background === true)
        && ["finished", "failed"].includes(run.status)
        && (!blockAware || !this.blocked?.has(sess.parent_session_id))
        && (!userAware || this.userStatus !== "disabled"));
      return { rows: ok ? [{
        child_run_id: run.id, child_session_id: run.session_id,
        parent_session_id: sess.parent_session_id, parent_run_id: sess.parent_run_id ?? null,
        parent_accepting: accepting,
        terminal: { status: run.status, termination: run.termination ?? null, error: run.error ?? null },
      }] : [], rowCount: ok ? 1 : 0 };
    }
    if (s.includes("INSERT INTO subagent_run_notifications")) {
      this.notifications ??= [];
      if (this.notifications.some((n) => n.child_run_id === params[0])) return { rows: [], rowCount: 0 };
      const child = this.sessions.get(params[1]);
      if (!child || child.parent_session_id !== params[2]) return { rows: [], rowCount: 0 };
      this.notifications.push({
        child_run_id: params[0], child_session_id: params[1], parent_session_id: params[2],
        parent_run_id: params[3], outcome: JSON.parse(params[4]), status: "pending",
      });
      return { rows: [{ child_run_id: params[0] }], rowCount: 1 };
    }
    if (s.includes("UPDATE subagent_run_notifications")) {
      this.notifications ??= [];
      const ids = new Set(params[0]);
      const hit = this.notifications.filter((n) => ids.has(n.parent_session_id)
        && (n.status === "pending" || n.status === "delivering"));
      for (const n of hit) n.status = "discarded";
      return { rows: hit.map((n) => ({ child_run_id: n.child_run_id })), rowCount: hit.length };
    }

    // issue #1303 T10 评审 P1-3：停父落的持久阻塞标记（状态化，供「停父后子终态零 pending」断言）
    if (s.includes("UPDATE chat_sessions SET notify_blocked_at = now()")) {
      this.blocked ??= new Set();
      for (const id of (params[0] ?? [])) this.blocked.add(id);
      return { rows: [...this.blocked], rowCount: (params[0] ?? []).length };
    }
    if (s.includes("SET notify_blocked_at = NULL")) return { rows: [], rowCount: 0 };

    throw new Error(`CascadePool：未预期的 SQL\n${sql}`);
  }

  async connect() { return { query: (sql, params) => this.query(sql, params), release() {} }; }
}

const stop = (pool, sessionId = PARENT) => stopSession(pool, { userId: UID, sessionId, notify: (sid, events) => (pool.notified ??= []).push([sid, events]) });

test('T6.1/T6.2 主判据：父空闲（父 run 已结束）+ 子 running 且租约已过期（agentd 离线）⇒ 停父收敛子行为终态', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-running', status: 'running', lease: 'expired' }],
  });

  const out = await stop(pool);

  // ① 不再是 409：响应 200 形状，父会话自己那一条是 `null`（父确实没有活跃 run）
  assert.equal(out.run, null, '父会话自己无可停的 run ⇒ run=null（旧实现在这里抛 409 no_active_run）');
  assert.deepEqual(out.cascaded, [{ id: 'child-running', session_id: CHILD, status: 'finished' }]);

  // ② 子行进入终态，且 termination 说的是真话（已开始执行 ⇒ 不说 cancelled_before_start）
  const child = pool.run('child-running');
  assert.equal(child.status, 'finished', 'agentd 离线时子行不得留在 running');
  assert.equal(child.termination.reason, 'aborted');
  assert.equal(child.termination.detail, 'cancelled_no_live_worker');
  assert.ok(child.cancel_requested_at && child.ended_at, 'cancel_requested_at / ended_at 都要写（终态与停止标记）');

  // ③ 出队 + 队列租约字段清干净（同 release/reaper 的 cancelled 口径）
  assert.equal(pool.queueFor('child-running').status, 'cancelled');
  assert.equal(pool.queueFor('child-running').lease_until, null);

  // ④ 合成 run_end 落在**子会话**的事件流里，seq 由子会话分配（不是拿父会话 id 分配）
  const end = pool.eventsOf('child-running');
  assert.equal(end.length, 1, 'portal 是这条终态的唯一产出者 ⇒ 必须同事务合成 run_end');
  assert.equal(end[0].session_id, CHILD, '事件必须挂在子会话上');
  assert.equal(end[0].client_event_id, 'child-running:final:run_end');
  assert.equal(end[0].payload.termination.detail, 'cancelled_no_live_worker');
  assert.equal(pool.session(CHILD).last_seq, Number(end[0].seq), 'seq 来自子会话的 last_seq 轴');

  // ⑤ SSE：通知推给**子会话**（T6.5 的第一半；http 层的 run_end 分组同源）
  assert.deepEqual((pool.notified ?? []).map(([sid]) => sid), [CHILD], '级联终态必须推给被终态化的那个会话');
  assert.equal(pool.notified[0][1][0].run_id, 'child-running');

  // ⑥ 同一事务：终态/事件都在 BEGIN…COMMIT 之间
  assert.equal(pool.commits, 1, '一次停止一个事务');
});

test('T6.2 有活租约（agentd 在线）⇒ 子进 cancelling，终态留给 worker，不在 portal 合成 run_end', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-running', status: 'running', lease: 'live' },
    children: [{ sessionId: CHILD, runId: 'child-live', status: 'running', lease: 'live' }],
  });

  const out = await stop(pool);

  assert.equal(out.run.id, 'parent-running');
  assert.equal(out.run.status, 'cancelling', '父仍走既有两步（本单不动父口径）');
  assert.deepEqual(out.cascaded, [{ id: 'child-live', session_id: CHILD, status: 'cancelling' }]);
  assert.equal(pool.run('child-live').status, 'cancelling');
  assert.equal(pool.eventsOf('child-live').length, 0, 'cancelling 不是终态 ⇒ 不许抢 worker 的 run_end');
  assert.equal(pool.queueFor('child-live').status, 'claimed', 'cancelling 分支不清租约（否则 worker 写终态被 fencing 拒）');
});

test('#261227-08 停父能停住 detached 后台子：进 cancelling 且 cancel_requested_at 写上（心跳 stop_run_ids 谓词的前提）', async () => {
  // 子现在**只有后台 detached 这一种**，而 detached 的要点是「父 worker 退了它还在」⇒
  // agentd 侧 `cascadeAbortForegroundChildren` 故意不碰它。用户停止能停到它，全靠：
  //   本节把子 run 置 `cancelling` + 写 `cancel_requested_at`
  //   → `internal.js` 心跳回包的 `stop_run_ids` 谓词（`status='cancelling'` 且 `cancel_requested_at IS NOT NULL`
  //     且该 run 在上报列表里）能命中它
  //   → agentd `applyHeartbeatStopRunIds` abort 子 ctx（钉在 runner/test/agentd-subagent-session.test.js 的 C1-STOP）。
  // `background: true` 就是今天的 detached 形状（`createSubagentSession` 写的就是这个值）。
  const pool = new CascadePool({
    parentRun: { id: 'parent-running', status: 'running', lease: 'live' },
    children: [{ sessionId: CHILD, runId: 'child-detached-bg', status: 'running', lease: 'live', background: true }],
  });

  const out = await stop(pool);

  assert.deepEqual(out.cascaded, [{ id: 'child-detached-bg', session_id: CHILD, status: 'cancelling' }],
    '后台子与前台子同路：有活租约 ⇒ 落 cancelling（终态留给子自己的 worker 经 U2 报）');
  const child = pool.run('child-detached-bg');
  assert.equal(child.status, 'cancelling');
  assert.ok(child.cancel_requested_at, 'cancel_requested_at 必须写上——否则心跳那条谓词永远命不中，子就停不下来');
  // 假池对这一列是**自己仿真**的（它不解析 SET 子句），所以上面那条单独不构成对实现的钉：
  // 这里再看一眼真的发出去的 SQL Shape（与 #1302 其它用例同手法，从 sqlJournal 取）。
  const cancellingSql = pool.sqlJournal.find((s) => s.includes('#1302 cascade cancelling'));
  assert.ok(cancellingSql, '级联 cancelling 那条 UPDATE 必须发出来');
  assert.match(cancellingSql, /cancel_requested_at = COALESCE\(cancel_requested_at, now\(\)\)/,
    '#261227-08：该语句必须写 cancel_requested_at（心跳 `stop_run_ids` 谓词的一半就在这一列上）');
  assert.equal(pool.queueFor('child-detached-bg').status, 'claimed', '不清租约：子 worker 还要拿它写终态');
});

test('T6.1 子 queued 且未被领走 ⇒ 直接终态 cancelled_before_start + 输入打删除标记（#346 同口径）', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-running', status: 'running', lease: 'live' },
    children: [{ sessionId: CHILD, runId: 'child-queued', status: 'queued', lease: 'none', queueStatus: 'pending' }],
  });

  const out = await stop(pool);
  assert.deepEqual(out.cascaded, [{ id: 'child-queued', session_id: CHILD, status: 'finished' }]);
  assert.equal(pool.run('child-queued').termination.detail, 'cancelled_before_start', '从未开始要说「未开始」');
  assert.ok(pool.messages.find((m) => m.run_id === 'child-queued').cancelled_at, '从未执行的输入打删除标记');
  assert.equal(pool.eventsOf('child-queued')[0].payload.attempt, 0, 'attempt 取队列行的 attempts（未领走 = 0）');
});

test('T6.1 已领走但还 queued（租约有效）⇒ 落 cancelling，不得直接终态（与父的 #277-A2 同一守卫）', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-idle', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-claimed', status: 'queued', lease: 'live' }],
  });

  const out = await stop(pool);
  assert.deepEqual(out.cascaded, [{ id: 'child-claimed', session_id: CHILD, status: 'cancelling' }]);
  assert.equal(pool.run('child-claimed').status, 'cancelling');
  assert.equal(pool.run('child-claimed').termination, null, '直接终态会写下说谎的 detail 并丢 usage（A2 三条理由）');
});

test('T6.2 幂等：第二次停父 ⇒ 200、子仍在 cascaded 里、零新副作用（不再 409、不重复终态）', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-running', status: 'running', lease: 'live' },
    children: [{ sessionId: CHILD, runId: 'child-live', status: 'running', lease: 'live' }],
  });
  await stop(pool);
  const seqBefore = pool.session(CHILD).last_seq;

  const second = await stop(pool);
  assert.equal(second.run.status, 'cancelling', '父侧幂等（重放读）不变');
  assert.deepEqual(second.cascaded, [{ id: 'child-live', session_id: CHILD, status: 'cancelling' }],
    '子已在 cancelling 也要报出来：否则「父已终态 + 子无可写」会被当成 409 no_active_run');
  assert.equal(pool.eventsOf('child-live').length, 0);
  assert.equal(pool.session(CHILD).last_seq, seqBefore, '重放不消费 seq');
});

test('T6.1 什么都没停到（父空闲且无活跃子）⇒ 409 no_active_run 语义不变', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } }],
  });
  await assert.rejects(stop(pool), (e) => e instanceof SessionError && e.httpStatus === 409 && e.code === 'no_active_run');
});

test('T6.1 多子同时活跃 ⇒ 每一个都被处置，run_end 各自落在自己的会话流里', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-idle', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [
      { sessionId: CHILD, runId: 'child-a', status: 'running', lease: 'expired' },
      { sessionId: CHILD2, runId: 'child-b', status: 'running', lease: 'live' },
    ],
  });

  const out = await stop(pool);
  assert.deepEqual(out.cascaded.map((c) => [c.id, c.status]).sort(), [['child-a', 'finished'], ['child-b', 'cancelling']]);
  assert.equal(pool.eventsOf('child-a').length, 1);
  assert.equal(pool.eventsOf('child-b').length, 0);
  const notified = (pool.notified ?? []).map(([sid, ev]) => [sid, ev.map((e) => e.run_id)]);
  assert.deepEqual(notified, [[CHILD, ['child-a']]], '每个被终态化的会话各推一条，且不得把别会话的 run 混进去');
});

test('T6.1 边界：已归档的子会话不被这次停止改写（只认 status=active 的子）', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-idle', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-archived', status: 'running', lease: 'expired', sessionStatus: 'archived' }],
  });
  await assert.rejects(stop(pool), (e) => e.code === 'no_active_run',
    '归档子会话的 run 归 reaper 管，级联不越界');
  assert.equal(pool.run('child-archived').status, 'running');
});

test('T6.3 直接对子会话调停止：能停子会话自己的 run（读侧只读闸不挡控制面）', async () => {
  const pool = new CascadePool({
    children: [{ sessionId: CHILD, runId: 'child-live', status: 'running', lease: 'live' }],
  });
  // 父会话在本次调用里根本不出现：调用方拿的是子会话 id
  pool.sessions.delete(PARENT);

  const out = await stop(pool, CHILD);
  assert.equal(out.run.id, 'child-live');
  assert.equal(out.run.status, 'cancelling');
  assert.deepEqual(out.cascaded, [], '子会话没有子会话 ⇒ 级联为空数组（不是 undefined）');
  assert.equal(pool.run('child-live').status, 'cancelling');
});

test('T6.4 归档：父空闲但子活跃 ⇒ 409 child_run_in_progress（retryable:false），停完才归得动', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-live', status: 'running', lease: 'expired' }],
  });

  await assert.rejects(
    archiveSession(pool, { userId: UID, sessionId: PARENT }),
    (e) => e instanceof SessionError && e.httpStatus === 409 && e.code === 'child_run_in_progress'
      && e.details.active_children === 1 && e.details.retryable === false,
  );
  assert.equal(pool.session(PARENT).status, 'active', '被挡住时不得留下半归档状态');

  // 先停后归档：级联把子收敛成终态 ⇒ 守卫放行
  await stop(pool);
  assert.deepEqual(await archiveSession(pool, { userId: UID, sessionId: PARENT }), { archived: true });
  assert.equal(pool.session(PARENT).status, 'archived');
});

test('T6.4 反例：本会话自己的活跃 run 仍是 run_in_progress（新守卫不得抢它的位）', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-running', status: 'running', lease: 'live' },
    children: [{ sessionId: CHILD, runId: 'child-live', status: 'running', lease: 'expired' }],
  });
  await assert.rejects(
    archiveSession(pool, { userId: UID, sessionId: PARENT }),
    (e) => e.code === 'run_in_progress', '父自己的 run 优先报既有码（前端已有文案）');
});

// ---------------------------------------------------------------------------
// 评审 cp-2612262214 返工：S1（真 PG 的 RETURNING 回新值）与 D3（级联的锁序）
// ---------------------------------------------------------------------------

test('#1302 S1 先态必须来自 CTE：queued 子 ⇒ messages.cancelled_at 真写上、detail 是 cancelled_before_start', async () => {
  // 撤掉修复就红：旧写法 `UPDATE runs … RETURNING status AS previous_status` 在真 PG 里拿到的是
  // **更新后**的值（恒 `finished`），本用例的假池现在照真库语义回新值 ⇒ `cancelled_at` 不会写、
  // detail 会说成 `cancelled_no_live_worker`（对一条从未开始的子撒谎）。
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-queued', status: 'queued', lease: 'none' }],
  });
  await stop(pool);

  assert.equal(pool.run('child-queued').termination.detail, 'cancelled_before_start',
    '从未开始的子：detail 必须是 cancelled_before_start');
  const msg = pool.messages.find((m) => m.run_id === 'child-queued');
  assert.ok(msg && msg.cancelled_at, '#346：从未执行的那条用户输入必须打 cancelled_at');
  assert.equal(pool.eventsOf('child-queued')[0].payload.termination.detail, 'cancelled_before_start',
    '合成 run_end 的 detail 与真值同源');
});

test('#1302 S1 反例：running 过的子不改口成 before_start，也不许把它的输入判成未执行', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-ran', status: 'running', lease: 'expired' }],
  });
  await stop(pool);
  assert.equal(pool.run('child-ran').termination.detail, 'cancelled_no_live_worker');
  const msg = pool.messages.find((m) => m.run_id === 'child-ran');
  assert.equal(msg.cancelled_at, null, '它已经执行到一半，把输入判成「未执行」是撒谎（#346 原口径）');
});

test('#1302 D3 锁序：级联必须在写子 runs 之前，先按 id 把子会话行 FOR UPDATE 锁住', async () => {
  // 并发对手是「直接停那个子会话」：它先 FOR UPDATE 子 chat_sessions 再等同一条 runs。
  // 级联若先写 runs 再 allocSeq(子会话)，两边就成环。锁序：子会话(按 id) → runs → run_queue。
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [
      { sessionId: CHILD, runId: 'child-queued', status: 'queued', lease: 'none' },   // 终态分支
      { sessionId: CHILD2, runId: 'child-live', status: 'running', lease: 'live' },   // cancelling 分支
    ],
  });
  await stop(pool);

  const j = pool.sqlJournal;
  const lockAt = j.findIndex((s) => s.includes('#1302 cascade lock children'));
  assert.ok(lockAt >= 0, '级联段必须有一条子会话预锁（撤掉修复 ⇒ 这里就是 -1）');
  const lockSql = j[lockAt];
  assert.match(lockSql, /ORDER BY id\s+FOR UPDATE/, '按 id 定序 + 真锁（不是普通 SELECT）');

  for (const marker of ['#1302 cascade terminal', '#1302 cascade cancelling', 'UPDATE chat_sessions SET last_seq', 'UPDATE run_queue']) {
    const at = j.findIndex((s) => s.includes(marker));
    if (at < 0) continue; // 该分支这次没走到（两个子已覆盖两条写分支）
    assert.ok(lockAt < at, `${marker}（#${at}）必须排在子会话预锁（#${lockAt}）之后，否则与「直接停子会话」成环`);
  }
});

// ---------------------------------------------------------------------------
// 评审 cp-2612262243 返工：E2（级联终态的 target 必须锁行）与 E3（40P01 重试）
// ---------------------------------------------------------------------------

test('#1302 E2 级联终态的 target CTE 必须 FOR UPDATE 锁行（否则并发终态会被覆盖）', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-running', status: 'running', lease: 'expired' }],
  });
  await stop(pool);
  const sql = pool.sqlJournal.find((s) => s.includes('#1302 cascade terminal'));
  assert.ok(sql, '必须发那条级联终态 SQL');
  // 锁必须落在 **target 那一段**（`FOR UPDATE) AS locked_targets`），而不是随便挂在语句末尾：
  // 只有 target 自己是锁读，PG 才会在等锁后**用最新版本重评 target 的 WHERE**（已终态 ⇒ 不返回该行）。
  const targetPart = sql.slice(0, sql.search(/locked AS \(/i));
  assert.match(targetPart, /FOR UPDATE\)\s*AS locked_targets/, 'target 里必须有 FOR UPDATE（E2）');
  // 外层 UPDATE 仍从 target 取先态（S1 那条口径不能被这次改动弄丢）
  assert.match(sql, /target\.status AS previous_status/);
});

test('#1302 E3 死锁：第一次 40P01 ⇒ 整段事务重来并成功，且只 COMMIT 一次、只 notify 一次', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-running', status: 'running', lease: 'expired' }],
    deadlockTimes: 1,
  });
  const out = await stop(pool);

  assert.equal(pool.deadlockHits, 1, '第一次确实撞了死锁');
  assert.equal(pool.commits, 1, '重试不得留下第二次提交（一次成功的停止只有一次 COMMIT）');
  assert.equal((pool.notified ?? []).length, 1, 'SSE 只在提交后推一次（重试不能双推）');
  assert.equal(out.cascaded.length, 1);
  assert.equal(pool.run('child-running').status, 'finished', '重试后要把级联真的做完');
  // 整段事务重来 ⇒ 第二次从头执行（会话读 + 级联读 + 写都在第二轮重新出现，不是复用半成品）
  assert.ok(pool.sqlJournal.filter((s) => s.includes('FROM chat_sessions s')).length >= 2,
    '重试是重新走一遍事务，不拿上一轮的部分结果');
});

test('#1302 E3 预算耗尽：首次 + 3 次重试全部 40P01 ⇒ 抛出原始错误（不无限重试）', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-running', status: 'running', lease: 'expired' }],
    deadlockTimes: 99,
  });
  await assert.rejects(stop(pool), (e) => e.code === '40P01');
  assert.equal(pool.deadlockHits, 4, '1 次原始尝试 + 最多 3 次重试（写死预算，后人把 limit 改大这里就红）');
  assert.equal(pool.commits, 0);
  assert.equal((pool.notified ?? []).length, 0, '一次都没提交 ⇒ 一条 SSE 都不许推');
});

// ── issue #1303 T10（评审 P1-1 / P1-3）───────────────────────────────────────
// 为什么这条判据必须存在于**这份**夹具里：它问的是「停父与子终态之间的竞态」，而级联的假池正是
// 唯一能同时观察到「子的终态写入」与「父的阻塞事实」的地方（真库要靠 timing，钉不住）。
test('#1303 T10 停父 ⇒ 父与子都被落下持久阻塞标记（notify_blocked_at），且已存在的待投被丢弃', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-bg', status: 'running', lease: 'expired', background: true }],
  });
  // 先让子的终态**先发生**（库里留下一条 pending），再停父：丢弃动作必须把它清掉
  await insertTerminalNotification(pool, {
    childRunId: 'child-bg', childSessionId: CHILD, parentSessionId: PARENT, parentRunId: 'parent-done',
    outcome: { status: 'finished' },
  });
  assert.equal(pool.notifications.filter((n) => n.status === 'pending').length, 1, '前置条件：库里确有一条待投');

  await stop(pool);

  assert.ok(pool.blocked?.has(PARENT), '停父必须给父会话落 notify_blocked_at（否则之后的子终态又会插 pending）');
  assert.ok(pool.blocked?.has(CHILD), '被级联的子也一并挡上');
  assert.equal(pool.notifications.filter((n) => n.status === 'pending').length, 0, '已存在的待投必须置 discarded');
});

test('#1303 T10 停父**之后**子才进终态 ⇒ 一条 pending 都不插（零新 run 的根因在这里）', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    // 租约还活着 ⇒ 级联只置 cancelling，终态留给之后的 reaper/worker（正是这条竞态的形状）
    children: [{ sessionId: CHILD, runId: 'child-late', status: 'running', lease: 'live', background: true }],
  });
  await stop(pool);
  const child = pool.run('child-late');
  assert.equal(child.status, 'cancelling', '前置条件：有活租约时子只进 cancelling，终态在之后发生');

  // 模拟「之后 reaper 把子收敛成终态」时那一步的写侧调用
  child.status = 'failed';
  child.error = { code: 'max_attempts_exceeded' };
  const inserted = await recordSubagentTerminalNotification(pool, 'child-late');

  assert.equal(inserted, false, '父已被用户停住 ⇒ 不该产通知');
  assert.deepEqual(pool.notifications ?? [], [], '库里一条通知都不该有（插了就会在下一拍起一个 synthetic run）');
});

test('#1303 T10 前台子（background=false）终态 ⇒ 不落通知（结果已在父的 delegate 结果里）', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-fg', status: 'running', lease: 'expired', background: false }],
  });
  const child = pool.run('child-fg');
  child.status = 'finished';
  child.termination = { reason: 'end_turn' };
  assert.equal(await recordSubagentTerminalNotification(pool, 'child-fg'), false);
  assert.equal((pool.notifications ?? []).length, 0);
  // 同一夹具换成后台子 ⇒ 立刻落一条（证明上面那条红是因为 background，不是因为夹具形状）
  const pool2 = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-bg2', status: 'running', lease: 'expired', background: true }],
  });
  const c2 = pool2.run('child-bg2');
  c2.status = 'finished';
  c2.termination = { reason: 'end_turn' };
  assert.equal(await recordSubagentTerminalNotification(pool2, 'child-bg2'), true);
  assert.equal(pool2.notifications.length, 1);
});

test('#1303 T10 父会话属主已停用 ⇒ 不落通知（写侧也看 users.status，不只投递侧）', async () => {
  const pool = new CascadePool({
    parentRun: { id: 'parent-done', status: 'finished', lease: 'none', termination: { reason: 'end_turn' } },
    children: [{ sessionId: CHILD, runId: 'child-off', status: 'running', lease: 'expired', background: true }],
  });
  pool.userStatus = 'disabled';   // 下线动作已把用户停用（offboarding）
  const child = pool.run('child-off');
  child.status = 'finished';
  child.termination = { reason: 'end_turn' };
  assert.equal(await recordSubagentTerminalNotification(pool, 'child-off'), false,
    '属主停用还产通知 ⇒ 通知会在库里永远投不出去，而每一拍都被周期扫扫到');
  assert.equal((pool.notifications ?? []).length, 0);
});
