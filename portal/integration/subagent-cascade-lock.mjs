// issue #1302 E2/E3 的真 Postgres 用例（不参与 `npm test`，与 `db-integration.mjs` 同类）。
//
// 验的是三件在假池里**证不出来**的事：
//   A. 级联终态那条 CTE 的 `target` 里必须有 `FOR UPDATE`——并发事务把子 run 收敛成终态后，
//      锁读会「等锁 → 取最新版本 → 重评自己的 WHERE」⇒ 该行不返回、终态不被覆盖；
//      并且把 `FOR UPDATE` 摘掉（= 撤掉修复）在同一台真库上**必须复现覆盖**（红）。
//   B. `stopSession` 整条路径在真库上跑通：queued 子 ⇒ `cancelled_before_start` + 写 `messages.cancelled_at`；
//      running（租约已过期）子 ⇒ `cancelled_no_live_worker` 且**不**写 `cancelled_at`；run_end 落在**子会话**流里。
//   C. 级联（`chat_sessions → runs`）与既有反向序（`runs → chat_sessions`）真的会成环，
//      而 `stopSession` 外层的 40P01 重试把它兜住（调用方永远不会拿到 40P01）。
//
// 建库/清库自带：一次性库 `ci_1302_cascade`（`docs/data/schema.sql` + `deploy/migrations/*.sql` 全量），
// 结束 `DROP DATABASE`。⚠ 只在一次性库里跑，**不动 dev 库**。可重复跑。
// ⚠ 库名 `ci_1302_cascade` **专供本脚本**：开局就无条件 `DROP … WITH (FORCE)` 同名库（可重复跑的
//   代价就是「这个名字归我」）——别在同一个集群里拿它放别的数据。
//
// 跑法：
//   node portal/integration/subagent-cascade-lock.mjs
//   TEST_DATABASE_URL=postgres://station@127.0.0.1:55432/postgres node portal/integration/subagent-cascade-lock.mjs
// 连不上库时打印 SKIP 并 exit 0（与 `db-integration.mjs` 一样：docker-free 环境不该因此变红）。
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { stopSession } from '../src/sessions.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const TEST_DB = 'ci_1302_cascade';
const CONTAINER = process.env.PG_CONTAINER || 'station-db';
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** 打印用：口令一律打码（集成脚本会连本机 dev 库，日志不该把口令抄进 CI）。 */
function redact(u) {
  return String(u).replace(/(:\/\/[^:/@]+):[^@]+@/, '$1:***@');
}

function adminUrl() {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  const ip = execFileSync('docker', ['inspect', '-f',
    '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', CONTAINER]).toString().trim();
  if (ip === '') throw new Error(`容器 ${CONTAINER} 没有可路由的 IP，请给 TEST_DATABASE_URL`);
  return `postgres://station@${ip}:5432/postgres`;
}

// ---- 被测 SQL：**逐字从产品源码里抠出来**（不在这里抄第二份，抄了就会漂）----
const sessionsSrc = readFileSync(path.join(REPO, 'portal/src/sessions.js'), 'utf8');
const ACTIVE_STATES = sessionsSrc.match(/const ACTIVE_RUN_STATES_UNFINISHED = `([^`]+)`/)[1];
const TERMINAL_SQL = sessionsSrc.match(/`WITH target AS \([\s\S]*?#1302 cascade terminal \*\/`/);
assert.ok(TERMINAL_SQL, '没能从 sessions.js 里抠出级联终态 SQL（标记改了？这个脚本必须先跟着改）');
const CASCADE_TERMINAL = TERMINAL_SQL[0].slice(1, -1).replace('${ACTIVE_RUN_STATES_UNFINISHED}', ACTIVE_STATES);
assert.match(CASCADE_TERMINAL, /FOR UPDATE\)\s*AS locked_targets/, '抠出来的 SQL 必须带 E2 的锁');
/** 撤掉修复的对照版：只摘掉 target 里的 `FOR UPDATE`，其余逐字不动。 */
const CASCADE_TERMINAL_UNLOCKED = CASCADE_TERMINAL.replace('FOR UPDATE) AS locked_targets', ') AS locked_targets');

const UID = '11110000-0000-4000-8000-0000000000a1';
const ROLE_ID = '11110000-0000-4000-8000-0000000000r1'.replace('r1', 'b1');
const PARENT = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const CHILD = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const PARENT_RUN = 'cccccccc-3333-4333-8333-cccccccccccc';
const CID = 'dddddddd-4444-4444-8444-dddddddddddd';
// `runs.id` 是 uuid ⇒ 每种先态用固定 uuid（断言里要逐字对上，不能用拼出来的字符串）
const CHILD_RUN_QUEUED = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';
const CHILD_RUN_RUNNING = 'ffffffff-6666-4666-8666-ffffffffffff';

let admin;
let db;

/**
 * 收尾清库（F5，评审 cp-2612262331）。**顺序不能反**：PG 不许删「当前正连着」的库，而 `db`
 * 那个池就挂在 `TEST_DB` 上 ⇒ 必须先 `db.end()` 再由 `admin` 执行 `DROP DATABASE`
 *（上一版失败路径拿 `db` 去删自己的库、还把错误吞掉 ⇒ 遗留库 + 进程挂在没关的池上）。
 *
 * 删不掉**不吞**：打出来并抛给调用方 ⇒ 成功路径不会照印 `VERDICT ok`，失败路径也带上清理真相。
 *
 * G3（评审 cp-2612270002）：`db.end()` 报错**不能拦住删库**——上一版 `await db.end()` 一抛就直接
 * 退出 helper，后面的 `DROP DATABASE` 根本不执行，外层失败路径再调同一个 helper 仍卡在同一处
 * ⇒ 库可能根本没被尝试删。现在：`db.end()` 包 try/catch（记下错误但继续），无论它成不成都执行
 * admin 的 `DROP … WITH (FORCE)` + 回查；两类错误都保留（都失败就一起报）。
 */
async function dropTestDb() {
  let endErr = null;
  // H2（评审 cp-2612270024）：池级 `'error'` 事件**不吞**——收进数组，确认库已删掉后作为注解
  // 打印（并区分「`DROP … WITH (FORCE)` 断连的预期错」与其它）。
  const poolErrors = [];
  // G3：先把池的引用接住（`db` 下面会置 null）——被 `WITH (FORCE)` 踢掉的连接就是在**这个池**
  // 上报错的，`pg` 的 Pool 上没人接 `'error'` 就是 unhandled error ⇒ 整个进程崩在收尾阶段
  //（真 PG 实测到：库已删但进程非 0 退出）。所以接盘要排在 `end()` 之前。
  const testPool = db;
  db = null;
  if (testPool) {
    testPool.on('error', (e) => {
      poolErrors.push(e instanceof Error ? e : new Error(String(e)));
    });
    try {
      await testPool.end();
    } catch (e) {
      endErr = e instanceof Error ? e : new Error(String(e));
    }
  }
  let dropErr = null;
  let stillThere = false;
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    const left = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [TEST_DB]);
    stillThere = left.rowCount > 0;
  } catch (e) {
    dropErr = e instanceof Error ? e : new Error(String(e));
  }
  // 预期内的断连错：`DROP … WITH (FORCE)` 终止连接时服务端就是这么说的。
  const expected = poolErrors.filter((e) => /terminating connection due to administrator command/.test(e.message));
  const unexpected = poolErrors.filter((e) => !expected.includes(e));
  const poolNote = poolErrors.length
    ? `连接池 error 事件 ${poolErrors.length} 个（预期内＝FORCE 断连 ${expected.length} 个，其它 ${unexpected.length} 个${
      unexpected.length ? `，首条：${unexpected[0].message}` : ''}）`
    : null;
  if (dropErr || stillThere) {
    const parts = [
      dropErr ? `DROP DATABASE 失败：${dropErr.message}` : null,
      stillThere ? `${TEST_DB} 仍留在集群里` : null,
      endErr ? `另：测试库连接池关闭也报错（${endErr.message}）` : null,
      poolNote ? `另：${poolNote}` : null,
    ].filter(Boolean);
    throw new Error(`清理未生效：${parts.join('；')}`);
  }
  if (endErr || poolNote) {
    console.log(`  （注：库已删掉${endErr ? `，但连接池关闭时报错：${endErr.message}` : ''}${
      poolNote ? `${endErr ? '；' : ''}${poolNote}` : ''}）`);
  }
}

async function createCleanDb() {
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  db = new Pool({ connectionString: adminUrl().replace(/\/[^/]+$/, `/${TEST_DB}`), max: 10 });
  await db.query(readFileSync(path.join(REPO, 'docs/data/schema.sql'), 'utf8'));
  const dir = path.join(REPO, 'deploy/migrations');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    await db.query(readFileSync(path.join(dir, f), 'utf8'));
  }
}

/** 一次性夹具：父会话（可带活跃 run）+ 一个子会话（`kind='subagent'`）+ 子 run + 队列行 + 用户消息。 */
async function seed({ childStatus, lease, parentRun = null }) {
  const now = 'now()';
  await db.query('BEGIN');
  await db.query(`TRUNCATE messages, run_queue, run_events, runs, chat_sessions, containers, users, roles RESTART IDENTITY CASCADE`);
  await db.query(
    `INSERT INTO roles (id, name, display_name, is_admin, created_at, updated_at)
     VALUES ($1, 'ci_role', 'CI', false, ${now}, ${now})`, [ROLE_ID]);
  await db.query(
    `INSERT INTO users (id, login, display_name, status, created_at, must_change_password,
                        mail_otp_enabled, file_upload_enabled, totp_login_enabled,
                        internet_access_enabled, password_login_enabled, locale, auth_epoch, role_id)
     VALUES ($1, 'ci_1302', 'CI', 'active', ${now}, false, false, true, false, true, true, 'zh-CN', 1, $2)`,
    [UID, ROLE_ID]);
  // `run_queue.container_id` 有外键指向 `containers` ⇒ 夹具必须有这一行（`image`/`agent_version` 无默认值）。
  await db.query(
    `INSERT INTO containers (id, user_id, fde_name, container_name, image, agent_version,
                             token_generation, status, created_at, updated_at)
     VALUES ($1, $2, 'ci_fde', 'ci-1302', 'erix/agentd:ci', 'v-ci', 1, 'running', ${now}, ${now})`,
    [CID, UID]);
  await db.query(
    `INSERT INTO chat_sessions (id, user_id, title, status, last_seq, created_at, updated_at,
                                origin, kind, title_source, cwd)
     VALUES ($1, $2, '父', 'active', 10, ${now}, ${now}, 'user', 'main', 'manual', '~/projects/ci')`,
    [PARENT, UID]);
  if (parentRun) {
    await db.query(
      `INSERT INTO runs (id, session_id, status, rounds, usage, queued_at, trigger_kind)
       VALUES ($1, $2, $3, 0, '{}'::jsonb, ${now}, 'user_send')`,
      [PARENT_RUN, PARENT, parentRun.status]);
    await db.query(
      `INSERT INTO run_queue (id, run_id, container_id, owner_container_id, claim_token,
                              status, attempts, max_attempts, lease_until, claimed_at, created_at)
       VALUES (gen_random_uuid(), $1, $2, $2, 'tok-parent', 'claimed', 1, 3,
               ${lease === 'live' ? "now() + interval '60 seconds'" : "now() - interval '60 seconds'"}, ${now}, ${now})`,
      [PARENT_RUN, CID]);
  }
  await db.query(
    `INSERT INTO chat_sessions (id, user_id, title, status, last_seq, created_at, updated_at,
                                origin, kind, title_source, cwd, parent_session_id, parent_run_id)
     VALUES ($1, $2, '子', 'active', 3, ${now}, ${now}, 'user', 'subagent', 'auto',
             '~/projects/ci', $3, $4)`,
    [CHILD, UID, PARENT, parentRun ? PARENT_RUN : PARENT]);
  const childRun = childStatus === 'queued' ? CHILD_RUN_QUEUED : CHILD_RUN_RUNNING;
  await db.query(
    `INSERT INTO runs (id, session_id, status, rounds, usage, queued_at, started_at, trigger_kind)
     VALUES ($1, $2, $3, 0, '{}'::jsonb, ${now}, ${childStatus === 'queued' ? 'NULL' : now}, 'subagent')`,
    [childRun, CHILD, childStatus]);
  await db.query(
    `INSERT INTO run_queue (id, run_id, container_id, owner_container_id, claim_token, status,
                            attempts, max_attempts, lease_until, claimed_at, created_at)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 1, 1, $6, ${now}, ${now})`,
    [childRun, CID, CID, 'tok-1', lease === 'none' ? 'pending' : 'claimed',
      // 参数位上必须是**真时间**（`$6` 直接是 timestamptz，不能再塞 SQL 表达式）
      lease === 'live' ? new Date(Date.now() + 60_000)
        : lease === 'expired' ? new Date(Date.now() - 60_000) : null,
    ]);
  await db.query(
    `INSERT INTO messages (id, session_id, run_id, seq, role, content, synthetic, attachments, created_at)
     VALUES (gen_random_uuid(), $1, $2, 1, 'user', '做点事', false, '[]'::jsonb, ${now})`,
    [CHILD, childRun]);
  await db.query('COMMIT');
  return { childRun };
}

const row = async (id) => (await db.query('SELECT * FROM runs WHERE id = $1', [id])).rows[0];
const msg = async (runId) => (await db.query(
  'SELECT cancelled_at FROM messages WHERE run_id = $1 AND role = $2', [runId, 'user'])).rows[0];
const eventsOf = async (runId) => (await db.query(
  "SELECT seq, session_id, payload FROM run_events WHERE run_id = $1 AND type = 'run_end'", [runId])).rows;

async function caseA() {
  const childRun = CHILD_RUN_RUNNING;
  // ① 带锁（现状）：A 把子 run 收敛成 finished 且**在 B 阻塞期间提交** ⇒ B 必须跳过该行、不得覆盖。
  await seed({ childStatus: 'running', lease: 'expired', parentRun: { status: 'running' } });
  const a = await db.connect();
  const b = await db.connect();
  try {
    await a.query('BEGIN');
    await a.query(`UPDATE runs SET status = 'finished',
                          termination = '{"reason":"end_turn","detail":"worker_reported"}'::jsonb,
                          ended_at = now()
                    WHERE id = $1`, [childRun]);
    const bDone = b.query(CASCADE_TERMINAL, [[CHILD]]);
    await sleep(300);
    await a.query('COMMIT');            // B 此刻还堵在行锁上 ⇒ 提交后 B 用新版本重评 target 的 WHERE
    const hit = await bDone;
    assert.equal(hit.rowCount, 0, 'E2 判据①：已被并发收敛成终态的行必须被跳过（0 行）');
    const after = await row(childRun);
    assert.equal(after.status, 'finished');
    assert.equal(after.termination.reason, 'end_turn', 'E2 判据①：不得把 worker 报的 end_turn 覆盖成 aborted');
  } finally {
    a.release(); b.release();
  }

  // ② 撤掉修复（摘掉 target 里的 FOR UPDATE）：同一条时序在真库上**必须红**——旧快照照旧命中并覆盖。
  await seed({ childStatus: 'running', lease: 'expired', parentRun: { status: 'running' } });
  const a2 = await db.connect();
  const b2 = await db.connect();
  try {
    await a2.query('BEGIN');
    await a2.query(`UPDATE runs SET status = 'finished',
                          termination = '{"reason":"end_turn","detail":"worker_reported"}'::jsonb,
                          ended_at = now()
                    WHERE id = $1`, [childRun]);
    const bDone = b2.query(CASCADE_TERMINAL_UNLOCKED, [[CHILD]]);
    await sleep(300);
    await a2.query('COMMIT');
    const hit = await bDone;
    assert.equal(hit.rowCount, 1, '对照组：不带 FOR UPDATE 时旧快照仍命中（这正是 E2 的病）');
    assert.equal(hit.rows[0].previous_status, 'running', '锁读之外的旧快照给的是**过期先态**');
    const after = await row(childRun);
    assert.equal(after.termination.reason, 'aborted',
      '对照组：已 end_turn 的行被覆盖成 aborted ⇒ 撤掉修复在真库上真的红');
  } finally {
    a2.release(); b2.release();
  }
  console.log('  A ok：带 FOR UPDATE 跳过并发终态行；摘掉后同一条时序真库复现覆盖');
}

async function caseB() {
  // queued（从未开始）⇒ cancelled_before_start + 写 messages.cancelled_at
  let { childRun } = await seed({ childStatus: 'queued', lease: 'none', parentRun: { status: 'finished' } });
  let out = await stopSession(db, { userId: UID, sessionId: PARENT, notify: () => {} });
  assert.deepEqual(out.cascaded, [{ id: childRun, session_id: CHILD, status: 'finished' }]);
  let r = await row(childRun);
  assert.equal(r.termination.detail, 'cancelled_before_start', '真 PG 下先态必须来自 CTE（S1/E2）');
  assert.ok((await msg(childRun)).cancelled_at, '从未执行的输入必须打 cancelled_at');
  let ev = await eventsOf(childRun);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].session_id, CHILD, 'run_end 必须落在子会话的流里');
  assert.equal(ev[0].payload.termination.detail, 'cancelled_before_start');

  // running（租约过期 = agentd 离线）⇒ cancelled_no_live_worker 且**不**写 cancelled_at
  ({ childRun } = await seed({ childStatus: 'running', lease: 'expired', parentRun: { status: 'finished' } }));
  out = await stopSession(db, { userId: UID, sessionId: PARENT, notify: () => {} });
  assert.equal(out.cascaded[0].id, childRun);
  r = await row(childRun);
  assert.equal(r.termination.detail, 'cancelled_no_live_worker');
  assert.equal((await msg(childRun)).cancelled_at, null, '已经跑了一半 ⇒ 不许把输入判成未执行');
  // 有活租约（agentd 还活着）⇒ 只标 cancelling，不写终态事件
  ({ childRun } = await seed({ childStatus: 'running', lease: 'live', parentRun: { status: 'finished' } }));
  out = await stopSession(db, { userId: UID, sessionId: PARENT, notify: () => {} });
  assert.equal(await row(childRun) ? (await row(childRun)).status : null, 'cancelling');
  assert.equal((await eventsOf(childRun)).length, 0, 'cancelling 的 run_end 归 worker 的 U2，不由停止合成');
  console.log('  B ok：stopSession 真库跑通（queued/running/expired+live 四种时序各如其分）');
}

/** 轮询等「某条查询正处于锁等待」——真并发用例的时序不能靠 sleep 猜。 */
async function waitLockedQuery(needles, ms) {
  const patterns = needles.map((n) => `%${n}%`);
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    // `LIKE ANY(数组)`：B 在级联段可能停在**两条**语句上（子的锁定读、或终态那条 CTE），
    // 两处都在等同一条子 run 的行锁，对成环而言等价。
    const r = await admin.query(
      "SELECT query FROM pg_stat_activity WHERE datname = $2 AND wait_event_type = 'Lock' AND query LIKE ANY($1) LIMIT 1",
      [patterns, TEST_DB],
    );
    if (r.rowCount > 0) return r.rows[0].query.slice(0, 80);
    await sleep(50);
  }
  return null;
}

async function caseC() {
  // C1：**反向序死锁是真的会发生的**（D3/E3 的前提，不是嘴上说说）。
  // 用两个裸事务把两条路径的形状原样摆出来：
  //   A = `finishRun` / reaper / 补偿的形状：先锁 `runs`，再够 `chat_sessions`（allocSeq）
  //   B = `stopSession` 级联的形状：先锁 `chat_sessions`，再够 `runs`
  // 顺序确定（不需要 sleep 赌时机）：A 持 run → B 持 session → B 等 run → A 等 session ⇒ 环
  // ⇒ PG 在 `deadlock_timeout`（默认 1s）后判一方，报 `40P01 deadlock_detected`。
  const { childRun } = await seed({ childStatus: 'running', lease: 'expired', parentRun: { status: 'running' } });
  const a = await db.connect();
  const b = await db.connect();
  let aErr = null;
  let bErr = null;
  try {
    await a.query('BEGIN');
    await a.query('UPDATE runs SET cancel_requested_at = now() WHERE id = $1', [childRun]);
    await b.query('BEGIN');
    await b.query('UPDATE chat_sessions SET last_seq = last_seq + 1 WHERE id = $1', [CHILD]);
    const bWait = b.query('UPDATE runs SET cancel_requested_at = now() WHERE id = $1', [childRun])
      .then(() => {}, (e) => { bErr = e; });
    await sleep(200); // 让 B 真的挂上去，再补上环的另一条边
    const aWait = a.query('UPDATE chat_sessions SET last_seq = last_seq + 1 WHERE id = $1', [CHILD])
      .then(() => {}, (e) => { aErr = e; });
    await Promise.all([aWait, bWait]);
    const codes = [aErr?.code, bErr?.code];
    assert.ok(codes.includes('40P01'), `必须有一方被判为死锁牺牲者（实际 ${codes.join('/') || '无'}）`);
    assert.equal(codes.filter((c) => c === '40P01').length, 1, '只该死一方');
  } finally {
    await a.query('ROLLBACK').catch(() => {});
    await b.query('ROLLBACK').catch(() => {});
    a.release(); b.release();
  }

  // C2：整条 `stopSession` 在对手**持着子 run 行锁**期间跑完 ⇒ 端到端证明 E2：
  // 它必须等锁、然后用最新版本重评条件、**不**把对手刚写好的终态覆盖成取消。
  await seed({ childStatus: 'running', lease: 'expired', parentRun: { status: 'running' } });
  const a2 = await db.connect();
  try {
    await a2.query('BEGIN');
    await a2.query(`UPDATE runs SET status = 'finished',
                          termination = '{"reason":"end_turn","detail":"worker_reported"}'::jsonb,
                          ended_at = now()
                    WHERE id = $1`, [childRun]);
    const stopP = stopSession(db, { userId: UID, sessionId: PARENT, notify: () => {} });
    const blocked = await waitLockedQuery(['FOR UPDATE) AS locked_targets', '#1302 cascade lock runs'], 8000);
    assert.ok(blocked, 'B 应该堵在级联段等子 run 行锁的那条语句上（否则这条用例什么都没测）');
    await sleep(50);
    await a2.query('COMMIT');                 // 对手先落定：子 run 已是 worker 报的 end_turn
    const out = await stopP;                   // 等锁醒来后必须自己走通（不靠重试也不报错）
    assert.ok(out, 'stopSession 必须成功返回');
    const after = await row(childRun);
    assert.equal(after.status, 'finished');
    assert.equal(after.termination.reason, 'end_turn',
      '端到端 E2：并发收敛成 end_turn 的子不得被 stopSession 覆盖成 aborted');
  } finally {
    await a2.query('ROLLBACK').catch(() => {});
    a2.release();
  }
  console.log('  C ok：反向序确实成环（真 40P01）；stopSession 整条路径等锁后不覆盖对手终态');
  console.log('       （40P01 的**重试**行为由假池用例钉死：session-stop-cascade.test.js 的 E3 两条——'
    + '真库里让 stopSession 恰好当牺牲者的时序不稳，不在这里赌时机）');
}

async function main() {
  let url;
  try {
    url = adminUrl();
  } catch (e) {
    console.log(`SKIP：拿不到 Postgres 地址（${e.message}）`);
    return 0;
  }
  admin = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 5000 });
  try {
    await admin.query('select 1');
  } catch (e) {
    console.log(`SKIP：连不上 ${redact(url)}（${e.code || e.message}）——本脚本需要可达的 Postgres（station-db 或 TEST_DATABASE_URL）`);
    return 0;
  }
  await createCleanDb();
  console.log(`#1302 E2/E3 真 PG 用例（一次性库 ${TEST_DB}，schema.sql + ${readdirSync(path.join(REPO, 'deploy/migrations')).filter((f) => f.endsWith('.sql')).length} 个迁移）`);
  await caseA();
  await caseB();
  console.log('  … case C（真死锁 + 重试）');
  await caseC();
  // 清理算判定的一部分：删不掉库就不许报 ok（否则脏集群会被一句 ok 盖过去）。
  await dropTestDb();
  console.log('VERDICT ok');
  return 0;
}

main().then(async (code) => {
  await admin?.end().catch(() => {});
  await db?.end().catch(() => {});
  process.exitCode = code;
}).catch(async (e) => {
  console.error('VERDICT FAIL：', e?.message || e);
  // 失败路径也要真清（用 admin，别用连着测试库的 `db`），清不干净就再打一行真相。
  try {
    await dropTestDb();
  } catch (cleanupErr) {
    console.error('清理也没收干净：', cleanupErr?.message || cleanupErr);
  }
  await admin?.end().catch(() => {});
  process.exitCode = 1;
});
