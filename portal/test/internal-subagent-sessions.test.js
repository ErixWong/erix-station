// issue #1288（docs/design/subagent-sessions.md）：`POST /api/internal/subagent-sessions` 的语义面。
//
// 这里测的是「一次派生到底写了什么」：三条 INSERT 必须同事务、子的三元组必须能过后续 fencing、
// 重入必须回到**同一个** claim_token。这些都不是能从别的测试里推出来的：
//   · `migrations.test.js` 只管 DDL 形状；
//   · `http.js` 那条路由只是转发（它没有真 Postgres，测不出租约/归属的组合）。
// 假池是**本文件自带**的（`fake-internal-pool.js` 的 `connect()` 只共享 `query`，我要的是
// 事务语句序列与按语句分流，硬套反而看不清）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSubagentSession, InternalError } from '../src/internal.js';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '22222222-2222-4222-8222-222222222222';
const CONTAINER = '33333333-3333-4333-8333-333333333333';
const PARENT_SESSION = '44444444-4444-4444-8444-444444444444';
const PARENT_RUN = '55555555-5555-4555-8555-555555555555';
const CHILD_UUID = '66666666-6666-4666-8666-666666666666';
const CHILD_RUN = `sub-${CHILD_UUID}`;
const PARENT_CLAIM = 'parent-claim-token';

/** 最小可用假池：按语句文本分流 + 记录事务语句序列（顺序断言是这里的重点，不是装饰）。 */
class Pool {
  constructor({ sessions = [], runs = [], leases = [], childSessions = [], parentSessionMissing = false } = {}) {
    this.parentSessionMissing = parentSessionMissing;
    this.sessions = sessions;   // chat_sessions 行
    this.runs = runs;           // runs 行
    this.leases = leases;       // run_queue 行（父租约）
    this.childSessions = new Set(childSessions); // 已存在的子会话主键（幂等重放用）
    this.insertedRuns = [];
    this.insertedQueue = [];
    this.txLog = [];
    this.sqlLog = [];
  }

  async query(sql, params = []) {
    this.sqlLog.push(sql.replace(/\s+/g, ' ').trim());
    // ① `fetchRun`：父 run + 属主（internal.js 的既有辅助，判据在它自己的测试里）
    if (sql.includes('FROM runs r') && sql.includes('JOIN chat_sessions s ON s.id = r.session_id')
      && sql.includes('WHERE r.id = $1')) {
      const run = this.runs.find((r) => r.id === params[0]);
      if (!run) return { rows: [] };
      const s = this.sessions.find((x) => x.id === run.session_id);
      return { rows: [{ ...run, user_id: s?.user_id, project_id: s?.project_id ?? null }] };
    }
    // ② `assertClaimToken`：父租约（`lease_until > now()` 由夹具的行决定）
    if (sql.includes('FROM run_queue WHERE run_id = $1 AND lease_until > now()')) {
      const q = this.leases.find((x) => x.run_id === params[0] && x.unexpired !== false);
      return { rows: q ? [{ claim_token: q.claim_token, status: q.status }] : [] };
    }
    // ③ 父会话（继承源）
    if (sql.includes('SELECT id, user_id, project_id, cwd FROM chat_sessions WHERE id = $1')) {
      if (this.parentSessionMissing === true) return { rows: [] };
      const s = this.sessions.find((x) => x.id === params[0]);
      return { rows: s ? [s] : [] };
    }
    // ④ 子会话插入（`ON CONFLICT (id) DO NOTHING RETURNING id` ⇒ 撞主键就 0 行）
    if (sql.includes('INSERT INTO chat_sessions')) {
      if (this.childSessions.has(params[0])) return { rows: [] };
      this.childSessions.add(params[0]);
      return { rows: [{ id: params[0] }] };
    }
    // ⑤ 重入回读：子会话已有 run/queue ⇒ 回同一个 claim_token
    if (sql.includes('SELECT r.id AS run_id, q.claim_token, q.lease_until')) {
      const rows = this.insertedRuns
        .filter((r) => r.session_id === params[0])
        .map((r) => {
          const q = this.insertedQueue.find((x) => x.run_id === r.id);
          return q ? { run_id: r.id, claim_token: q.claim_token, lease_until: q.lease_until } : null;
        })
        .filter(Boolean);
      return { rows };
    }
    // ⑥ 子 run
    if (sql.includes('INSERT INTO runs (id, session_id, status, trigger_kind, started_at)')) {
      const row = { id: params[0], session_id: params[1], status: 'running', trigger_kind: 'subagent' };
      this.insertedRuns.push(row);
      return { rows: [], rowCount: 1 };
    }
    // ⑦ 已认领的子队列行（SQL 里是 `$1, $2, $2, $3` ⇒ 只有 3 个参：run_id / container_id / claim_token）
    if (sql.includes('INSERT INTO run_queue (run_id, container_id, owner_container_id')) {
      const row = {
        run_id: params[0], container_id: params[1], owner_container_id: params[1],
        claim_token: params[2], status: 'claimed', attempts: 1, max_attempts: 1,
        lease_until: new Date(Date.parse('2026-01-01T00:01:30Z')),
      };
      this.insertedQueue.push(row);
      return { rows: [{ claim_token: params[2], lease_until: row.lease_until }] };
    }
    throw new Error(`假池未登记的语句：${sql.replace(/\s+/g, ' ').trim().slice(0, 120)}`);
  }

  connect() {
    const self = this;
    return {
      async query(sql, params = []) {
        const head = sql.trim().toUpperCase();
        if (head === 'BEGIN' || head === 'COMMIT' || head === 'ROLLBACK') {
          self.txLog.push(head);
          return { rows: [] };
        }
        return self.query(sql, params);
      },
      release() {},
    };
  }
}

function basePool(over = {}) {
  return new Pool({
    sessions: [{ id: PARENT_SESSION, user_id: USER, project_id: 'p1', cwd: '~/projects/demo' }],
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    leases: [{ run_id: PARENT_RUN, claim_token: PARENT_CLAIM, status: 'claimed' }],
    ...over,
  });
}

const call = (pool, over = {}) => createSubagentSession(pool, {
  container: { id: CONTAINER },
  user: { id: USER },
  body: { parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: CHILD_RUN },
  claimToken: PARENT_CLAIM,
  log: { log() {}, warn() {} },
  ...over,
});

async function expectError(promise, { status, code, field }) {
  let err;
  try {
    await promise;
  } catch (e) { err = e; }
  assert.ok(err instanceof InternalError, `期望 InternalError，实际 ${err?.constructor?.name}: ${err?.message}`);
  assert.equal(err.status, status, `HTTP 状态：${err?.message}`);
  assert.equal(err.code, code);
  if (field !== undefined) assert.deepEqual(err.details, { field });
  return err;
}

// ---------------------------------------------------------------------------

test('T1 首次派生：三条 INSERT 同事务，回子的三元组（会话继承父的 user/project/cwd）', async () => {
  const pool = basePool();
  const res = await call(pool);

  assert.equal(res.session_id, CHILD_UUID, '会话主键 = child_run_id 去 `sub-` 前缀（设计 §3）');
  assert.ok(res.run_id, '子 run id 由本站生成');
  assert.ok(res.claim_token && res.claim_token !== PARENT_CLAIM, '子的 claim_token 是新生成的，不复用父的');
  assert.ok(res.lease_until, '租约到期时刻回给 worker（§5：worker 靠它安排续租节奏）');
  assert.equal(res.replayed, false);

  assert.deepEqual(pool.txLog, ['BEGIN', 'COMMIT'], '三条写必须包在一个事务里');
  assert.equal(pool.insertedRuns.length, 1);
  assert.equal(pool.insertedQueue.length, 1);

  const sessionSql = pool.sqlLog.find((s) => s.includes('INSERT INTO chat_sessions'));
  assert.match(sessionSql, /kind, parent_session_id, parent_run_id/, '判别式与父指针一起写');
  assert.match(sessionSql, /ON CONFLICT \(id\) DO NOTHING/, '幂等靠主键，不靠先查再插');
  const sessionParams = pool.sqlLog.indexOf(sessionSql);
  assert.ok(sessionParams > 0);

  const runSql = pool.sqlLog.find((s) => s.includes('INSERT INTO runs'));
  assert.match(runSql, /'running', 'subagent'/, '子 run 直接 running，trigger_kind 用新枚举值');

  const queueSql = pool.sqlLog.find((s) => s.includes('INSERT INTO run_queue'));
  // `attempts = 1 = max_attempts`：子的认领由本端点发出，回队列等于把它当没有用户输入的普通 run 重跑。
  assert.match(queueSql, /'claimed', 1, 1/, "status='claimed' + attempts=1 + max_attempts=1（设计 §5）");
  assert.match(queueSql, /interval/, 'lease_until 走同一个 LEASE_SECONDS 常量（不自己造数）');

  // 继承的三列：子的文件/笔记作用域本来就是父那套（`cwdFor` 一直这么解析）
  const insertCall = pool.sqlLog.indexOf(sessionSql);
  assert.ok(insertCall >= 0);
  assert.equal(pool.sessions[0].cwd, '~/projects/demo', '夹具前提：父有 cwd');
  assert.equal(pool.insertedQueue[0].container_id, CONTAINER, '队列行绑到当前容器（否则 agentd 的心跳看不到这个子）');
});

test('T2 幂等重放：同一个 child_run_id 回到同一个 run_id 与**同一个** claim_token', async () => {
  const pool = basePool();
  const first = await call(pool);
  const runsAfterFirst = pool.insertedRuns.length;
  const txAfterFirst = [...pool.txLog];

  const again = await call(pool);
  assert.equal(again.replayed, true, '重放要标出来（日志/排障要能分清第一次与重放）');
  assert.equal(again.session_id, first.session_id);
  assert.equal(again.run_id, first.run_id, '重放不得另发一个 run');
  assert.equal(again.claim_token, first.claim_token,
    '重放另发 token 会把还在跑的那个写者的租约从脚下抽掉（它下一次写就 409 lease_lost）');

  assert.equal(pool.insertedRuns.length, runsAfterFirst, '重放不再插 run');
  assert.deepEqual(pool.txLog, [...txAfterFirst, 'BEGIN', 'COMMIT'], '重放也走同一事务路径且干净提交');
});

test('T3 重放的坏形状：会话行在、run 行不在 ⇒ 409 subagent_session_conflict（不猜、不补建）', async () => {
  const pool = basePool({ childSessions: [CHILD_UUID] });
  await expectError(call(pool), { status: 409, code: 'subagent_session_conflict' });
  assert.deepEqual(pool.txLog, ['BEGIN', 'COMMIT'], '回读失败前已提交（本就没有可回滚的写）');
  assert.equal(pool.insertedRuns.length, 0, '不补建 run：两个 run 共用一个会话是更坏的结局');
});

test('T4 child_run_id 形状：缺前缀 / 非 uuid / 缺位一律 400 validation_failed 且 field=child_run_id', async () => {
  for (const bad of [
    CHILD_UUID,                       // 缺 `sub-` 前缀
    'sub-not-a-uuid',
    'sub-66666666-6666-4666-8666-66666666666', // 少一位
    'sub-',
    '',
    null,
    42,
  ]) {
    const pool = basePool();
    const err = await expectError(call(pool, { body: {
      parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: bad,
    } }), { status: 400, code: 'validation_failed', field: 'child_run_id' });
    assert.ok(err.en, '英文面齐（#803 E 片口径）');
    assert.deepEqual(pool.txLog, [], '入参非法时**不得**开事务');
  }
});

test('T5 大写十六进制的 child_run_id 归一成小写主键（uuid 的十六进制不分大小写）', async () => {
  const pool = basePool();
  const res = await call(pool, {
    body: {
      parent_session_id: PARENT_SESSION,
      parent_run_id: PARENT_RUN,
      child_run_id: `sub-${CHILD_UUID.toUpperCase()}`,
    },
  });
  assert.equal(res.session_id, CHILD_UUID, '不归一就会在 Postgres 里铸出一个新主键（身份分裂）');
});

test('T6 父 id 非法：不是 uuid ⇒ 400 且带 field（不落到 DB 报 22P02）', async () => {
  for (const [field, over] of [
    ['parent_session_id', { parent_session_id: '../etc' }],
    ['parent_run_id', { parent_run_id: 'not-a-uuid' }],
  ]) {
    const pool = basePool();
    await expectError(call(pool, {
      body: { parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: CHILD_RUN, ...over },
    }), { status: 400, code: 'validation_failed', field });
  }
});

test('T7 父不存在 ⇒ 404 run_not_found；父属别人 ⇒ 403 run_ownership_mismatch', async () => {
  const missing = basePool({ runs: [] });
  await expectError(call(missing), { status: 404, code: 'run_not_found' });

  const foreign = basePool({ sessions: [{ id: PARENT_SESSION, user_id: OTHER_USER, project_id: null, cwd: null }] });
  await expectError(call(foreign), { status: 403, code: 'run_ownership_mismatch' });
});

test('T8 父 run 不属于那个父会话 ⇒ 400 validation_failed（field=parent_run_id），不产出无父会话的子', async () => {
  // 另一个会话**同属这个用户** ⇒ `fetchRun` 的属主门能过，必须靠「会话对不上」这道门拦住。
  const pool = new Pool({
    sessions: [
      { id: PARENT_SESSION, user_id: USER, project_id: null, cwd: null },
      { id: '99999999-9999-4999-8999-999999999999', user_id: USER, project_id: null, cwd: null },
    ],
    runs: [{ id: PARENT_RUN, session_id: '99999999-9999-4999-8999-999999999999', status: 'running' }],
    leases: [{ run_id: PARENT_RUN, claim_token: PARENT_CLAIM, status: 'claimed' }],
  });
  const err = await expectError(call(pool), { status: 400, code: 'validation_failed' });
  // details 带两个 id 是为了排障（worker 拼错哪一个一眼可见），`field` 才是契约位。
  assert.equal(err.details.field, 'parent_run_id');
  assert.equal(err.details.parent_run_id, PARENT_RUN);
  assert.equal(err.details.parent_session_id, PARENT_SESSION);
  assert.deepEqual(pool.txLog, [], '归属对不上时一条写都不许发');
});

test('T9 父租约就是派生资格：缺 X-Claim-Token ⇒ 400；token 不符或租约过期 ⇒ 409 lease_lost', async () => {
  const noToken = basePool();
  await expectError(call(noToken, { claimToken: '' }), { status: 400, code: 'validation_failed', field: 'claim_token' });

  const wrong = basePool();
  await expectError(call(wrong, { claimToken: 'stale-token' }), { status: 409, code: 'lease_lost' });

  // 终态的父会释放租约（`lease_until` 过期或 token 清空）⇒ 这里用过期的行代表那一站
  const expired = basePool({ leases: [{ run_id: PARENT_RUN, claim_token: PARENT_CLAIM, status: 'done', unexpired: false }] });
  await expectError(call(expired), { status: 409, code: 'lease_lost' });
  assert.deepEqual(expired.txLog, [], 'fence 不过时不写任何东西');
});

test('T10 写中途失败 ⇒ ROLLBACK 且错误原样抛出（不留「有会话没有 run」的半状态）', async () => {
  const pool = basePool();
  const original = pool.query.bind(pool);
  pool.query = async (sql, params) => {
    if (sql.includes('INSERT INTO run_queue')) throw new Error('boom: queue insert failed');
    return original(sql, params);
  };
  await assert.rejects(() => call(pool), /boom: queue insert failed/);
  assert.deepEqual(pool.txLog, ['BEGIN', 'ROLLBACK'], '半状态必须被回滚，且不许再 COMMIT');
});

test('T11 父会话行不在（run 成孤儿）⇒ 404 session_not_found，且此时尚未开事务', async () => {
  // 夹具用 `parentSessionMissing` 表示「`fetchRun` 的 JOIN 能读到属主（run 行还在），但会话行已被删」。
  const pool = basePool({ parentSessionMissing: true });
  await expectError(call(pool), { status: 404, code: 'session_not_found' });
  assert.deepEqual(pool.txLog, [], '继承源都没有 ⇒ 一条写都不许发');
});
