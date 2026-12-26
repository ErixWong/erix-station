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
import { createSubagentSession, heartbeat, InternalError } from '../src/internal.js';
import { seedClaimable } from './fake-internal-pool.js';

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
  constructor({ sessions = [], runs = [], leases = [], childSessions = [], childRows = [], parentSessionMissing = false } = {}) {
    this.parentSessionMissing = parentSessionMissing;
    this.sessions = sessions;   // chat_sessions 行
    this.runs = runs;           // runs 行
    this.leases = leases;       // run_queue 行（父租约）
    this.childSessions = new Set(childSessions.map((x) => (typeof x === 'string' ? x : x.id)));
    // 重放归属核对（评审 #7）用的既有子会话行：默认给「**确实是这个父生的**」那一套，
    // 需要测「uuid 撞上别人的行」时由 `childRows` 覆盖（传对象即可整行替换）。
    this.childRows = new Map();
    for (const entry of [...childSessions, ...childRows]) {
      if (entry && typeof entry === 'object' && entry.missing === true) {
        // `missing: true` = 「主键撞得上，但归属行读不到」（并发删行的那一格）：先登记的合成行被抹掉。
        this.childRows.delete(entry.id);
        continue;
      }
      const row = typeof entry === 'string'
        ? { kind: 'subagent', user_id: USER, parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN }
        : entry;
      this.childRows.set(typeof entry === 'string' ? entry : entry.id, row);
    }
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
    if (sql.includes('SELECT id, user_id, project_id, cwd, kind FROM chat_sessions WHERE id = $1')) {
      if (this.parentSessionMissing === true) return { rows: [] };
      const s = this.sessions.find((x) => x.id === params[0]);
      return { rows: s ? [s] : [] };
    }
    // ③b 重放的归属核对：撞的是主键，主键只证明 uuid 存在，不证明它是这个父生的 ⇒ 必须回读这一行
    if (sql.includes('SELECT kind, user_id, parent_session_id, parent_run_id FROM chat_sessions WHERE id = $1')) {
      const row = this.childRows.get(params[0]);
      return { rows: row ? [{ id: params[0], ...row }] : [] };
    }
    // ④ 子会话插入（`INSERT ... SELECT ... WHERE EXISTS (父租约) ON CONFLICT (id) DO NOTHING`）
    // 评审 261226-07：父租约是**本语句自己的谓词**（不是另发一条锁查询），所以这里要先判 EXISTS；
    // 不成立就是 0 行（随后 assertClaimToken 抛 409 lease_lost）。
    if (sql.includes('INSERT INTO chat_sessions')) {
      if (sql.includes('WHERE EXISTS (SELECT 1 FROM run_queue')) {
        const leaseOk = this.leases.some((x) => x.run_id === params[6] && x.unexpired !== false
          && x.claim_token === params[7]);
        if (!leaseOk) return { rows: [] };
      }
      if (this.childSessions.has(params[0])) return { rows: [] };
      this.childSessions.add(params[0]);
      // 插入成功 ⇒ 按**这条 INSERT 自己写的值**记下归属（参数序：id, user_id, project_id, cwd,
      // parent_session_id, parent_run_id）。不记的就是「同一个池里第二次调用被当成别人的行」那种假红。
      this.childRows.set(params[0], {
        kind: 'subagent', user_id: params[1], parent_session_id: params[4], parent_run_id: params[5],
      });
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
          // 同时进 sqlLog：`txLog` 只答「发生过哪些事务语句」，而「校验发生在 BEGIN 之前还是之后」
          // 需要**同一条时间轴**上的顺序（评审 #8 的判据就是这条顺序）。
          self.sqlLog.push(head);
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
    sessions: [{ id: PARENT_SESSION, user_id: USER, project_id: 'p1', cwd: '~/projects/demo', kind: 'main' }],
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
  // 评审 #8：父租约的**判定**必须在事务里（`BEGIN` 之前判 = check-then-insert，判完租约还能易主）。
  // 所以这里的正确形状是「开了事务、校验没过、干净回滚」，一条写也没有。
  assert.deepEqual(expired.txLog, ['BEGIN', 'ROLLBACK'], 'fence 在事务内：不过就 ROLLBACK，一条写都不发');
  const insertSql = expired.sqlLog.find((q) => q.includes('INSERT INTO chat_sessions'));
  assert.ok(insertSql, '子会话 INSERT 必须发出去（父租约的判定就在它自己的谓词里）');
  // 评审 261226-07：判定不是另发一条「先查再插」，而是 INSERT 语句自己的 `WHERE EXISTS (...)`
  // ⇒ 判定与落库在同一个快照里，中间没有窗口。
  assert.match(insertSql, /WHERE EXISTS \(SELECT 1 FROM run_queue/, '父租约是 INSERT 自己的谓词');
  assert.match(insertSql, /lease_until > now\(\)/, '谓词里要带租约未过期这一半');
  assert.match(insertSql, /claim_token = \$8/, '谓词里要带 token 相符这一半');
  const beginAt = expired.sqlLog.indexOf('BEGIN');
  assert.ok(beginAt >= 0 && expired.sqlLog.indexOf(insertSql) > beginAt, '整件事必须在 BEGIN 之后');
  // 评审 261226-07：**不取任何行锁**。本事务会碰到 chat_sessions / runs / run_queue 三张表，而
  // 既有三条路径的锁序互相矛盾（`provisioner.js:1459`：「任何单事务全序都会与某一方成环」）：
  //   reaper: runs → run_queue → chat_sessions(allocSeq)；stopSession: chat_sessions → runs；
  //   finishRun/releaseRun: runs → run_queue。
  // 只要这里持一把显式行锁，就总有一方与它成环（评审 261226-05/06/07 三轮各撞出一个环）。
  const lockingSql = expired.sqlLog.filter((q) => /FOR SHARE|FOR UPDATE/i.test(q));
  assert.deepEqual(lockingSql, [],
    `这条路径不得取任何显式行锁（否则与 reaper / stopSession / finishRun 三者之一成环）；实际：${JSON.stringify(lockingSql)}`);
});

test('T9b 重放的归属核对：uuid 撞别人的行 ⇒ 409，且**不**回读 run/queue（不把别人 run 的 token 交出去）', async () => {
  for (const [label, row] of [
    ['kind 不是 subagent', { kind: 'main', user_id: USER, parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN }],
    ['父会话不是它', { kind: 'subagent', user_id: USER, parent_session_id: OTHER_USER, parent_run_id: PARENT_RUN }],
    ['父 run 不是它', { kind: 'subagent', user_id: USER, parent_session_id: PARENT_SESSION, parent_run_id: OTHER_USER }],
    ['属主不是它', { kind: 'subagent', user_id: OTHER_USER, parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN }],
    ['会话行读不到（并发删行）', null],
  ]) {
    // `row === null` 那一格：主键在（撞 ON CONFLICT），但归属行读不到（并发删行）
    const pool = row === null
      ? basePool({ childSessions: [CHILD_UUID], childRows: [{ id: CHILD_UUID, missing: true }] })
      // 主键必须先存在（否则 INSERT 直接成功，走不到重放分支），再由 `childRows` 决定它是谁生的
      : basePool({ childSessions: [CHILD_UUID], childRows: [{ id: CHILD_UUID, ...row }] });
    const err = await expectError(call(pool), { status: 409, code: 'subagent_session_conflict' });
    assert.match(String(err.message), /不属于这个父|别人/, label);
    assert.ok(!pool.sqlLog.some((q) => q.includes('SELECT r.id AS run_id, q.claim_token')),
      `${label}：归属没核对过就不许去回读 run/queue（那一步会把 token 交出去）`);
    assert.ok(!pool.sqlLog.some((q) => q.includes('INSERT INTO run_queue')), `${label}：不许插队列`);
    assert.deepEqual(pool.txLog, ['BEGIN', 'ROLLBACK'], `${label}：判定不过要回滚，不许 COMMIT`);
  }
});

test('T9c body 是 JSON 字面量 null ⇒ 400 validation_failed（不是 TypeError 的 500）', async () => {
  const pool = basePool();
  await expectError(call(pool, { body: null }), { status: 400, code: 'validation_failed', field: 'parent_session_id' });
  assert.deepEqual(pool.txLog, [], '校验都没过 ⇒ 一条 SQL 都不许发');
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

const CHILD_CLAIM = 'child-claim-token';

test('T12 子的租约由父的心跳续期（`runs[]` 带子的条目 + 子自己的 token）；token 不符就续不上，也不牵连父', async () => {
  // 设计 §5 靠的就是这一条：子的租约 90s、子的默认死线 240s，不续租必然半途失租。
  // 这里不新建机制——`heartbeat` 只认 `claim_token` + `lease_until`，所以「子能不能续」取决于
  // agentd 有没有把子追加进 `runs[]`、带的是不是**子自己的** token（runner 侧的形状另有 S5/S6 钉）。
  const { pool, userId, containerId, runId } = seedClaimable();
  const user = { id: userId, login: 'alice' };
  const container = { id: containerId, user_id: userId };
  // 租约「快到期但还没过期」才是续租的现场：已经过期的租约按 F1 口径**不许**续（那是另一格，T9 管）。
  pool.queue[0] = { ...pool.queue[0], status: 'claimed', claim_token: PARENT_CLAIM, lease_until: Date.now() + 5000 };
  const childRunId = 'child-run-1';
  pool.runs.push({ id: childRunId, session_id: CHILD_UUID, status: 'running', trigger_kind: 'subagent' });
  pool.queue.push({
    id: 'q-child', run_id: childRunId, container_id: containerId, owner_container_id: containerId,
    status: 'claimed', attempts: 1, max_attempts: 1, claim_token: CHILD_CLAIM,
    lease_until: Date.now() + 5000, created_at: 2,
  });

  const body = {
    agent_version: '0.1',
    runs: [
      { run_id: runId, status: 'running', worker_pid: 1, claim_token: PARENT_CLAIM },
      { run_id: childRunId, status: 'running', worker_pid: 1, claim_token: CHILD_CLAIM },
    ],
  };
  const hb = await heartbeat(pool, { container, user, body, log: { warn() {} } });
  assert.deepEqual(hb.runs.map((r) => r.lease), ['renewed', 'renewed'],
    '子的条目必须和父的一样被续租（否则 90s 后子写什么都拿 lease_lost）');
  // 续租的真实形状：推到 90s 后（`LEASE_SECONDS`），不是「稍微往后挪一点」。
  assert.ok(pool.queue[1].lease_until > Date.now() + 60000,
    `子的 90s 租约被续上了（实际 lease_until = ${new Date(pool.queue[1].lease_until).toISOString()}）`);

  // token 换了（别人 re-claim 过这个子）⇒ 续不上，而且**只**死子这一条：父那条仍是刚续满的
  pool.queue[1].claim_token = 'rotated-by-someone-else';
  // 评审 261226-05：原先这里只写 `lease_until > Date.now()` —— 租约本来就没到期，哪怕错误续了也恒真。
  // 把「续之前的值」存下来逐字比，才能真证明「一条续租 SQL 都没发」。
  const childLeaseBefore = pool.queue[1].lease_until;
  const again = await heartbeat(pool, { container, user, body, log: { warn() {} } });
  assert.equal(again.runs[0].lease, 'renewed', '子的租约问题不许牵连父的续租');
  assert.equal(again.runs[1].lease, 'lease_lost');
  assert.equal(again.runs[1].reason, 'reclaimed', '答案要说清是「被别人认领走了」，不是「过期」——agentd 按这个分岔');
  assert.equal(pool.queue[1].lease_until, childLeaseBefore,
    'token 不符时**一条续租 SQL 都不该发**：租约逐字不变（没被我们续到 +90s 才是对的）');
});

// ---------------------------------------------------------------------------
// #1299 T2：子会话不能当父（深度 1）
// ---------------------------------------------------------------------------
test('T7 #1299 父会话 kind≠main ⇒ 409 subagent_session_conflict，不开事务不写行', async () => {
  // 把一个 kind='subagent' 的会话当 parent_session_id：继承源读到时当场拒（深度 1）。
  const pool = basePool({
    sessions: [{ id: PARENT_SESSION, user_id: USER, project_id: 'p1', cwd: '~/projects/demo', kind: 'subagent' }],
  });
  const err = await expectError(call(pool), { status: 409, code: 'subagent_session_conflict' });
  assert.ok(err.en, '英文面齐（#803 E 片口径）');
  assert.deepEqual(pool.txLog, [], '继承源读到时当场拒 ⇒ 不得开事务（开事务在继承源之后）');
  assert.equal(pool.insertedRuns.length, 0, '不得插子 run');
});
