// 单测：平台事件与 admin 收件箱（#1244 切片 9，portal/src/platform-events.js）。
// 纪律（AGENTS §4）：注入假 pool / 固定时间源，**零真库零网络**；期望全部钉字面量。
// 假 pool 的 upsert/UPDATE 腿按「SQL 说的做」在 JS 侧复刻 0081 的部分唯一索引语义，
// 于是「去重 / occurrence_count 递增 / 终态后可重开」是被执行出来的行为，不是被断言出来的字符串。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PlatformEventError,
  EVENT_ID_RE,
  recordEvent,
  acknowledgeEvent,
  resolveEvent,
  dismissEvent,
  decideEvent,
  listEvents,
} from '../src/platform-events.js';
import { ACTIONS } from '../shared/audit-actions.js';

// ── 假件 ─────────────────────────────────────────────────────────────────────

/**
 * 按 SQL 语义复刻的事件表引擎：
 *   · upsert（ON CONFLICT 目标 = `(event_key) WHERE status IN ('open','acknowledged')`）；
 *   · `UPDATE platform_events SET col = $n, … WHERE id = $1`（逐列按槽位取值写回 store）；
 *   · 按 id 的 SELECT；audit INSERT 全量捕获；其余语句默认成功。
 */
function makeEventStore(initial = []) {
  const store = initial.map((row) => ({ ...row }));
  const audits = [];
  const calls = [];
  const byKeyUndecided = (key) => store.find((r) => r.event_key === key && (r.status === 'open' || r.status === 'acknowledged'));
  // 过滤谓词与参数同序（模块的 push 顺序：status → severity → source）；**每查询解一次**（不能逐行消耗参数）。
  const filterRows = (flat, params) => {
    let idx = 0;
    const filters = [];
    if (flat.includes('status = $')) filters.push(['status', params[idx++]]);
    if (flat.includes('severity = $')) filters.push(['severity', params[idx++]]);
    if (flat.includes('source = $')) filters.push(['source', params[idx++]]);
    return store.filter((row) => filters.every(([col, v]) => row[col] === v));
  };
  const run = (sql, params = []) => {
    const flat = sql.replace(/\s+/g, ' ').trim();
    calls.push({ sql: flat, params });
    if (flat.includes('INSERT INTO platform_events')) {
      const [id, eventKey, type, severity, title, body, detail, source, subjectType, subjectId, ts] = params;
      const existing = byKeyUndecided(eventKey);
      if (existing) {
        existing.last_seen_at = ts;
        existing.occurrence_count = Number(existing.occurrence_count) + 1;
        existing.updated_at = ts;
        return { rows: [{ ...existing }], rowCount: 1 };
      }
      const row = {
        id, event_key: eventKey, type, severity, status: 'open', title, body,
        detail: detail === null ? null : JSON.parse(detail), source,
        subject_type: subjectType, subject_id: subjectId,
        first_seen_at: ts, last_seen_at: ts, occurrence_count: 1,
        acknowledged_by: null, acknowledged_at: null, resolved_by: null, resolved_at: null,
        resolution_note: null, created_at: ts, updated_at: ts,
      };
      store.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (flat.includes('UPDATE platform_events SET')) {
      const id = params[0];
      const row = store.find((r) => r.id === id);
      if (!row) return { rows: [], rowCount: 0 };
      // 守卫谓词 `AND status = ANY($n)` 照 SQL 执行：行现状态不在允许集 ⇒ 不写、rowCount 0
      //（PR #1386 评审：并发落空的真相必须能在假库里表示，否则 rowCount 闸在单测里永远绿）。
      const guard = /WHERE id = \$1 AND status = ANY\(\$(\d+)\)/.exec(flat);
      if (guard) {
        const allowed = params[Number(guard[1]) - 1];
        if (Array.isArray(allowed) && !allowed.includes(row.status)) return { rows: [], rowCount: 0 };
      }
      for (const m of flat.matchAll(/(\w+) = \$(\d+)/g)) {
        const col = m[1];
        if (col === 'status' || col === 'updated_at' || col === 'acknowledged_by' || col === 'acknowledged_at'
          || col === 'resolved_by' || col === 'resolved_at' || col === 'resolution_note') {
          row[col] = params[Number(m[2]) - 1];
        }
      }
      return { rows: [], rowCount: 1 };
    }
    if (flat.includes('FROM platform_events WHERE id = $1')) {
      const row = store.find((r) => r.id === params[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (flat.includes('INSERT INTO audit_log')) {
      audits.push({ actor_id: params[0], action: params[1], target: params[2], details: JSON.parse(params[3]) });
      return { rows: [], rowCount: 1 };
    }
    if (flat.includes('count(*)::int AS total FROM platform_events')) {
      return { rows: [{ total: filterRows(flat, params).length }], rowCount: 1 };
    }
    if (flat.includes('FROM platform_events')) {
      const rows = filterRows(flat, params);
      const offset = Number(/OFFSET (\d+)/.exec(flat)?.[1] ?? 0);
      const limit = Number(/LIMIT (\d+)/.exec(flat)?.[1] ?? rows.length);
      return { rows: rows.slice(offset, offset + limit).map((r) => ({ ...r })), rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  return {
    calls, audits, store,
    query: async (sql, params) => run(sql, params),
    connect: async () => ({ query: async (sql, params) => run(sql, params), release() {} }),
  };
}

const T0 = new Date('2026-02-01T00:00:00.000Z');
const T1 = new Date('2026-02-02T00:00:00.000Z');
const ADMIN = 'admin-1';
const EVT_ID = 'evt_2abcdefg3hjkmnpq';

const baseInput = (over = {}) => ({
  eventKey: 'job_timeout:run-1', type: 'job_timeout', severity: 'warning',
  title: 'run 超时', body: 'run run-1 超过预算', detail: { run_id: 'run-1', budget_ms: 60000 },
  source: 'watchdog', subjectType: 'run', subjectId: 'run-1', ...over,
});

// ── recordEvent：upsert 去重 / occurrence_count 递增 / 终态后重开 ──────────────

test('recordEvent 首见 ⇒ 插新行（evt_ 前缀、status open、first==last==created==updated、occurrence 1）', async () => {
  const pool = makeEventStore();
  const { created, event } = await recordEvent({ pool, now: () => T0, ...baseInput() });
  assert.equal(created, true);
  assert.match(event.id, EVENT_ID_RE);
  assert.equal(event.status, 'open');
  assert.equal(event.occurrence_count, 1);
  assert.equal(event.first_seen_at, T0);
  assert.equal(event.last_seen_at, T0);
  assert.equal(event.created_at, T0);
  assert.equal(event.updated_at, T0);
  assert.deepEqual(event.detail, { run_id: 'run-1', budget_ms: 60000 });
  // SQL 形状钉死：部分唯一索引逐字即 ON CONFLICT 目标（0081 `platform_events_open_uq`）。
  const sql = pool.calls[0].sql;
  assert.match(sql, /ON CONFLICT \(event_key\) WHERE status IN \('open', 'acknowledged'\)/);
  assert.match(sql, /occurrence_count = platform_events\.occurrence_count \+ 1/);
});

test('recordEvent 再见 ⇒ 同键未决行不重复开：last_seen_at 刷新、occurrence_count+1、first_seen 不动', async () => {
  const pool = makeEventStore();
  const first = await recordEvent({ pool, now: () => T0, ...baseInput() });
  const second = await recordEvent({ pool, now: () => T1, ...baseInput({ title: 'run 超时（重复）' }) });
  assert.equal(second.created, false);
  assert.equal(second.event.id, first.event.id);
  assert.equal(second.event.occurrence_count, 2);
  assert.equal(second.event.last_seen_at, T1);
  assert.equal(second.event.first_seen_at, T0);
  assert.equal(second.event.updated_at, T1);
  assert.equal(pool.store.length, 1); // 没有第二行
});

test('recordEvent 在 acknowledged 行上去重（未决态都吃部分唯一索引）', async () => {
  const pool = makeEventStore([{
    id: EVT_ID, event_key: 'job_timeout:run-1', type: 'job_timeout', severity: 'warning',
    status: 'acknowledged', title: 't', body: null, detail: null, source: 'watchdog',
    subject_type: null, subject_id: null, first_seen_at: T0, last_seen_at: T0, occurrence_count: 3,
    acknowledged_by: ADMIN, acknowledged_at: T0, resolved_by: null, resolved_at: null,
    resolution_note: null, created_at: T0, updated_at: T0,
  }]);
  const { created, event } = await recordEvent({ pool, now: () => T1, ...baseInput() });
  assert.equal(created, false);
  assert.equal(event.id, EVT_ID);
  assert.equal(event.occurrence_count, 4);
  assert.equal(event.status, 'acknowledged');
});

test('resolved / dismissed 后同键可再开新行（历史行保留）', async () => {
  for (const status of ['resolved', 'dismissed']) {
    const pool = makeEventStore([{
      id: EVT_ID, event_key: 'gitea_unreachable:host-a', type: 'gitea_unreachable', severity: 'critical',
      status, title: 't', body: null, detail: null, source: 'service',
      subject_type: null, subject_id: null, first_seen_at: T0, last_seen_at: T0, occurrence_count: 7,
      acknowledged_by: null, acknowledged_at: null, resolved_by: ADMIN, resolved_at: T0,
      resolution_note: 'done', created_at: T0, updated_at: T0,
    }]);
    const { created, event } = await recordEvent({ pool, now: () => T1, ...baseInput({ eventKey: 'gitea_unreachable:host-a', severity: 'critical', source: 'service' }) });
    assert.equal(created, true, `${status} 后应可重开`);
    assert.notEqual(event.id, EVT_ID);
    assert.equal(event.occurrence_count, 1);
    assert.equal(pool.store.length, 2);
  }
});

test('recordEvent 入参机械校验（severity/source 枚举、detail 必须对象、必填缺失）——报错前零 pool 调用', async () => {
  const pool = makeEventStore();
  await assert.rejects(recordEvent({ pool, now: () => T0, ...baseInput({ severity: 'fatal' }) }),
    (err) => err instanceof PlatformEventError && err.code === 'validation_failed' && err.httpStatus === 400 && err.details.field === 'severity');
  await assert.rejects(recordEvent({ pool, now: () => T0, ...baseInput({ source: 'cron' }) }),
    (err) => err.details.field === 'source');
  await assert.rejects(recordEvent({ pool, now: () => T0, ...baseInput({ detail: [1, 2] }) }),
    (err) => err.details.field === 'detail');
  await assert.rejects(recordEvent({ pool, now: () => T0, ...baseInput({ eventKey: '  ' }) }),
    (err) => err.details.field === 'eventKey');
  assert.equal(pool.calls.length, 0);
});

// ── 处置：ack / resolve / dismiss（admin only + 同事务审计 + 状态机）────────────

test('acknowledgeEvent：open → acknowledged，写 acknowledged_by/at，同事务审计 admin.event_acknowledged', async () => {
  const pool = makeEventStore();
  await recordEvent({ pool, now: () => T0, ...baseInput() });
  const event = await acknowledgeEvent({ pool, eventId: pool.store[0].id, actorId: ADMIN, actorIsAdmin: true, now: () => T1 });
  assert.equal(event.status, 'acknowledged');
  assert.equal(event.acknowledged_by, ADMIN);
  assert.equal(event.acknowledged_at, T1);
  assert.equal(pool.audits.length, 1);
  assert.deepEqual(pool.audits[0], {
    actor_id: ADMIN, action: ACTIONS.ADMIN_EVENT_ACKNOWLEDGED, target: pool.store[0].id,
    details: { event_id: pool.store[0].id, type: 'job_timeout', severity: 'warning', note: null },
  });
  // 事务腿齐平：BEGIN → UPDATE → 审计 INSERT → COMMIT。
  const verbs = pool.calls.map((c) => c.sql.split(' ')[0].toUpperCase());
  assert.ok(verbs.includes('BEGIN') && verbs.includes('COMMIT'));
});

test('resolve/dismiss：open|acknowledged → 终态，写 resolved_by/at + resolution_note，审计动作各归各', async () => {
  for (const [fn, action, to] of [[resolveEvent, ACTIONS.ADMIN_EVENT_RESOLVED, 'resolved'], [dismissEvent, ACTIONS.ADMIN_EVENT_DISMISSED, 'dismissed']]) {
    for (const from of ['open', 'acknowledged']) {
      const pool = makeEventStore();
      await recordEvent({ pool, now: () => T0, eventKey: `k:${to}:${from}`, type: 'sweep_warning', severity: 'info', title: 't', source: 'watchdog' });
      const id = pool.store[0].id;
      if (from === 'acknowledged') {
        await acknowledgeEvent({ pool, eventId: id, actorId: ADMIN, actorIsAdmin: true, now: () => T0 });
      }
      const event = await fn({ pool, eventId: id, actorId: ADMIN, actorIsAdmin: true, note: '已核对上游恢复', now: () => T1 });
      assert.equal(event.status, to);
      assert.equal(event.resolved_by, ADMIN);
      assert.equal(event.resolved_at, T1);
      assert.equal(event.resolution_note, '已核对上游恢复');
      const audit = pool.audits.find((a) => a.action === action);
      assert.ok(audit, `缺审计 ${action}`);
      assert.equal(audit.details.note, '已核对上游恢复');
    }
  }
});

test('终态处置必须带备注（§3.6 with a note）；缺失 ⇒ 400，且不写库不记账', async () => {
  const pool = makeEventStore();
  await recordEvent({ pool, now: () => T0, ...baseInput() });
  const id = pool.store[0].id;
  const before = pool.calls.length;
  await assert.rejects(resolveEvent({ pool, eventId: id, actorId: ADMIN, actorIsAdmin: true, now: () => T1 }),
    (err) => err.code === 'validation_failed' && err.details.field === 'note');
  await assert.rejects(dismissEvent({ pool, eventId: id, actorId: ADMIN, actorIsAdmin: true, note: '   ', now: () => T1 }),
    (err) => err.code === 'validation_failed' && err.details.field === 'note');
  assert.equal(pool.audits.length, 0);
  // 报错前只有只读的按 id 取行，零写腿（UPDATE/审计都不许碰）。
  assert.ok(!pool.calls.slice(before).some((c) => /UPDATE|INSERT/.test(c.sql)));
});

test('admin 闸与状态机：非 admin ⇒ 403；终态再处置 ⇒ 409；查无 ⇒ 404', async () => {
  const pool = makeEventStore();
  await recordEvent({ pool, now: () => T0, ...baseInput() });
  const id = pool.store[0].id;
  await assert.rejects(acknowledgeEvent({ pool, eventId: id, actorId: 'u2', actorIsAdmin: false }),
    (err) => err.code === 'insufficient_role' && err.httpStatus === 403);
  await resolveEvent({ pool, eventId: id, actorId: ADMIN, actorIsAdmin: true, note: 'ok', now: () => T1 });
  await assert.rejects(acknowledgeEvent({ pool, eventId: id, actorId: ADMIN, actorIsAdmin: true }),
    (err) => err.code === 'invalid_status' && err.httpStatus === 409 && err.details.status === 'resolved');
  await assert.rejects(resolveEvent({ pool, eventId: id, actorId: ADMIN, actorIsAdmin: true, note: 'again' }),
    (err) => err.code === 'invalid_status' && err.httpStatus === 409);
  await assert.rejects(dismissEvent({ pool, eventId: 'evt_missing000000000', actorId: ADMIN, actorIsAdmin: true, note: 'x' }),
    (err) => err.code === 'not_found' && err.httpStatus === 404);
});

test('decideEvent 动词映射显式（未知动作 ⇒ 400，不用模板拼动作名）', async () => {
  const pool = makeEventStore();
  await assert.rejects(decideEvent({ action: 'archive', pool, eventId: 'x', actorId: ADMIN, actorIsAdmin: true }),
    (err) => err.code === 'validation_failed' && err.details.field === 'action');
  assert.equal(pool.calls.length, 0);
});

// ── listEvents：过滤 / 页码式分页 / 读反记账 ───────────────────────────────────

test('listEvents：status 过滤 + §1.3 页码式分页形状', async () => {
  const pool = makeEventStore();
  for (let i = 0; i < 3; i += 1) {
    await recordEvent({ pool, now: () => new Date(T0.getTime() + i * 1000), eventKey: `k${i}`, type: 'no_submission', severity: 'warning', title: `t${i}`, source: 'watchdog' });
  }
  await acknowledgeEvent({ pool, eventId: pool.store[2].id, actorId: ADMIN, actorIsAdmin: true });
  const res = await listEvents({ pool, actorId: ADMIN, actorIsAdmin: true, status: 'open', page: '1', page_size: '2' });
  assert.equal(res.pagination.page, 1);
  assert.equal(res.pagination.page_size, 2);
  assert.equal(res.pagination.total, 2); // 第 3 条已 acknowledged
  assert.equal(res.pagination.total_pages, 1);
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].status, 'open');
  // 读反记账（not_required 但照 preview_ports 先例主动记一行）
  const listed = pool.audits.find((a) => a.action === ACTIONS.ADMIN_EVENTS_LISTED);
  assert.ok(listed);
  assert.equal(listed.details.item_count, 2);
  assert.equal(listed.details.status, 'open');
});

test('listEvents：非法过滤值 ⇒ 400 details.field（不静默忽略）；page_size 默认 10 / 上限 100', async () => {
  const pool = makeEventStore();
  await assert.rejects(listEvents({ pool, actorIsAdmin: true, status: 'pending' }),
    (err) => err.code === 'validation_failed' && err.details.field === 'status');
  await assert.rejects(listEvents({ pool, actorIsAdmin: true, severity: 'fatal' }),
    (err) => err.code === 'validation_failed' && err.details.field === 'severity');
  await assert.rejects(listEvents({ pool, actorIsAdmin: true, source: 'cron' }),
    (err) => err.code === 'validation_failed' && err.details.field === 'source');
  assert.equal(pool.calls.length, 0);
  const res = await listEvents({ pool, actorIsAdmin: true, page: '3', page_size: '999' });
  assert.equal(res.pagination.page, 3);
  assert.equal(res.pagination.page_size, 100);
  assert.equal(res.pagination.total_pages, 0);
  assert.equal(res.items.length, 0);
});

test('listEvents：读反记账失败被吞（台账不是事务参与者）', async () => {
  const pool = makeEventStore();
  const orig = pool.query;
  pool.query = async (sql, params) => {
    if (String(sql).includes('INSERT INTO audit_log')) throw new Error('audit down');
    return orig(sql, params);
  };
  const res = await listEvents({ pool, actorId: ADMIN, actorIsAdmin: true });
  assert.equal(res.pagination.total, 0);
});

test('listEvents 模块级 admin 闸（PR #1386 评审：口径不许只长在 http 外层）：非 admin ⇒ 403，报错前零 pool 调用', async () => {
  const pool = makeEventStore();
  await assert.rejects(listEvents({ pool, actorId: ADMIN, actorIsAdmin: false }),
    (err) => err.code === 'insufficient_role' && err.httpStatus === 403);
  await assert.rejects(listEvents({ pool }), // 缺省 actorIsAdmin=false ⇒ 同样拒（漏传不会默默放行）
    (err) => err.code === 'insufficient_role' && err.httpStatus === 403);
  assert.equal(pool.calls.length, 0);
});

test('处置并发落空：前置读后行被并发终态化 ⇒ UPDATE rowCount 0 ⇒ 409，审计不记（事务内拦，不留假账）', async () => {
  const pool = makeEventStore();
  await recordEvent({ pool, now: () => T0, ...baseInput() });
  const id = pool.store[0].id;
  const origConnect = pool.connect.bind(pool);
  pool.connect = async () => {
    const client = await origConnect();
    const q = client.query;
    client.query = async (sql, params) => {
      // 模拟竞态窗口：前置 SELECT 已过、UPDATE 抵达前，另一个 admin 已把该行 resolve。
      if (/UPDATE platform_events SET/.test(String(sql).replace(/\s+/g, ' '))) pool.store[0].status = 'resolved';
      return q(sql, params);
    };
    return client;
  };
  await assert.rejects(acknowledgeEvent({ pool, eventId: id, actorId: ADMIN, actorIsAdmin: true, now: () => T1 }),
    (err) => err.code === 'invalid_status' && err.httpStatus === 409 && err.details.expected_statuses.includes('open'));
  // 「处置落空但审计照记」被拦：审计一条不记，且 UPDATE 腿带了守卫谓词（状态守卫逐字钉）。
  assert.equal(pool.audits.length, 0);
  assert.ok(pool.calls.some((c) => /UPDATE platform_events SET.*WHERE id = \$1 AND status = ANY\(\$\d+\)/.test(c.sql)));
});
