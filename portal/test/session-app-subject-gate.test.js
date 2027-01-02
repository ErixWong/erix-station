// fix-270102-32 B1（§8.6 入队点复验）：绑定了应用主体（subject_type='application'）的可写会话，
// 在 postMessage 入队新 run 的**同一事务**里复验应用现状——归档/注销立即对既有会话生效
// （copilot 验收复现：扫描前建并经扫描回填的旧会话，归档对应应用后发消息仍能入队新 run）。
// 器械复用 coach-side-effects.test.js 的 postMessage 内存派发口径（未认识的 SQL 一律抛错=假绿红线）。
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
 * @param {object|null} opts.sessionExtra 追加进 fetchSession 行的列（subject_type/subject_id/mode 等）
 * @param {object|null} opts.app applications 行的fixture（null ⇒ 查无此行）
 */
async function runPostMessage({ sessionExtra = {}, app = { owner_user_id: USER_ID, status: 'active' } }) {
  const rounds = fakeTranscriptRounds({});
  const userActivity = createUserActivityWorld({ users: [{ id: USER_ID, last_activity_at: null }] });
  const written = { messages: 0, runs: 0, runQueue: 0, appQueries: 0 };

  const client = {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [] };
      if (s.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (s.includes('FROM chat_sessions s') && s.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: SESSION_ID, user_id: USER_ID, project_id: null, cwd: `~/projects/${APP_ID}`,
            title: 't', model: null, status: 'active', last_seq: 0,
            origin: 'human', kind: null, ...sessionExtra,
          }],
        };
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

test('B1 闸：绑应用主体的会话，应用已归档 ⇒ 409 subject_archived，零写入（不留消息/run/队列半截账）', async () => {
  await assert.rejects(
    () => runPostMessage({ sessionExtra: bound, app: { owner_user_id: USER_ID, status: 'archived' } }),
    (e) => e.code === 'subject_archived' && e.httpStatus === 409 && e.details.subject_type === 'application' && e.details.subject_id === APP_ID,
  );
});

test('B1 闸：主体应用行不存在（硬删/账不一致）⇒ 404 subject_not_found（fail-closed）', async () => {
  await assert.rejects(
    () => runPostMessage({ sessionExtra: bound, app: null }),
    (e) => e.code === 'subject_not_found' && e.httpStatus === 404,
  );
});

test('B1 闸：会话人不拥有该应用（主体漂移）⇒ 403 subject_forbidden', async () => {
  await assert.rejects(
    () => runPostMessage({ sessionExtra: bound, app: { owner_user_id: 'someone-else', status: 'active' } }),
    (e) => e.code === 'subject_forbidden' && e.httpStatus === 403,
  );
});

test('B1 闸：本人 + active 应用 ⇒ 放行，正常入队（复验闸不添堵）', async () => {
  const { posted, written } = await runPostMessage({ sessionExtra: bound });
  assert.equal(posted.run.id, 'r1', 'run 正常入队');
  assert.equal(written.appQueries, 1, '复验只查一次 applications');
  assert.equal(written.runs, 1);
  assert.equal(written.runQueue, 1);
});

test('B1 闸：无主体旧会话（subject_type NULL，迁移前/宏 null-cwd 态）不触发复验（现状逐字不变）', async () => {
  const { posted, written } = await runPostMessage({});
  assert.equal(posted.run.id, 'r1');
  assert.equal(written.appQueries, 0, '未绑主体的会话不查注册表（闸只圈已绑会话）');
});
