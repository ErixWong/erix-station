// fix-270102-32 B1（§8.6 入队点复验）：绑定了应用主体（subject_type='application'）的可写会话，
// 在 postMessage 入队新 run 的**同一事务**里复验应用现状——归档/注销立即对既有会话生效
// （copilot 验收复现：扫描前建并经扫描回填的旧会话，归档对应应用后发消息仍能入队新 run）。
// PR #1420 评审 B1（测试假绿修复）：fetchSession 的 SELECT 投影**没有** `subject_id`/`mode` 两列，
// 旧假 client 却把 `...sessionExtra`（含 subject_id）塞进 FOR UPDATE 分支——真实 SQL 永不投影这一列，
// 于是「闸」读的是假 fixture 才存在的字段，整段闸是死代码也能全绿。现在的假 pool **照真实投影建模**：
// subject_id/mode 只出自闸的「事务内现查」那条 SELECT（ro 闸与 B1 闸共用形状），并以 appQueries /
// gateSqls 钉「闸真的执行、真的查了 applications」。器械复用 coach-side-effects.test.js 的
// postMessage 内存派发口径（未认识的 SQL 一律抛错=假绿红线）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { postMessage } from '../src/sessions.js';
import { fakeTranscriptRounds } from './fake-transcript-rounds.js';
import { createUserActivityWorld } from './fake-user-activity.js';

const USER_ID = 'u1';
const APP_ID = 'app_23456789abcdefgh';
const SESSION_ID = '11111111-1111-4111-8111-111111111111';

/**
 * 内存驱动一条完整 postMessage 事务。
 * @param {object} opts
 * @param {object} opts.sessionExtra 会话主体 fixture：`subject_type` 进 fetchSession 行（真实投影**含**它）；
 *        `subject_id`/`mode` 只进闸的事务内现查（真实 fetchSession 投影**不含**这两列）。
 * @param {object|null} opts.app applications 行 fixture（null ⇒ 查无此行）
 * @param {object} opts.sink 出参（抛出后仍可见）：written / fetchSql / gateSqls
 */
async function runPostMessage({ sessionExtra = {}, app = { owner_user_id: USER_ID, status: 'active' }, sink = {} } = {}) {
  const rounds = fakeTranscriptRounds({});
  const userActivity = createUserActivityWorld({ users: [{ id: USER_ID, last_activity_at: null }] });
  const written = { messages: 0, runs: 0, runQueue: 0, appQueries: 0 };
  const gateSqls = [];
  sink.written = written;
  sink.gateSqls = gateSqls;

  const client = {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [] };
      if (s.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (s.includes('FROM chat_sessions s') && s.includes('FOR UPDATE')) {
        // 真实 fetchSession 投影形状（评审 B1 假绿根源修复）：**没有** subject_id/mode 两列，
        // 只有 subject_type 在投影里。投影形状另由测试体对 sink.fetchSql 钉住。
        sink.fetchSql = s;
        return {
          rows: [{
            id: SESSION_ID, user_id: USER_ID, project_id: null, cwd: `~/projects/${APP_ID}`,
            title: 't', model: null, status: 'active', last_seq: 0,
            origin: 'human', kind: null, parent_session_id: null, parent_run_id: null,
            subject_type: sessionExtra.subject_type ?? null,
          }],
        };
      }
      if (s.includes('SELECT subject_type, subject_id, mode FROM chat_sessions WHERE id')) {
        // 闸的事务内现查（ro 闸 / B1 闸共用）：subject_id/mode 的**唯一**来源。
        gateSqls.push(s);
        return { rows: [{ subject_type: sessionExtra.subject_type ?? null, subject_id: sessionExtra.subject_id ?? null, mode: sessionExtra.mode ?? null }] };
      }
      if (s.includes('FROM runs WHERE session_id')) return { rows: [] };
      if (s.includes('FROM applications')) {
        written.appQueries += 1;
        return { rows: app ? [app] : [] };
      }
      if (s.includes('SELECT fde_name FROM users WHERE id')) return { rows: [{ fde_name: 'alice' }] };
      if (s.includes('FROM containers')) return { rows: [{ id: 'c1' }] };
      if (s.includes('UPDATE chat_sessions SET last_seq')) return { rows: [{ last_seq: 1 }] };
      if (s.startsWith('INSERT INTO messages')) {
        written.messages += 1;
        return { rows: [{ id: 'm1', seq: Number(params[1]), role: 'user', content: '', synthetic: false, created_at: new Date('2026-11-20T00:00:00.000Z'), attachments: '[]' }] };
      }
      const roundHit = rounds.query(sql, params);
      if (roundHit) return roundHit;
      if (s.startsWith('INSERT INTO runs')) { written.runs += 1; return { rows: [{ id: 'r1', status: 'queued', trigger_kind: 'user_send' }] }; }
      if (s.startsWith('INSERT INTO run_queue')) { written.runQueue += 1; return { rows: [] }; }
      if (s.startsWith('UPDATE messages SET run_id')) return { rows: [] };
      const activityHit = userActivity.query(sql, params);
      if (activityHit) return activityHit;
      if (s.includes('notify_blocked_at')) return { rows: [], rowCount: 0 };
      throw new Error(`unexpected SQL: ${sql}`);
    },
    release() {},
  };
  const pool = {
    async query(sql, params = []) {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (!/^SELECT 1 FROM fde_llm_bindings b\b/.test(s)) throw new Error(`unexpected pool SQL: ${sql}`);
      return { rows: [{ '?column?': 1 }] };
    },
    connect: async () => client,
  };
  const posted = await postMessage(pool, { userId: USER_ID, sessionId: SESSION_ID, content: '继续', attachments: [] });
  return { posted, written };
}

const bound = { subject_type: 'application', subject_id: APP_ID, mode: 'writable' };

test('B1 闸：绑应用主体的会话，应用已归档 ⇒ 409 subject_archived，零写入（不留消息/run/队列半截账）；且钉闸真的执行过（查了 chat_sessions 现投影 + applications）', async () => {
  const sink = {};
  await assert.rejects(
    () => runPostMessage({ sessionExtra: bound, app: { owner_user_id: USER_ID, status: 'archived' }, sink }),
    (e) => e.code === 'subject_archived' && e.httpStatus === 409 && e.details.subject_type === 'application' && e.details.subject_id === APP_ID,
  );
  // 假绿修复的钉子：死代码形态（闸不执行）下这两条必为 0 —— 「归档仍能入队」的原缺陷在 HEAD 上正是这样溜过旧测试的。
  assert.equal(sink.gateSqls.length, 1, '闸必须在事务内现查 subject 三列（fetchSession 投影里没有 subject_id）');
  assert.equal(sink.written.appQueries, 1, '闸真的查了 applications');
  assert.equal(sink.written.messages, 0, '拒绝不留消息');
  assert.equal(sink.written.runs, 0, '拒绝不留 run');
  assert.equal(sink.written.runQueue, 0, '拒绝不留队列行');
});

test('B1 闸：主体应用行不存在（硬删/账不一致）⇒ 404 subject_not_found（fail-closed）', async () => {
  const sink = {};
  await assert.rejects(
    () => runPostMessage({ sessionExtra: bound, app: null, sink }),
    (e) => e.code === 'subject_not_found' && e.httpStatus === 404,
  );
  assert.equal(sink.written.appQueries, 1, '404 支同样出自真查');
});

test('B1 闸：会话人不拥有该应用（主体漂移）⇒ 403 subject_forbidden', async () => {
  const sink = {};
  await assert.rejects(
    () => runPostMessage({ sessionExtra: bound, app: { owner_user_id: 'someone-else', status: 'active' }, sink }),
    (e) => e.code === 'subject_forbidden' && e.httpStatus === 403,
  );
  assert.equal(sink.written.appQueries, 1);
});

test('B1 闸：本人 + active 应用 ⇒ 放行，正常入队（复验闸不添堵）', async () => {
  const { posted, written } = await runPostMessage({ sessionExtra: bound });
  assert.equal(posted.run.id, 'r1', 'run 正常入队');
  assert.equal(written.appQueries, 1, '复验只查一次 applications');
  assert.equal(written.runs, 1);
  assert.equal(written.runQueue, 1);
});

test('fetchSession 投影形状钉子：真实 SELECT 不含 subject_id/mode（假 pool 的形状必须继续照它建模）', async () => {
  const sink = {};
  await runPostMessage({ sessionExtra: {}, sink });
  assert.match(sink.fetchSql, /s\.subject_type/, 'subject_type 在投影里（外层圈定判据用得上）');
  assert.ok(!sink.fetchSql.includes('subject_id'), 'fetchSession 投影不得含 subject_id（若热路径将来加列，须同步改本假与闸）');
});

test('B1 闸：subject_type=application 但现查 subject_id 为 NULL（迁移前/宏 null-cwd 态）⇒ 不查注册表不拦（现状不变），但闸本体确实跑了——与「死代码」可区分', async () => {
  const sink = {};
  const { posted } = await runPostMessage({ sessionExtra: { subject_type: 'application' }, app: { owner_user_id: USER_ID, status: 'archived' }, sink });
  assert.equal(posted.run.id, 'r1', '无主体 ⇒ 放行（闸只管已绑主体的会话）');
  assert.equal(sink.gateSqls.length, 1, '闸确实执行了现查（死代码形态下这里是 0）');
  assert.equal(sink.written.appQueries, 0, '现查无主体 ⇒ 不查 applications');
});

test('B1 闸：无主体旧会话（fetchSession 行 subject_type NULL）连现查都不发（外层圈定，未绑主体零开销）', async () => {
  const sink = {};
  const { posted, written } = await runPostMessage({ sessionExtra: {}, sink });
  assert.equal(posted.run.id, 'r1');
  assert.equal(sink.gateSqls.length, 0, '未过 subject_type 圈定 ⇒ 一条额外 SQL 都不发');
  assert.equal(written.appQueries, 0, '未绑主体的会话不查注册表（闸只圈已绑会话）');
});
