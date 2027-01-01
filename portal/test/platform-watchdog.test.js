// 单测：确定性看门狗与 manager 升级面（#1244 切片 10，portal/src/platform-watchdog.js + platform-manager.js）。
// 纪律（AGENTS §4）：假 pool / 注入时钟 / 注入探针与 sleep，**零真库零网络**；期望全部钉字面量。
// 事件表腿复刻 `platform-events.test.js` 的 upsert 引擎（去重/occurrence 是执行出来的行为，不是断言的字符串）；
// 「只产事件不改业务状态」钉成**语句级事实**：整拍除 `INSERT INTO platform_events` 外不许出现任何写腿。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectJobTimeouts,
  detectDeadAgents,
  detectGiteaUnreachable,
  detectPrecheckFailures,
  detectSweepWarnings,
  detectNoSubmission,
  runWatchdogTick,
  startPlatformWatchdogLoop,
  PLATFORM_WATCHDOG_INTERVAL_MS,
  WATCHDOG_SCAN_LIMIT,
  WATCHDOG_LOOKBACK_MS,
} from '../src/platform-watchdog.js';
import {
  isPlatformManagerPrincipal,
  findPlatformManager,
  escalateUnresolvedEvents,
  MANAGER_ESCALATION_OCCURRENCE_THRESHOLD,
  PLATFORM_MANAGER_ROLE_NAME,
} from '../src/platform-manager.js';
import { HEARTBEAT_STALE_MS } from '../src/ops-view.js';
import { ACTIONS } from '../shared/audit-actions.js';

// ── 假件 ─────────────────────────────────────────────────────────────────────

const T0 = new Date('2026-03-01T00:00:00.000Z');
const T1 = new Date('2026-03-01T00:01:00.000Z');
const T2 = new Date('2026-03-01T00:02:00.000Z');
const T3 = new Date('2026-03-01T00:03:00.000Z');

function makeLog() {
  const lines = { log: [], warn: [], error: [], debug: [] };
  return {
    lines,
    log: (m) => lines.log.push(String(m)),
    warn: (m) => lines.warn.push(String(m)),
    error: (m) => lines.error.push(String(m)),
    debug: (m) => lines.debug.push(String(m)),
  };
}

/**
 * 看门狗假 pool：按 SQL 形状路由到注入的表夹具；`platform_events` 用与
 * `platform-events.test.js` 同语义的 upsert 引擎（部分唯一索引 = ON CONFLICT 目标）。
 * 所有语句进 `calls`（「只产事件」的审计面），`failOn` 让指定形状抛错（探测器隔离用例）。
 */
function makeWatchdogPool(tables = {}, initialEvents = []) {
  const store = initialEvents.map((row) => ({ ...row }));
  const calls = [];
  const writes = [];
  const failOn = new Set();
  const eventsUpsert = (params) => {
    const [id, eventKey, type, severity, title, body, detail, source, subjectType, subjectId, ts] = params;
    const existing = store.find((r) => r.event_key === eventKey && (r.status === 'open' || r.status === 'acknowledged'));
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
  };
  const escalationScan = (params) => {
    const [threshold, limit] = params;
    return store
      .filter((r) => r.status === 'open' && ['critical', 'warning'].includes(r.severity)
        && r.type !== 'manager_escalation' && Number(r.occurrence_count) >= Number(threshold))
      .slice(0, Number(limit));
  };
  const run = (sql, params = []) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    calls.push({ sql: flat, params });
    for (const shape of failOn) if (flat.includes(shape)) throw new Error(`boom:${shape}`);
    if (flat.includes('INSERT INTO platform_events')) { writes.push(flat); return eventsUpsert(params); }
    if (/^(UPDATE|DELETE)/i.test(flat)) writes.push(flat);
    if (flat.includes('INSERT INTO audit_log')) writes.push(flat);
    if (flat.includes('FROM run_queue q JOIN runs r')) {
      // detectJobTimeouts 拆两支后按真 SQL 谓词路由（同一条假表不会重复喂给两支）；同时镜像 LIMIT
      // （最后一个参数）——终态支的 LIMIT 是 scanLimit+1（截断探针，PR #1394 建议①），钉截断面要靠这里。
      const isExhausted = flat.includes("r.error ->> 'code' = 'max_attempts_exceeded'");
      const limit = Number(params.at(-1));
      const tOf = (v) => (v == null ? 0 : new Date(v).getTime());
      const src = isExhausted ? [...(tables.jobTimeoutsExhausted ?? [])].sort((a, b) => tOf(a.ended_at) - tOf(b.ended_at)) : (tables.jobTimeoutsLease ?? []);
      return { rows: Number.isFinite(limit) && limit > 0 ? src.slice(0, limit) : src };
    }
    // ⚠ 顺序敏感：findPlatformManager 的 EXISTS 子查询里也有 `FROM containers`，users/roles 必须先判。
    if (flat.includes('FROM users u JOIN roles r')) return { rows: tables.managerRow ? [tables.managerRow] : [] };
    if (flat.includes('FROM containers')) {
      // 按真 SQL 的谓词语义筛：心跳失联 AND 启动/行活动宽限已过（updated_at 不早于 cutoff ⇒ 还在宽限）。
      // 夹具缺省不带 updated_at ⇒ 视为 NULL（无宽限证据）⇒ 照常入选，与真库 NOT NULL 列的 IS NULL 保守口径一致。
      const cutoff = params[0] == null ? null : new Date(params[0]).getTime();
      const stale = (v) => v == null || new Date(v).getTime() < cutoff;
      return { rows: (tables.deadAgents ?? []).filter((r) => stale(r.last_heartbeat) && stale(r.updated_at)) };
    }
    if (flat.includes('FROM git_hosts')) return { rows: tables.giteaHosts ?? [] };
    if (flat.includes('FROM application_releases r JOIN run_queue q')) return { rows: tables.noSubmission ?? [] };
    if (flat.includes("FROM application_releases WHERE status = 'precheck_failed'")) return { rows: tables.precheckFailed ?? [] };
    if (flat.includes('FROM audit_log')) {
      // 镜像真 SQL 的 WHERE/ORDER/LIMIT：action = $1 AND ts >= $2 ORDER BY ts ASC LIMIT $3
      //（评审④ + PR #1394 建议⑤：假腿此前无视前两参 ⇒ 「传错 action / 传错窗口」测不红）。
      // 夹具不带 action 列 ⇒ 缺省视为本探测器的 action（这批夹具本就只喂 sweep）。
      const [action, tsFrom, limitRaw] = params;
      const limit = Number(limitRaw);
      const rows = (tables.sweepWarnings ?? [])
        .filter((r) => (r.action ?? ACTIONS.INTERNAL_PORT_SWEEP_WARNED) === action)
        .filter((r) => tsFrom == null || new Date(r.ts).getTime() >= new Date(tsFrom).getTime())
        .sort((a, b) => new Date(a.ts) - new Date(b.ts));
      return { rows: Number.isFinite(limit) && limit > 0 ? rows.slice(0, limit) : rows };
    }
    if (flat.includes('FROM platform_events')) return { rows: escalationScan(params) };
    return { rows: [], rowCount: 0 };
  };
  return {
    calls, writes, store, failOn,
    query: async (sql, params) => run(sql, params),
    connect: async () => ({ query: async (sql, params) => run(sql, params), release() {} }),
  };
}

/** 探测器夹具：每类一行「异常态」事实。 */
const allAbnormal = () => ({
  jobTimeoutsLease: [{
    run_id: 'run-1', attempts: 2, max_attempts: 3, lease_until: new Date(T0.getTime() - 60_000),
    queue_status: 'claimed', session_id: 'sess-1', run_status: 'running', error: null,
  }],
  jobTimeoutsExhausted: [],
  deadAgents: [{ id: 'c-1', fde_name: 'alice', container_name: 'fde-alice', last_heartbeat: new Date(T0.getTime() - 300_000) }],
  giteaHosts: [{ name: 'gitea-1', base_url: 'https://gitea.example.invalid', mode: 'minted', enabled: true }],
  precheckFailed: [{ id: 'rel-1', application_id: 'app-1', release_no: 3, precheck_attempts: 1, precheck_note: 'docs missing' }],
  sweepWarnings: [{ id: 77, target: 'fde:u1:43120', details: { fde: 'alice', port: 43120, reason: 'no_claim' }, ts: T0 }],
  noSubmission: [{ release_id: 'rel-2', application_id: 'app-2', precheck_run_id: 'run-9', run_status: 'failed', queue_status: 'done' }],
  managerRow: null,
});

/** 全正常态：每类返回空行。 */
const allNormal = {
  jobTimeoutsLease: [], jobTimeoutsExhausted: [],
  deadAgents: [], giteaHosts: [], precheckFailed: [], sweepWarnings: [], noSubmission: [], managerRow: null,
};

const giteaDown = async () => ({ reachable: false, checked_at: T0 });
const giteaUp = async () => ({ reachable: true, checked_at: T0 });
const giteaNull = async () => ({ reachable: null, checked_at: T0 });

const tickAll = (pool, { now = () => T0, giteaProbe = giteaUp, log = makeLog(), ...rest } = {}) =>
  runWatchdogTick({ pool, now, log, giteaProbe, ...rest });

const byKey = (pool, key) => pool.store.find((r) => r.event_key === key);

// ── 每类事件的触发条件 ─────────────────────────────────────────────────────────

test('job_timeout：租约过期事实产事件（event_key/severity/source/subject 钉字面量；谓词逐字照 reaper 口径）', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  const summary = await tickAll(pool);
  const row = byKey(pool, 'job_timeout:run-1:lease');
  assert.ok(row, 'job_timeout 事件未产出');
  assert.equal(row.type, 'job_timeout');
  assert.equal(row.severity, 'warning');
  assert.equal(row.source, 'watchdog');
  assert.equal(row.subject_type, 'run');
  assert.equal(row.subject_id, 'run-1');
  assert.equal(row.occurrence_count, 1);
  assert.equal(row.detail.attempts, 2);
  assert.equal(row.detail.lease_expired, true);
  assert.ok(summary.events.some((e) => e.type === 'job_timeout' && e.created === true));
  // 「照现有 lease/attempt 超时口径」钉死：候选谓词逐字同 internal.reapExpiredRuns（拆两支后各自成句）。
  const sqls = pool.calls.filter((c) => c.sql.includes('FROM run_queue q JOIN runs r')).map((c) => c.sql);
  assert.equal(sqls.length, 2, '评审 nit：两支各自一条查询（单查询共 LIMIT 会饿死租约支）');
  assert.ok(sqls.some((s) => s.includes("q.status = 'claimed' AND q.lease_until < now()")));
  assert.ok(sqls.some((s) => s.includes("r.error ->> 'code' = 'max_attempts_exceeded'") && s.includes('r.ended_at >= $1')));
});

test('agent_dead：running 容器心跳过期产 critical 事件；新鲜度阈值复用 ops-view 的同一把尺（参数钉死）', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  await tickAll(pool, { now: () => T0 });
  const row = byKey(pool, 'agent_dead:alice');
  assert.ok(row);
  assert.equal(row.severity, 'critical');
  assert.equal(row.source, 'watchdog');
  assert.equal(row.subject_type, 'container');
  assert.equal(row.subject_id, 'alice'); // 去重主体 = fde_name（跨重建稳定）
  assert.equal(row.detail.stale_after_ms, HEARTBEAT_STALE_MS);
  const call = pool.calls.find((c) => c.sql.includes('FROM containers'));
  assert.equal(new Date(call.params[0]).getTime(), T0.getTime() - HEARTBEAT_STALE_MS);
});

test('agent_dead 新鲜度可注入覆盖（heartbeatStaleMs 注入值同时进 SQL 参数与事件 detail）', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  await tickAll(pool, { now: () => T0, heartbeatStaleMs: 5000 });
  const call = pool.calls.find((c) => c.sql.includes('FROM containers'));
  assert.equal(new Date(call.params[0]).getTime(), T0.getTime() - 5000);
  assert.equal(byKey(pool, 'agent_dead:alice').detail.stale_after_ms, 5000);
});

test('agent_dead 启动宽限（评审②）：刚置 running 且尚无心跳（updated_at 在宽限内）⇒ 不产事件', async () => {
  // provisioner 把 status 置 running（刷 updated_at）到首次心跳之间，last_heartbeat IS NULL 不是失联证据。
  const pool = makeWatchdogPool({ ...allNormal, deadAgents: [
    { id: 'c-2', fde_name: 'newbie', container_name: 'fde-newbie', last_heartbeat: null, updated_at: new Date(T0.getTime() - 10_000) },
  ] });
  await tickAll(pool, { now: () => T0 });
  assert.equal(byKey(pool, 'agent_dead:newbie'), undefined, '刚 running 且无心跳不得被当失联');
  assert.equal(pool.store.filter((r) => r.type === 'agent_dead').length, 0);
});

test('agent_dead 超宽限仍无心跳 ⇒ 产事件；宽限用同一把 cutoff（$1）判 updated_at，不新造阈值', async () => {
  const pool = makeWatchdogPool({ ...allNormal, deadAgents: [
    { id: 'c-3', fde_name: 'ghost', container_name: 'fde-ghost', last_heartbeat: null, updated_at: new Date(T0.getTime() - HEARTBEAT_STALE_MS - 1) },
    { id: 'c-4', fde_name: 'nullupd', container_name: 'fde-nullupd', last_heartbeat: null, updated_at: null }, // 无宽限证据 ⇒ 保守照常产
  ] });
  await tickAll(pool, { now: () => T0 });
  const ghost = byKey(pool, 'agent_dead:ghost');
  assert.ok(ghost, '超宽限仍无心跳必须产事件');
  assert.equal(ghost.detail.last_heartbeat, null);
  assert.ok(byKey(pool, 'agent_dead:nullupd'), 'updated_at IS NULL ⇒ 保守回落产事件');
  const call = pool.calls.find((c) => c.sql.includes('FROM containers'));
  assert.ok(call.sql.includes('AND (updated_at IS NULL OR updated_at < $1)'), '宽限谓词必须复用同一个 $1 cutoff');
  assert.equal(call.params.length, 2, '参数面仍是 [cutoff, limit]：没有第二个阈值参数');
  assert.equal(new Date(call.params[0]).getTime(), T0.getTime() - HEARTBEAT_STALE_MS);
});

test('gitea_unreachable：探针判不可达 ⇒ critical 事件 + §8.4 显著告警日志（log.error）', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  const log = makeLog();
  await tickAll(pool, { giteaProbe: giteaDown, log });
  const row = byKey(pool, 'gitea_unreachable:gitea-1');
  assert.ok(row);
  assert.equal(row.severity, 'critical');
  assert.equal(row.source, 'watchdog');
  assert.equal(row.subject_type, 'git_host');
  assert.equal(row.subject_id, 'gitea-1');
  assert.ok(log.lines.error.some((m) => m.includes('Gitea host gitea-1 不可达') && m.includes('fail-closed')), '缺显著告警');
});

test('gitea 探针可达/无结论 ⇒ 不产事件；探针抛错 ⇒ 本拍无结论（不假阳、不外抛、其余探测器照常）', async () => {
  for (const probe of [giteaUp, giteaNull]) {
    const pool = makeWatchdogPool(allAbnormal());
    const summary = await tickAll(pool, { giteaProbe: probe });
    assert.equal(byKey(pool, 'gitea_unreachable:gitea-1'), undefined);
    assert.ok(summary.events.some((e) => e.type === 'job_timeout')); // 其余探测器不受影响
  }
  const pool = makeWatchdogPool(allAbnormal());
  const log = makeLog();
  const summary = await tickAll(pool, { giteaProbe: async () => { throw new Error('probe down'); }, log });
  assert.equal(byKey(pool, 'gitea_unreachable:gitea-1'), undefined);
  assert.ok(log.lines.warn.some((m) => m.includes('gitea 探针异常')));
  assert.ok(summary.events.some((e) => e.type === 'agent_dead'));
});

test('gitea 探针未注入 ⇒ 如实跳过（skipped 理由进摘要，不编可达性）', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  const summary = await runWatchdogTick({ pool, now: () => T0, log: makeLog() });
  assert.equal(byKey(pool, 'gitea_unreachable:gitea-1'), undefined);
  assert.match(summary.skipped.gitea_unreachable, /探针未注入/);
});

test('precheck_failed：从 application_releases 真实表产出（subject=application_release，note 进 detail）', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  await tickAll(pool);
  const row = byKey(pool, 'precheck_failed:rel-1');
  assert.ok(row);
  assert.equal(row.type, 'precheck_failed');
  assert.equal(row.severity, 'warning');
  assert.equal(row.source, 'watchdog');
  assert.equal(row.subject_type, 'application_release');
  assert.equal(row.subject_id, 'rel-1');
  assert.equal(row.detail.precheck_note, 'docs missing');
  assert.equal(row.detail.release_no, 3);
});

test('sweep_warning：从 audit_log 的 internal.port_sweep_warned 产出；event_key 带审计行 id（跨拍稳定去重）', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  await tickAll(pool, { now: () => T0 });
  const row = byKey(pool, 'sweep_warning:77');
  assert.ok(row);
  assert.equal(row.type, 'sweep_warning');
  assert.equal(row.severity, 'warning');
  assert.equal(row.source, 'watchdog');
  assert.equal(row.subject_id, 'alice');
  assert.equal(row.detail.port, 43120);
  assert.equal(row.detail.reason, 'no_claim');
  const call = pool.calls.find((c) => c.sql.includes('FROM audit_log'));
  assert.equal(call.params[0], ACTIONS.INTERNAL_PORT_SWEEP_WARNED);
  assert.equal(new Date(call.params[1]).getTime(), T0.getTime() - WATCHDOG_LOOKBACK_MS); // 回看窗口 = 扫描范围，不是阈值
  assert.ok(call.sql.includes('ORDER BY ts ASC'), '评审④：DESC+LIMIT 会静默漏窗内更老的审计行');
});

test('sweep_warning 窗口截断（评审④）：ASC 先转最老的；LIMIT+1 探针命中 ⇒ warn + 只转最老的 scanLimit 条', async () => {
  const rows = (n) => Array.from({ length: n }, (_, i) => ({
    id: 100 + i, target: `fde:u${i}:1`, details: {}, ts: new Date(T0.getTime() - (n - i) * 60_000), // id 越大越新
  }));
  const pool = makeWatchdogPool({ sweepWarnings: rows(4) });
  const log = makeLog();
  const events = await detectSweepWarnings({ pool, now: () => T0, log, scanLimit: 3 });
  assert.equal(events.length, 3);
  assert.deepEqual(events.map((e) => e.event_key), ['sweep_warning:100', 'sweep_warning:101', 'sweep_warning:102'], '先转最老的（ASC）');
  assert.equal(byKey(pool, 'sweep_warning:103'), undefined, '探针行不进台账');
  assert.ok(log.lines.warn.some((m) => m.includes('超扫描上限')), '截断必须可观测，不静默');
  // 未超限时不报截断。
  const ok = makeWatchdogPool({ sweepWarnings: rows(2) });
  const okLog = makeLog();
  await detectSweepWarnings({ pool: ok, now: () => T0, log: okLog, scanLimit: 3 });
  assert.equal(okLog.lines.warn.filter((m) => m.includes('超扫描上限')).length, 0);
});

test('no_submission：预检 run 已终态但发布单仍 pending_precheck ⇒ 产事件（谓词全在已落地表；precheck_run_id 未接线时自然零产出）', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  await tickAll(pool);
  const row = byKey(pool, 'no_submission:rel-2');
  assert.ok(row);
  assert.equal(row.type, 'no_submission');
  assert.equal(row.severity, 'warning');
  assert.equal(row.source, 'watchdog');
  assert.equal(row.subject_type, 'application_release');
  assert.equal(row.detail.run_status, 'failed');
  // 未接线（precheck_run_id 恒 NULL ⇒ 查询自然空）形态：不产事件也不报错。
  const empty = makeWatchdogPool({ ...allAbnormal(), noSubmission: [] });
  await tickAll(empty);
  assert.equal(byKey(empty, 'no_submission:rel-2'), undefined);
});

test('未落地台账的类型如实跳过：reviewer_queue_stalled / checklist_failed 有理由、零事件、零查询', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  const summary = await tickAll(pool);
  assert.match(summary.skipped.reviewer_queue_stalled, /台账未落地/);
  assert.match(summary.skipped.checklist_failed, /checklist_evaluations/);
  assert.equal(byKey(pool, 'reviewer_queue_stalled:reviewer'), undefined);
  assert.equal(byKey(pool, 'checklist_failed:c1'), undefined);
  assert.ok(!pool.calls.some((c) => c.sql.includes('checklist_evaluations')));
});

// ── 正常态、去重、occurrence 递增、升级面 ─────────────────────────────────────

test('正常态（每类事实都不异常）⇒ 一条事件都不产', async () => {
  const pool = makeWatchdogPool(allNormal);
  const summary = await tickAll(pool);
  assert.equal(summary.events.length, 0);
  assert.equal(pool.writes.length, 0);
  assert.deepEqual(summary.errors, {});
});

test('event_key 去重 + occurrence_count 递增：三拍同事实 = 一行三见，first_seen 不动', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  await tickAll(pool, { now: () => T0 });
  await tickAll(pool, { now: () => T1 });
  await tickAll(pool, { now: () => T2 });
  const row = byKey(pool, 'job_timeout:run-1:lease');
  assert.equal(pool.store.filter((r) => r.event_key === 'job_timeout:run-1:lease').length, 1);
  assert.equal(row.occurrence_count, 3);
  assert.equal(row.first_seen_at, T0);
  assert.equal(row.last_seen_at, T2);
});

test('manager 升级面：未解决（occurrence ≥ 阈值）的开放事件升成 manager_escalation（source=watchdog 的确定性腿）', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  // 前几拍累积 occurrence 到阈值（缺省 3）；升级事件自身不再自我升级（type 过滤）。
  for (const ts of [T0, T1, T2, T3]) await tickAll(pool, { now: () => ts });
  assert.equal(MANAGER_ESCALATION_OCCURRENCE_THRESHOLD, 3);
  const src = byKey(pool, 'job_timeout:run-1:lease');
  assert.ok(src.occurrence_count >= 3);
  const esc = byKey(pool, `manager_escalation:${src.id}`);
  assert.ok(esc, '升级事件未产出');
  assert.equal(esc.type, 'manager_escalation');
  assert.equal(esc.severity, 'critical');
  assert.equal(esc.source, 'watchdog');
  assert.equal(esc.subject_type, 'platform_event');
  assert.equal(esc.subject_id, src.id);
  assert.equal(esc.detail.escalated_event_key, 'job_timeout:run-1:lease');
  // 第四拍：同键升级走 upsert（occurrence+1，不重复开行）。
  await tickAll(pool, { now: () => T3 });
  assert.equal(pool.store.filter((r) => r.event_key === `manager_escalation:${src.id}`).length, 1);
  assert.ok(esc.occurrence_count >= 2);
});

test('escalateUnresolvedEvents 单独可注入：acknowledged/info/manager_escalation 自身/低于阈值都不升', async () => {
  const mk = (over) => ({
    id: 'evt_src00000000000a', event_key: 'k', type: 'job_timeout', severity: 'warning', status: 'open',
    occurrence_count: 5, first_seen_at: T0, last_seen_at: T0, ...over,
  });
  for (const over of [
    { status: 'acknowledged' }, { severity: 'info' }, { type: 'manager_escalation' }, { occurrence_count: 2 },
  ]) {
    const pool = makeWatchdogPool({}, [mk(over)]);
    const r = await escalateUnresolvedEvents({ pool, now: () => T0, log: makeLog() });
    assert.equal(r.escalated.length, 0, `不该升级：${JSON.stringify(over)}`);
    assert.equal(r.scanned, 0);
  }
  const pool = makeWatchdogPool({}, [mk()]);
  const r = await escalateUnresolvedEvents({ pool, now: () => T0, log: makeLog(), source: 'manager_agent' });
  assert.equal(r.escalated.length, 1);
  assert.equal(pool.store.filter((x) => x.type === 'manager_escalation').length, 1);
  assert.equal(pool.store.find((x) => x.type === 'manager_escalation').source, 'manager_agent');
});

test('escalate 单条写失败只计数不抛（best-effort，其余照常）', async () => {
  const pool = makeWatchdogPool({}, [{
    id: 'evt_src00000000000a', event_key: 'k', type: 'job_timeout', severity: 'warning', status: 'open',
    occurrence_count: 9, first_seen_at: T0, last_seen_at: T0,
  }]);
  let threw = false;
  const orig = pool.query.bind(pool);
  pool.query = async (sql, params) => {
    if (!threw && String(sql).includes('INSERT INTO platform_events')) { threw = true; throw new Error('db hiccup'); }
    return orig(sql, params);
  };
  const log = makeLog();
  const r = await escalateUnresolvedEvents({ pool, now: () => T0, log });
  assert.equal(r.failed, 1);
  assert.ok(log.lines.warn.some((m) => m.includes('升级事件写入失败')));
});

// ── manager 身份数据面判据（§3.5：service + 无容器 + platform_manager 角色）────

test('isPlatformManagerPrincipal：五条全真才算（service/角色/无 fde_name/无容器/active），逐条翻假逐条拒', () => {
  const good = {
    account_type: 'service', role_name: PLATFORM_MANAGER_ROLE_NAME, fde_name: null, has_container: false, status: 'active',
  };
  assert.equal(isPlatformManagerPrincipal(good), true);
  assert.equal(isPlatformManagerPrincipal({ ...good, account_type: 'human' }), false);
  assert.equal(isPlatformManagerPrincipal({ ...good, role_name: 'reviewer' }), false);
  assert.equal(isPlatformManagerPrincipal({ ...good, fde_name: 'mgr' }), false);
  assert.equal(isPlatformManagerPrincipal({ ...good, has_container: true }), false);
  assert.equal(isPlatformManagerPrincipal({ ...good, status: 'disabled' }), false);
  assert.equal(isPlatformManagerPrincipal(null), false);
});

test('findPlatformManager：命中返回行；无身份行（角色/账号未建）如实 null；查询按角色名 + service 过滤', async () => {
  const good = {
    id: 'u-mgr', login: 'manager', account_type: 'service', status: 'active', fde_name: null,
    role_name: PLATFORM_MANAGER_ROLE_NAME, has_container: false,
  };
  const pool = makeWatchdogPool({ managerRow: good });
  const found = await findPlatformManager({ pool });
  assert.equal(found.id, 'u-mgr');
  const call = pool.calls.find((c) => c.sql.includes('FROM users u JOIN roles r'));
  assert.deepEqual(call.params, [PLATFORM_MANAGER_ROLE_NAME]);
  assert.ok(call.sql.includes("u.account_type = 'service'"));
  const absent = makeWatchdogPool({ managerRow: null });
  assert.equal(await findPlatformManager({ pool: absent }), null);
});

test('runWatchdogTick 摘要带 manager 在场事实（present 与否都如实；present 时确定性升级腿也照跑）', async () => {
  const pool = makeWatchdogPool({ ...allAbnormal(), managerRow: {
    id: 'u-mgr', login: 'manager', account_type: 'service', status: 'active', fde_name: null,
    role_name: PLATFORM_MANAGER_ROLE_NAME, has_container: false,
  } });
  const summary = await tickAll(pool);
  assert.deepEqual(summary.manager, { present: true });
  // manager 在场不代表 LLM worker 在线（本切片未接）——升级由确定性腿兜，事件照常产。
  assert.ok(byKey(pool, 'job_timeout:run-1:lease'));
});

// ── 只产事件、不改业务状态（语句级事实）─────────────────────────────────────────

test('只产事件不改业务状态：全异常一拍内除 platform_events INSERT 外零写腿（无 UPDATE/DELETE/audit_log 写）', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  await tickAll(pool, { giteaProbe: giteaDown });
  assert.ok(pool.writes.length > 0, '本拍应有事件写腿');
  assert.ok(pool.writes.every((sql) => sql.startsWith('INSERT INTO platform_events')),
    `出现非事件写腿：${pool.writes.filter((s) => !s.startsWith('INSERT INTO platform_events'))}`);
  // 业务表只被 SELECT。
  for (const frag of ['FROM run_queue', 'FROM containers', 'FROM application_releases', 'FROM audit_log']) {
    const hit = pool.calls.find((c) => c.sql.includes(frag));
    if (hit) assert.ok(/^(SELECT|WITH)/.test(hit.sql), `${frag} 不是只读`);
  }
});

// ── 错误隔离：单探测器打库失败不拖垮其余、不外抛 ──────────────────────────────

test('探测器隔离：agent_dead 打库失败 ⇒ 该计入 errors，其余照常产出，tick 不 reject', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  pool.failOn.add('FROM containers');
  const log = makeLog();
  const summary = await tickAll(pool, { log });
  assert.match(summary.errors.agent_dead, /boom/);
  assert.ok(byKey(pool, 'job_timeout:run-1:lease'), '其余探测器必须照常');
  assert.ok(byKey(pool, 'precheck_failed:rel-1'));
  assert.ok(log.lines.warn.some((m) => m.includes('探测器 agent_dead 异常')));
});

test('manager 升级面失败被隔离（errors.manager，tick 仍 resolve）', async () => {
  const pool = makeWatchdogPool(allAbnormal());
  pool.failOn.add('FROM platform_events'); // 升级扫描腿炸
  const summary = await tickAll(pool, { log: makeLog() });
  assert.match(summary.errors.manager, /boom/);
  assert.ok(byKey(pool, 'job_timeout:run-1:lease'));
});

// ── 循环：不外抛、可停、可注入节拍 ─────────────────────────────────────────────

test('startPlatformWatchdogLoop：注入 sleep 逐拍驱动；全库报错也不外抛；stop 后 done 收束', async () => {
  const pool = makeWatchdogPool(allNormal);
  pool.failOn.add('FROM run_queue'); // 让 job_timeout 探测器全拍报错（errors 有值）
  pool.failOn.add('FROM containers');
  pool.failOn.add('FROM git_hosts');
  pool.failOn.add('FROM application_releases');
  pool.failOn.add('FROM audit_log');
  pool.failOn.add('FROM platform_events');
  pool.failOn.add('FROM users');
  const log = makeLog();
  let slept = 0;
  let stopRef = null;
  const sleep = async (ms, signal) => {
    slept += 1;
    assert.equal(ms, PLATFORM_WATCHDOG_INTERVAL_MS, '缺省节拍必须用导出的常量值');
    if (slept >= 2) stopRef.stop(); // 第二拍前 stop ⇒ sleep 返回 false ⇒ 循环退出
    return signal ? !signal.aborted : true;
  };
  const loop = startPlatformWatchdogLoop(pool, {}, { log, sleep, now: () => T0 });
  stopRef = loop;
  await loop.done; // 不外抛：这一句能过就是过
  assert.equal(slept, 2);
  assert.ok(log.lines.warn.some((m) => m.includes('探测器')), '报错拍必须留下 warn 痕迹');
});

test('循环句柄形状：stop/done/settled/tick 齐备；手动 tick 走同一实现；缺省节拍常量钉死', async () => {
  assert.equal(PLATFORM_WATCHDOG_INTERVAL_MS, 60_000);
  assert.equal(WATCHDOG_SCAN_LIMIT, 50);
  const pool = makeWatchdogPool(allAbnormal());
  const loop = startPlatformWatchdogLoop(pool, {}, { sleep: async () => false, now: () => T0 });
  assert.equal(typeof loop.stop, 'function');
  assert.equal(typeof loop.tick, 'function');
  assert.ok(loop.done instanceof Promise && loop.settled instanceof Promise);
  await loop.settled; // sleep 立即 false ⇒ 循环自然收束（首拍已跑过）
  assert.ok(byKey(pool, 'job_timeout:run-1:lease'), '启动即跑一拍（既有循环惯例）');
  const s2 = await loop.tick();
  assert.equal(byKey(pool, 'job_timeout:run-1:lease').occurrence_count, 2, '手动 tick 与自动拍同实现');
  assert.ok(s2.events.length >= 1);
});

// ── 单探测器直调（参数面兜底）───────────────────────────────────────────────────

test('detectSweepWarnings：details 为 JSON 字符串也接得住；解析失败回落空对象不炸', async () => {
  const pool = makeWatchdogPool({ sweepWarnings: [
    { id: 91, target: 'fde:u2:1', details: JSON.stringify({ fde: 'bob', port: 1, reason: 'loopback_exempt' }), ts: T0 },
    { id: 92, target: 'fde:u3:2', details: 'not-json', ts: T0 },
  ] });
  await detectSweepWarnings({ pool, now: () => T0, log: makeLog() });
  assert.equal(byKey(pool, 'sweep_warning:91').subject_id, 'bob');
  assert.equal(byKey(pool, 'sweep_warning:92').subject_id, 'fde:u3:2'); // details 坏 ⇒ target 兜底
});

test('detectPrecheckFailures/detectNoSubmission/detectDeadAgents 的扫描上限进 SQL 参数', async () => {
  const pool = makeWatchdogPool(allNormal);
  await detectPrecheckFailures({ pool, now: () => T0, log: makeLog(), scanLimit: 7 });
  await detectNoSubmission({ pool, now: () => T0, log: makeLog(), scanLimit: 8 });
  await detectDeadAgents({ pool, now: () => T0, log: makeLog(), scanLimit: 9 });
  assert.equal(pool.calls.find((c) => c.sql.includes("'precheck_failed'")).params.at(-1), 7);
  assert.equal(pool.calls.find((c) => c.sql.includes('JOIN run_queue q ON q.run_id = r.precheck_run_id')).params.at(-1), 8);
  assert.equal(pool.calls.find((c) => c.sql.includes('FROM containers')).params.at(-1), 9);
});

test('detectJobTimeouts：attempts 耗尽支路的 detail 记 error_code 且 lease_expired=false；event_key 带 :exhausted 维度', async () => {
  const pool = makeWatchdogPool({ jobTimeoutsExhausted: [{
    run_id: 'run-2', attempts: 3, max_attempts: 3, lease_until: null,
    queue_status: 'done', session_id: 'sess-2', run_status: 'failed', error: { code: 'max_attempts_exceeded' },
  }] });
  await detectJobTimeouts({ pool, now: () => T0, log: makeLog() });
  const row = byKey(pool, 'job_timeout:run-2:exhausted');
  assert.equal(row.detail.lease_expired, false);
  assert.equal(row.detail.error_code, 'max_attempts_exceeded');
  assert.match(row.title, /重试耗尽终态失败/);
});

test('job_timeout 两支不串键（评审③）：同一 run 租约过期与耗尽终态各自成行，台账文案不互盖', async () => {
  // 旧形状同键 upsert 只刷 last_seen/occurrence、不刷 title/body ⇒ 后到的事实停在旧文案。
  const pool = makeWatchdogPool({
    jobTimeoutsLease: [{
      run_id: 'run-9', attempts: 1, max_attempts: 3, lease_until: new Date(T0.getTime() - 60_000),
      queue_status: 'claimed', session_id: 'sess-9', run_status: 'running', error: null,
    }],
    jobTimeoutsExhausted: [{
      run_id: 'run-9', attempts: 3, max_attempts: 3, lease_until: null,
      queue_status: 'done', session_id: 'sess-9', run_status: 'failed', error: { code: 'max_attempts_exceeded' },
    }],
  });
  await detectJobTimeouts({ pool, now: () => T0, log: makeLog() });
  const lease = byKey(pool, 'job_timeout:run-9:lease');
  const exhausted = byKey(pool, 'job_timeout:run-9:exhausted');
  assert.ok(lease && exhausted, '两支事实必须各自成行');
  assert.match(lease.title, /租约超时/);
  assert.match(exhausted.title, /重试耗尽终态失败/);
  assert.equal(lease.detail.lease_expired, true);
  assert.equal(exhausted.detail.error_code, 'max_attempts_exceeded');
});

test('job_timeout 不饿死（评审 nit）：租约支排序不再共用 ended_at DESC NULLS LAST，两支各带自己的 LIMIT 参数', async () => {
  const pool = makeWatchdogPool({
    jobTimeoutsLease: [{ run_id: 'run-1', attempts: 1, max_attempts: 2, lease_until: new Date(T0.getTime() - 60_000), queue_status: 'claimed', session_id: null, run_status: 'running', error: null }],
    jobTimeoutsExhausted: [],
  });
  await detectJobTimeouts({ pool, now: () => T0, log: makeLog(), scanLimit: 13 });
  const calls = pool.calls.filter((c) => c.sql.includes('FROM run_queue q JOIN runs r'));
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.ok(!c.sql.includes('NULLS LAST'), '共用 LIMIT 的 NULLS LAST 排序会饿死 ended_at 恒 NULL 的租约行');
  }
  const leaseCall = calls.find((c) => c.sql.includes("q.status = 'claimed'"));
  const exhCall = calls.find((c) => c.sql.includes("q.status = 'done'"));
  // 参数面整支钉死（PR #1394 建议④：只断言 at(-1) 会漏「混进多余参数」或「终态支探针被拆」）：
  // 租约支无回看窗 ⇒ 参数恰好只有 [scanLimit]；终态支是 [cutoff, scanLimit+1]（+1 = 截断探针）。
  assert.deepEqual(leaseCall.params, [13]);
  assert.equal(new Date(exhCall.params[0]).getTime(), T0.getTime() - WATCHDOG_LOOKBACK_MS, '终态支首参是回看窗起点');
  assert.equal(exhCall.params.at(-1), 14, '终态支 LIMIT = scanLimit+1（截断探针行）');
  assert.equal(exhCall.params.length, 2);
  assert.ok(/ORDER BY q\.lease_until ASC/.test(leaseCall.sql), '租约支从最早过期的吃起（不被 LIMIT 挤尾）');
  assert.ok(/ORDER BY r\.ended_at ASC/.test(exhCall.sql), '终态支从窗内最老吃起，不被 LIMIT 静默挤掉');
});

test('job_timeout 终态支截断探针（PR #1394 建议①，同 sweep 口径）：LIMIT+1 命中 ⇒ log.warn + 只转最老的 scanLimit 条；租约支不带探针', async () => {
  const rows = (n) => Array.from({ length: n }, (_, i) => ({
    run_id: `run-x${i}`, attempts: 3, max_attempts: 3, lease_until: null,
    queue_status: 'done', session_id: null, run_status: 'failed',
    error: { code: 'max_attempts_exceeded' }, ended_at: new Date(T0.getTime() - (n - i) * 60_000), // 越大越新
  }));
  const pool = makeWatchdogPool({ jobTimeoutsExhausted: rows(4) });
  const log = makeLog();
  const events = await detectJobTimeouts({ pool, now: () => T0, log, scanLimit: 2 });
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((e) => e.event_key), ['job_timeout:run-x0:exhausted', 'job_timeout:run-x1:exhausted'], '先转最老的（ASC）');
  assert.equal(byKey(pool, 'job_timeout:run-x2:exhausted'), undefined, '探针行（第 3 条）只报截断，不进台账');
  assert.ok(log.lines.warn.some((m) => m.includes('job_timeout') && m.includes('超扫描上限')), '截断必须可观测，不静默');
  // 未超限（LIMIT+1 未命中）不报。
  const okPool = makeWatchdogPool({ jobTimeoutsExhausted: rows(2) });
  const okLog = makeLog();
  await detectJobTimeouts({ pool: okPool, now: () => T0, log: okLog, scanLimit: 2 });
  assert.equal(okLog.lines.warn.filter((m) => m.includes('超扫描上限')).length, 0, '未超限不得误报截断');
  // 租约支是当下事实、无回看窗 ⇒ 截断只延迟不丢事实，不带 +1 探针（参数面钉住这个不对称）。
  const leasePool = makeWatchdogPool({ jobTimeoutsLease: [{
    run_id: 'run-l', attempts: 1, max_attempts: 3, lease_until: new Date(T0.getTime() - 60_000),
    queue_status: 'claimed', session_id: null, run_status: 'running', error: null,
  }] });
  await detectJobTimeouts({ pool: leasePool, now: () => T0, log: makeLog(), scanLimit: 5 });
  assert.deepEqual(leasePool.calls.find((c) => c.sql.includes("q.status = 'claimed'")).params, [5], '租约支 LIMIT 就是 scanLimit，不加探针');
});

test('WATCHDOG_EVENT_TYPES 与 §3.6 举例类型逐字对表（§3.6 加 manager_escalation 由 platform-manager 产出）', async () => {
  const { WATCHDOG_EVENT_TYPES } = await import('../src/platform-watchdog.js');
  assert.deepEqual([...WATCHDOG_EVENT_TYPES].sort(), [
    'agent_dead', 'checklist_failed', 'gitea_unreachable', 'job_timeout',
    'no_submission', 'precheck_failed', 'reviewer_queue_stalled', 'sweep_warning',
  ].sort());
  assert.ok(WATCHDOG_LOOKBACK_MS === 24 * 3600_000);
});
