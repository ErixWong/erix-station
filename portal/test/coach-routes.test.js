import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import { FakePool } from './fake-pool.js';
import { fetchCoachDto } from '../src/sessions.js';

const SESSION = '11111111-1111-4111-8111-111111111111';
const USER = { id: '22222222-2222-4222-8222-222222222222', login: 'alice', passwordHash: 'p', status: 'active' };
const OTHER = '33333333-3333-4333-8333-333333333333';
const TOKEN = 'tok-coach-test';

// 与迁移 0051 + 循环写入形状一致的完整 coach 行（含派生查询别名 last_run_ended_at）。
// 默认是「有行但关」的形状；各用例按需覆盖，时间一律相对当前时刻（间隔量级远大于运行漂移）。
function mkCoach(o = {}) {
  return {
    enabled: false, interval_ms: 1200000, nudge_count: 0, fail_count: 0,
    checked_at: null, ticked_at: null, nudged_at: null, judging_at: null,
    last_verdict: null, last_advice: null, last_error: null, disabled_reason: null,
    last_run_ended_at: null, ...o,
  };
}

// 覆盖会话查询与 coach 读写；登录会话（web sessions）与其余语句原样落基类 fake。
// 拦截顺序（归一化 SQL 子串）：单会话候选 → fetchCoachDto → 写（INSERT/UPDATE）→ 写侧终态 run → 会话 → 其余空集 → super。
class CoachTestPool extends FakePool {
  constructor({ ownerId = USER.id, sessionMissing = false, coachRow = null } = {}) {
    super({ users: [USER] });
    // 预置登录会话（照 session-ai-title.test.js）：cookie token 走 hashToken 匹配。
    this.sessions.push({
      id: 'ls1', user_id: USER.id, token_hash: auth.hashToken(TOKEN),
      created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000), last_seen_at: new Date(), revoked_at: null,
    });
    this.sessionId = SESSION;
    this.sessionRow = sessionMissing
      ? null
      : {
        id: SESSION, user_id: ownerId, project_id: null, cwd: null, title: 'Chat',
        title_source: 'manual', model: 'sonnet', status: 'active', last_seq: 3, origin: 'human',
      };
    this.coachRow = coachRow;
  }

  // 单会话候选：闸门全过（其余闸门仍由 runCoachForSession 逐字执行，fake 只供行）。
  #candidate() {
    const c = this.coachRow;
    if (!c) return null;
    return {
      session_id: SESSION, enabled: c.enabled, user_id: USER.id,
      ended_at: c.last_run_ended_at, judging_at: c.judging_at,
      has_active_run: false, has_queued_input: false, has_container: true,
      session_active: true, user_active: true, is_human_session: true,
    };
  }

  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ');
    // 单会话候选（coach-routes.runCoachForSession）
    if (s.includes('has_active_run')) {
      const cand = this.#candidate();
      return { rows: cand ? [cand] : [] };
    }
    // fetchCoachDto（三处共用；含派生列 last_run_ended_at）
    if (s.includes('last_run_ended_at')) {
      return { rows: this.coachRow ? [this.coachRow] : [] };
    }
    // enabled 首次开启 / 重新武装（enabled=true）：复位 nudge_count，保留 nudged_day_count
    if (s.includes('INSERT INTO session_coach') && s.includes('disabled_reason = NULL')) {
      const interval = params[1] ?? this.coachRow?.interval_ms ?? 1200000;
      this.lastEnableSql = s;
      // 镜像实现：enabled=true 时连心跳一起归到现在（issue #1157，PUT 的响应体不再报 degraded）
      this.coachRow = { ...(this.coachRow ?? mkCoach()), enabled: true, disabled_reason: null, nudge_count: 0, interval_ms: interval, ticked_at: new Date() };
      return { rows: [this.coachRow], rowCount: 1 };
    }
    // enabled=false：关并 user_off，复位 nudge_count
    if (s.includes('INSERT INTO session_coach')) {
      const interval = params[1] ?? this.coachRow?.interval_ms ?? 1200000;
      this.coachRow = { ...(this.coachRow ?? mkCoach()), enabled: false, disabled_reason: 'user_off', nudge_count: 0, interval_ms: interval };
      return { rows: [this.coachRow], rowCount: 1 };
    }
    // interval_ms 单写：只动这一列
    if (s.includes('UPDATE session_coach SET interval_ms')) {
      if (!this.coachRow) return { rows: [], rowCount: 0 };
      this.coachRow = { ...this.coachRow, interval_ms: params[1] };
      return { rows: [this.coachRow], rowCount: 1 };
    }
    // 写后读 next_check_at 的终态 run（无 run ⇒ null）
    if (s.includes('SELECT ended_at FROM runs')) {
      return { rows: [] };
    }
    if (s.includes('FROM chat_sessions s')) {
      return { rows: this.sessionRow ? [this.sessionRow] : [] };
    }
    if (/\bFROM (messages|queued_inputs|transcript_rounds|run_events|runs)\b/.test(s)) {
      return { rows: [] };
    }
    return super.query(sql, params);
  }
}

async function start(pool) {
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 1000, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 1000, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, perTokenMaxFailures: 1000, maxEntries: 10000 },
    kdfConcurrency: 2,
    kdfQueueLimit: 100,
    kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128,
    maxPasswordLength: 256,
  };
  const server = await createServer({ pool, config, log: { info() {}, warn() {}, error() {} } });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        server,
        base,
        headers: { cookie: `${config.cookie.name}=${TOKEN}`, Origin: base },
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// GET /api/sessions/:id 的 session.coach 与 §3 同形：逐键齐全、无多余键。
function assertCoachShape(coach) {
  assert.deepEqual(
    Object.keys(coach).sort(),
    ['checked_at', 'disabled_reason', 'enabled', 'interval_ms', 'last_advice', 'last_error', 'last_verdict',
      'next_check_at', 'nudge_count', 'state', 'ticked_at', 'nudged_at'].sort(),
  );
  assert.equal(typeof coach.enabled, 'boolean');
  assert.equal(typeof coach.interval_ms, 'number');
  assert.equal(typeof coach.nudge_count, 'number');
  assert.ok(['off', 'done', 'blocked', 'escalated', 'user_stop', 'archived', 'degraded', 'checking', 'waiting', 'due'].includes(coach.state));
}

// —— 测试 1：GET 无 coach 行 ⇒ 200，关的默认 DTO，不建行 ——
test('GET 无 coach 行 ⇒ 200 off 默认 DTO', async () => {
  const app = await start(new CoachTestPool({ coachRow: null }));
  try {
    const res = await fetch(`${app.base}/api/sessions/${SESSION}/coach`, { headers: app.headers });
    assert.equal(res.status, 200);
    const { coach } = await res.json();
    assert.equal(coach.enabled, false);
    assert.equal(coach.state, 'off');
    assert.equal(coach.interval_ms, 1200000);
    assert.equal(coach.nudge_count, 0);
    assert.equal(coach.checked_at, null);
    assert.equal(coach.next_check_at, null);
    assert.equal(coach.last_verdict, null);
    assertCoachShape(coach);
  } finally { await app.close(); }
});

// —— 测试 1b：issue #1157 缺陷 A —— 读侧 SELECT 必须带 created_at，刚建的行读出来是 waiting（不是 degraded）——
// 写侧 PUT 走 `RETURNING *`（有 created_at）说「20 分钟后查」，读侧 GET 漏了这一列就翻成「判定不可用」。
test('fetchCoachDto：SELECT 带 created_at；刚建的行（ticked_at 仍为 NULL）⇒ waiting 而非 degraded', async () => {
  const now = Date.parse('2026-12-14T00:00:00.000Z');
  const row = mkCoach({
    enabled: true, ticked_at: null, created_at: new Date(now - 5_000),
    last_run_ended_at: new Date(now - 60_000),
  });
  let seenSql = '';
  const pool = {
    query: async (sql) => { seenSql = String(sql).replace(/\s+/g, ' '); return { rows: [row] }; },
  };
  const dto = await fetchCoachDto(pool, SESSION, { now });
  assert.ok(seenSql.includes('c.created_at'), '读侧 SELECT 必须选 created_at，否则 deriveCoachState 拿不到建行时刻');
  assert.equal(dto.state, 'waiting', '刚建的行必须读作 waiting；判成 degraded 就是在说谎');
  // 同一行放老 3 分钟以上（仍没 tick 过）⇒ 那才是真的 degraded（循环没跑到它）
  const stale = mkCoach({
    enabled: true, ticked_at: null, created_at: new Date(now - 600_000),
    last_run_ended_at: new Date(now - 60_000),
  });
  const dto2 = await fetchCoachDto({ query: async () => ({ rows: [stale] }) }, SESSION, { now });
  assert.equal(dto2.state, 'degraded');
});

// —— 测试 2：GET 有行 + 终态 run ⇒ 钉 waiting / due / checking 三格 state ——
test('GET 有行钉字面 waiting / due / checking', async () => {
  const cases = [
    { state: 'checking', row: mkCoach({ enabled: true, interval_ms: 1200000, judging_at: new Date(Date.now() - 30000), ticked_at: new Date(Date.now() - 30000), last_run_ended_at: new Date(Date.now() - 30000) }) },
    { state: 'waiting', row: mkCoach({ enabled: true, interval_ms: 1200000, ticked_at: new Date(Date.now() - 10000), checked_at: new Date(Date.now() - 10000), last_run_ended_at: new Date(Date.now() - 10000) }) },
    { state: 'due', row: mkCoach({ enabled: true, interval_ms: 1200000, ticked_at: new Date(Date.now() - 10000), last_run_ended_at: new Date(Date.now() - 25 * 60000) }) },
  ];
  for (const { state, row } of cases) {
    const app = await start(new CoachTestPool({ coachRow: row }));
    try {
      const res = await fetch(`${app.base}/api/sessions/${SESSION}/coach`, { headers: app.headers });
      assert.equal(res.status, 200);
      const { coach } = await res.json();
      assert.equal(coach.state, state, `state 应为 ${state}`);
      assertCoachShape(coach);
    } finally { await app.close(); }
  }
});

// —— 测试 3：PUT enabled:true 首次 + 再 PUT ⇒ 复位 nudge_count（保留 nudged_day_count） ——
test('PUT enabled:true ⇒ 开启且 disabled_reason=null；再开复位 nudge_count', async () => {
  const pool = new CoachTestPool({ coachRow: null });
  const app = await start(pool);
  try {
    const h = { ...app.headers, 'Content-Type': 'application/json' };
    let res = await fetch(`${app.base}/api/sessions/${SESSION}/coach`, { method: 'PUT', headers: h, body: JSON.stringify({ enabled: true }) });
    assert.equal(res.status, 200);
    let { coach } = await res.json();
    assert.equal(coach.enabled, true);
    assert.equal(coach.disabled_reason, null);

    pool.coachRow = { ...pool.coachRow, nudge_count: 5, nudged_day_count: 2 };
    res = await fetch(`${app.base}/api/sessions/${SESSION}/coach`, { method: 'PUT', headers: h, body: JSON.stringify({ enabled: true }) });
    assert.equal(res.status, 200);
    ({ coach } = await res.json());
    assert.equal(coach.enabled, true);
    assert.equal(coach.nudge_count, 0);
    assert.equal(pool.coachRow.nudged_day_count, 2, '重新开启不清 nudged_day_count');
  } finally { await app.close(); }
});

// —— 测试 3b：issue #1157 —— 重新武装一条停了很久的旧行：PUT 响应体必须是 waiting，不能是 degraded ——
// （旧行的 created_at 很老、ticked_at 停在关闭前 ⇒ 不改心跳的话，用户刚点开开关就报「判定不可用」）
test('PUT enabled:true 重开旧行 ⇒ 心跳归到现在，响应 state=waiting 而非 degraded', async () => {
  const old = new Date(Date.now() - 86_400_000);
  const pool = new CoachTestPool({
    coachRow: mkCoach({
      enabled: false, disabled_reason: 'user_off', created_at: old, ticked_at: old,
      last_run_ended_at: old,
    }),
  });
  const app = await start(pool);
  try {
    const res = await fetch(`${app.base}/api/sessions/${SESSION}/coach`, {
      method: 'PUT', headers: { ...app.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(res.status, 200);
    const { coach } = await res.json();
    assert.ok(String(pool.lastEnableSql).includes('ticked_at = now()'), '开启的写语句必须把 ticked_at 归到现在');
    assert.equal(coach.state, 'waiting', '刚点开开关不许报 degraded');
  } finally { await app.close(); }
});

// —— 测试 4：PUT enabled:false ⇒ user_off ——
test('PUT enabled:false ⇒ disabled_reason=user_off', async () => {
  const pool = new CoachTestPool({ coachRow: mkCoach({ enabled: true }) });
  const app = await start(pool);
  try {
    const res = await fetch(`${app.base}/api/sessions/${SESSION}/coach`, {
      method: 'PUT', headers: { ...app.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(res.status, 200);
    const { coach } = await res.json();
    assert.equal(coach.enabled, false);
    assert.equal(coach.disabled_reason, 'user_off');
  } finally { await app.close(); }
});

// —— 测试 5：interval_ms 越界 400 / 边界 300000 放行 200 ——
test('PUT interval_ms 1000 ⇒ 400；300000 ⇒ 200', async () => {
  const app = await start(new CoachTestPool({ coachRow: null }));
  try {
    const h = { ...app.headers, 'Content-Type': 'application/json' };
    let res = await fetch(`${app.base}/api/sessions/${SESSION}/coach`, { method: 'PUT', headers: h, body: JSON.stringify({ interval_ms: 1000 }) });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'validation_failed');

    res = await fetch(`${app.base}/api/sessions/${SESSION}/coach`, { method: 'PUT', headers: h, body: JSON.stringify({ interval_ms: 300000 }) });
    assert.equal(res.status, 200);
  } finally { await app.close(); }
});

// —— 测试 6：PUT {} ⇒ 400 ——
test('PUT 空体 ⇒ 400 validation_failed', async () => {
  const app = await start(new CoachTestPool({ coachRow: null }));
  try {
    const res = await fetch(`${app.base}/api/sessions/${SESSION}/coach`, { method: 'PUT', headers: { ...app.headers, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'validation_failed');
  } finally { await app.close(); }
});

// —— 测试 7：POST /check 三档 409 ——
test('POST /check ⇒ coach_disabled / coach_no_evidence / coach_busy', async () => {
  // 未武装（无行）
  let app = await start(new CoachTestPool({ coachRow: null }));
  try {
    const res = await fetch(`${app.base}/api/sessions/${SESSION}/coach/check`, { method: 'POST', headers: { ...app.headers, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'coach_disabled');
  } finally { await app.close(); }

  // 已武装但无任何终态 run
  app = await start(new CoachTestPool({ coachRow: mkCoach({ enabled: true, last_run_ended_at: null }) }));
  try {
    const res = await fetch(`${app.base}/api/sessions/${SESSION}/coach/check`, { method: 'POST', headers: { ...app.headers, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'coach_no_evidence');
  } finally { await app.close(); }

  // 已武装、有终态 run，但单飞租约在飞（judging_at 5 分钟内）
  app = await start(new CoachTestPool({ coachRow: mkCoach({ enabled: true, last_run_ended_at: new Date(Date.now() - 30 * 60000), judging_at: new Date(Date.now() - 30000) }) }));
  try {
    const res = await fetch(`${app.base}/api/sessions/${SESSION}/coach/check`, { method: 'POST', headers: { ...app.headers, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'coach_busy');
  } finally { await app.close(); }
});

// —— 测试 8：非属主 / 不存在 ⇒ 404（三端点各一条） ——
test('非属主 / 不存在 ⇒ 404（GET/PUT/POST check）', async () => {
  // 非属主：会话存在但 user_id 非登录用户
  const otherApp = await start(new CoachTestPool({ ownerId: OTHER, coachRow: mkCoach({ enabled: true }) }));
  try {
    const h = { ...otherApp.headers, 'Content-Type': 'application/json' };
    let res = await fetch(`${otherApp.base}/api/sessions/${SESSION}/coach`, { headers: otherApp.headers });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, 'not_found');
    res = await fetch(`${otherApp.base}/api/sessions/${SESSION}/coach`, { method: 'PUT', headers: h, body: JSON.stringify({ enabled: true }) });
    assert.equal(res.status, 404);
    res = await fetch(`${otherApp.base}/api/sessions/${SESSION}/coach/check`, { method: 'POST', headers: h, body: '{}' });
    assert.equal(res.status, 404);
  } finally { await otherApp.close(); }

  // 不存在：会话查不到
  const missApp = await start(new CoachTestPool({ sessionMissing: true }));
  try {
    const h = { ...missApp.headers, 'Content-Type': 'application/json' };
    let res = await fetch(`${missApp.base}/api/sessions/${SESSION}/coach`, { headers: missApp.headers });
    assert.equal(res.status, 404);
    res = await fetch(`${missApp.base}/api/sessions/${SESSION}/coach`, { method: 'PUT', headers: h, body: JSON.stringify({ enabled: true }) });
    assert.equal(res.status, 404);
    res = await fetch(`${missApp.base}/api/sessions/${SESSION}/coach/check`, { method: 'POST', headers: h, body: '{}' });
    assert.equal(res.status, 404);
  } finally { await missApp.close(); }
});

// —— 测试 9：GET /api/sessions/:id 的 session.coach 与 §3 同形 ——
test('GET session 的 session.coach 与 DTO 同形', async () => {
  const app = await start(new CoachTestPool({ coachRow: mkCoach({ enabled: true, interval_ms: 1200000, checked_at: new Date(), ticked_at: new Date(Date.now() - 10000), last_run_ended_at: new Date(Date.now() - 10000) }) }));
  try {
    const res = await fetch(`${app.base}/api/sessions/${SESSION}`, { headers: app.headers });
    assert.equal(res.status, 200);
    const { session } = await res.json();
    assert.ok(session.coach, 'session.coach 缺失');
    assertCoachShape(session.coach);
  } finally { await app.close(); }
});

// —— issue #1299（评审 261226-02）：子会话只读 —— 教练写入口（PUT /coach、POST /check）一律 409
// session_read_only；读侧 GET 照旧（看状态不算写）。撤掉 assertWritable 后 PUT 会走到 coach 写 SQL（200）⇒ 红。
test('#1299 子会话 ⇒ PUT /coach 与 POST /check 409 session_read_only；GET 仍 200', async () => {
  const pool = new CoachTestPool({ coachRow: null });
  pool.sessionRow = { ...pool.sessionRow, kind: 'subagent' };
  const app = await start(pool);
  try {
    const h = { ...app.headers, 'Content-Type': 'application/json' };
    const put = await fetch(`${app.base}/api/sessions/${SESSION}/coach`, {
      method: 'PUT', headers: h, body: JSON.stringify({ enabled: true }),
    });
    assert.equal(put.status, 409, '子会话不许开教练');
    assert.equal((await put.json()).error.code, 'session_read_only');
    assert.equal(pool.coachRow, null, '不得写 session_coach 行');

    const chk = await fetch(`${app.base}/api/sessions/${SESSION}/coach/check`, { method: 'POST', headers: h });
    assert.equal(chk.status, 409, '子会话不许立即检查');
    assert.equal((await chk.json()).error.code, 'session_read_only');

    const get = await fetch(`${app.base}/api/sessions/${SESSION}/coach`, { headers: app.headers });
    assert.equal(get.status, 200, '读侧 GET 照旧（看状态不算写）');
  } finally { await app.close(); }
});
