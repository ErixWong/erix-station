// coach S2b（工单 feat-261130-17）：进度教练「读侧副作用」共享路径的判据。
// 覆盖 docs/design/coach.md §7：平台替用户说的话（synthetic 锚点行）要能在 transcript 之外
// 自带正文、且不污染用户活动位 / AI 改名上文 / 自动改名计数；run task 取文路径不许被切断。
// 器械复用本仓既有件：fake-pool.FakePool / fake-session-text（投影仿真）/
// fake-transcript-rounds / fake-user-activity；postMessage 事务的内存派发照 llm.test.js:734 口径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { postMessage, stopSession, archiveSession } from '../src/sessions.js';
import { fetchUserTextTurns, fetchInputTextByMessageId } from '../src/session-text.js';
import { createSessionTextHandler, inputTranscriptRow } from './fake-session-text.js';
import { fakeTranscriptRounds } from './fake-transcript-rounds.js';
import { createUserActivityWorld } from './fake-user-activity.js';

const USER_ID = 'u1';
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const NUDGE = '平台进度教练：这个会话已空闲一段时间，还差一个回归用例，要继续吗？';

// ---------------------------------------------------------------------------
// ① ② —— postMessage 的 synthetic 选项（消息行 / 响应体 / 用户活动位 / transcript）
// ---------------------------------------------------------------------------

/**
 * 内存驱动一条完整的 postMessage 事务：记录 messages INSERT 的入参（→ 合成行正文/标志）、
 * 用户活动位写入次数、transcript 输入行。未覆盖的 SQL 一律抛错（本仓假池红线，不许静默吞掉=假绿）。
 * @param {object} [opts]
 * @param {boolean} [opts.synthetic] 传给 postMessage 的 synthetic 选项
 * @param {string} opts.content 消息正文
 */
async function runPostMessage({ synthetic }) {
  const content = NUDGE;
  const rounds = fakeTranscriptRounds({});
  const userActivity = createUserActivityWorld({ users: [{ id: USER_ID, last_activity_at: null }] });
  let insertedMessage = null;

  const client = {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [] };
      if (s.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (s.includes('FROM chat_sessions s') && s.includes('FOR UPDATE')) {
        // 标题非空 ⇒ 跳过 postMessage 的「首条消息截断默认标题」分支（那是另一条链路，本片不测）。
        return { rows: [{ id: SESSION_ID, user_id: USER_ID, project_id: null, cwd: '~/projects/p', title: 't', model: null, status: 'active', last_seq: 0 }] };
      }
      if (s.includes('FROM runs WHERE session_id')) return { rows: [] };
      if (s.includes('SELECT fde_name FROM users WHERE id')) return { rows: [{ fde_name: 'alice' }] };
      if (s.includes('FROM containers')) return { rows: [{ id: 'c1' }] };
      if (s.includes('UPDATE chat_sessions SET last_seq')) return { rows: [{ last_seq: 1 }] };
      if (s.startsWith('INSERT INTO messages')) {
        // 两条形状（见 sessions.js ①）：
        //  合成路带 `synthetic` 列，params = [session_id, seq, attachments, content]
        //  默认路逐字沿用现状，params = [session_id, seq, attachments]，content 恒为空串字面量
        const isSyntheticSql = /synthetic/i.test(s);
        insertedMessage = {
          id: 'm1',
          seq: Number(params[1]),
          role: 'user',
          content: isSyntheticSql ? params[3] : '',
          synthetic: isSyntheticSql,
          created_at: new Date('2026-10-12T00:00:00.000Z'),
        };
        return { rows: [{ ...insertedMessage, attachments: '[]' }] };
      }
      const roundHit = rounds.query(sql, params);
      if (roundHit) return roundHit;
      if (s.startsWith('INSERT INTO runs')) return { rows: [{ id: 'r1', status: 'queued', trigger_kind: 'user_send' }] };
      if (s.startsWith('INSERT INTO run_queue')) return { rows: [] };
      if (s.startsWith('UPDATE messages SET run_id')) return { rows: [] };
      const activityHit = userActivity.query(sql, params);
      if (activityHit) return activityHit;
      // issue #1303 T10 评审 P1-3：`notify_blocked_at` 的落挡/解挡 UPDATE（本文件不断言它，
      // 但它出现在 postMessage/stopSession 的事务里 ⇒ 严格分派的假池必须认得）。
      if (s.includes("notify_blocked_at")) return { rows: [], rowCount: 0 };
      throw new Error(`unexpected SQL: ${sql}`);
    },
    release() {},
  };
  const pool = {
    // LLM 上游预检走 pool.query（事务前）；给「上游已配好」这条前置条件。
    async query(sql, params = []) {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (!/^SELECT 1 FROM fde_llm_bindings b\b/.test(s)) throw new Error(`unexpected pool SQL: ${sql}`);
      return { rows: [{ '?column?': 1 }] };
    },
    connect: async () => client,
  };

  const opts = { userId: USER_ID, sessionId: SESSION_ID, content, attachments: [] };
  if (synthetic !== undefined) opts.synthetic = synthetic;
  const posted = await postMessage(pool, opts);
  return { posted, insertedMessage, userActivity, rounds };
}

test('① postMessage(synthetic:true)：messages 行写正文+synthetic、响应回显 synthetic、不回写用户活动位、transcript 输入行仍写', async () => {
  const { posted, insertedMessage, userActivity, rounds } = await runPostMessage({ synthetic: true });

  // 合成行正文取自锚点自身（读侧 session-view.js:810 的口径）
  assert.equal(insertedMessage.synthetic, true, 'messages 行 synthetic === true');
  assert.equal(insertedMessage.content, NUDGE, '合成行 content = 正文（不是空串）');

  // 响应体回显本次的 synthetic（不再硬编码 false）
  assert.equal(posted.message.synthetic, true, '响应 payload synthetic === true');
  assert.equal(posted.message.content, NUDGE, '响应仍回显正文');

  // 用户活动位语义是「用户按下发送那一刻」⇒ 平台替说的话不写
  assert.equal(userActivity.writes.length, 0, 'synthetic 不回写 users.last_activity_at');

  // run 仍要能看见这条输入：#261231-09（方案 C）预写改 pending ⇒ 输入落 events 通道的
  // `input-pending` 行（不再是 transcript_rounds 的 `:input:` 轮）；claim ticket 取文读的就是它。
  const pending = rounds.channels.events.filter((e) => e.kind === 'input-pending');
  assert.equal(pending.length, 1, '合成输入落为一条 input-pending 事件（transcript 写入被发起）');
  assert.equal(pending[0].event_key, 'input-pending:m1', 'eventKey = input-pending:<messageId>');
  assert.equal(pending[0].payload.message.content[0].text, NUDGE, 'pending 事件正文 = 合成正文');
});

test('① postMessage（不传 synthetic）：synthetic=false、content 空串、回写用户活动位（现状逐字不变）', async () => {
  const { posted, insertedMessage, userActivity } = await runPostMessage({});

  assert.equal(insertedMessage.synthetic, false, '默认行 synthetic === false');
  assert.equal(insertedMessage.content, '', '默认行 content 恒为空串（锚点降级，正文只在 transcript）');
  assert.equal(posted.message.synthetic, false, '响应 payload synthetic === false');
  assert.equal(posted.message.content, NUDGE, '响应仍回显请求正文（前端渲染气泡）');
  assert.equal(userActivity.writes.length, 1, '默认路径照旧写一次 users.last_activity_at');
});

// ---------------------------------------------------------------------------
// ② ③ —— fetchUserTextTurns 排除合成锚点；fetchInputTextByMessageId 不受影响
// ---------------------------------------------------------------------------

/** 一个只服务 session-text 三条取数 SQL 的执行器（不认识的 SQL 响亮失败）。 */
function textExecutor({ messages, transcriptRows }) {
  const handler = createSessionTextHandler({ messages, transcriptRows, sessionId: SESSION_ID });
  return {
    async query(sql, params = []) {
      const hit = handler(sql.replace(/\s+/g, ' ').trim(), params);
      if (!hit) throw new Error(`unexpected session-text SQL: ${sql}`);
      return hit;
    },
  };
}

test('② fetchUserTextTurns：跳过 synthetic 锚点，只返回非合成那条的正文', async () => {
  const messages = [
    { id: 'm1', session_id: SESSION_ID, run_id: 'r1', seq: 1, role: 'user', synthetic: false, content: '真实用户输入', attachments: [] },
    { id: 'm2', session_id: SESSION_ID, run_id: null, seq: 2, role: 'user', synthetic: true, content: NUDGE, attachments: [] },
  ];
  const transcriptRows = [
    inputTranscriptRow({ sessionId: SESSION_ID, messageId: 'm1', text: '真实用户输入', round: 1 }),
  ];
  const executor = textExecutor({ messages, transcriptRows });

  const turns = await fetchUserTextTurns(executor, { sessionId: SESSION_ID });
  assert.equal(turns.length, 1, '只返回非合成锚点（合成锚点被跳过）');
  assert.equal(turns[0].messageId, 'm1', '返回的是非合成那条');
  assert.equal(turns[0].text, '真实用户输入', '取到非合成锚点的正文');
});

test('② fetchInputTextByMessageId：对 synthetic 锚点仍返回正文（run task 取文路径不断）', async () => {
  // 合成督促作为 run task 的输入：appendUserInputTurn 写了它的 :input: 行 ⇒ claim 取文必须仍拿得到。
  const transcriptRows = [
    inputTranscriptRow({ sessionId: SESSION_ID, messageId: 'm2', text: NUDGE, round: 0 }),
  ];
  const executor = textExecutor({ messages: [], transcriptRows });
  const text = await fetchInputTextByMessageId(executor, { sessionId: SESSION_ID, messageId: 'm2' });
  assert.equal(text, NUDGE, '合成锚点的输入文本仍能从 transcript 取回（不受 synthetic 过滤影响）');
});

// ---------------------------------------------------------------------------
// ③ —— session-title.js 的新 user 计数 SQL 排除合成行
// ---------------------------------------------------------------------------

test('③ session-title.js 的新 user 轮计数 SQL 含 `synthetic = false`（合成行不触发自动改名）', async () => {
  const src = await readFile(new URL('../src/session-title.js', import.meta.url), 'utf8');
  const normalized = src.replace(/\s+/g, ' ');
  assert.ok(
    normalized.includes("FROM messages WHERE session_id = $1 AND role = 'user' AND seq > $2 AND synthetic = false"),
    '计数 SQL 末尾必须带 `AND synthetic = false`',
  );
});

// ---------------------------------------------------------------------------
// ④ ⑤ —— stopSession / archiveSession 在收口事务里关教练
// ---------------------------------------------------------------------------

/**
 * 记录型 session 事务 fake：驱动 stopSession / archiveSession 走到 COMMIT，并原样记下每条 SQL。
 * 只保证「能走到收口」（killedQueued 命中一行 run ⇒ 不误 409）；本判据只读记录到的 SQL。
 */
function recordingSessionPool() {
  const sqls = [];
  const sessionRow = {
    id: SESSION_ID, user_id: USER_ID, project_id: null, cwd: '~/projects/p',
    title: '既有标题', title_source: 'manual', model: null, status: 'active', last_seq: 10,
    created_at: new Date('2026-10-01T00:00:00.000Z'), updated_at: new Date('2026-10-01T00:00:00.000Z'),
  };
  const client = {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      sqls.push({ sql: s, params });
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s)) return { rows: [] };
      if (s.includes('FROM chat_sessions s') && s.includes('FOR UPDATE')) return { rows: [sessionRow] };
      if (s.includes('FROM runs WHERE session_id')) return { rows: [] }; // archiveSession 活跃 run 检查：无活跃
      if (s.includes('UPDATE runs') && s.includes("SET status = 'finished'")) return { rows: [{ id: 'r1' }] }; // stop 第1步命中
      if (s.includes('UPDATE runs') && s.includes("SET status = 'cancelling'")) return { rows: [{ id: 'r1' }] };
      if (s.startsWith('UPDATE messages SET cancelled_at')) return { rows: [] };
      if (s.startsWith('UPDATE run_queue')) return { rows: [{ attempts: 1 }] };
      if (s.includes('UPDATE chat_sessions SET last_seq')) return { rows: [{ last_seq: 11 }] }; // allocSeq
      if (s.startsWith('INSERT INTO run_events')) return { rows: [] };
      if (s.startsWith('UPDATE chat_sessions SET status')) return { rows: [] }; // archived
      if (s.startsWith('UPDATE session_coach')) return { rows: [] };
      // issue #1303 T10：本文件同样不测通知 outbox（判据还是「关教练那条 SQL 在哪个事务里」）：
      // 读写都空返回 ⇒ 新增的两条 SQL 对本文件是 no-op（但**必须出现在 sqls 里**，见下面那条断言）。
      if (s.includes("subagent_run_notifications")) return { rows: [], rowCount: 0 };
      if (s.includes("FROM runs r JOIN chat_sessions s ON s.id = r.session_id")) return { rows: [], rowCount: 0 };
      // issue #1302：本文件的会话没有子会话（判据是「关教练那条 SQL 在哪个事务里」）：
      // 级联停子读与归档子守卫都返回空 ⇒ 两段新逻辑对本文件是 no-op。
      if (s.includes('#1302 cascade')) return { rows: [], rowCount: 0 };
      if (s.includes('#1302 archive child guard')) return { rows: [{ active_children: 0 }], rowCount: 1 };
      // issue #1303 T10 评审 P1-3：停父/归档落的 `notify_blocked_at`（本不断言它，但它在同一事务里）。
      if (s.includes("notify_blocked_at")) return { rows: [], rowCount: 0 };
      throw new Error(`unexpected SQL: ${sql}`);
    },
    release() {},
  };
  return { pool: { connect: async () => client }, sqls };
}

test('④⑤ stopSession / archiveSession 在收口事务里发 UPDATE session_coach（user_stop / archived）', async () => {
  // ④ 用户按停止 ⇒ disabled_reason='user_stop'，且在 COMMIT 之前（同一个收口事务）
  const stop = recordingSessionPool();
  const stopped = await stopSession(stop.pool, { userId: USER_ID, sessionId: SESSION_ID });
  assert.ok(stopped.run, 'stopSession 正常返回');
  const stopCoach = stop.sqls.filter((e) => e.sql.includes('UPDATE session_coach'));
  assert.equal(stopCoach.length, 1, 'stopSession 发且仅发一条 session_coach 关教练 UPDATE');
  assert.match(stopCoach[0].sql, /SET enabled = false, disabled_reason = 'user_stop', nudge_count = 0, updated_at = now\(\)/);
  assert.match(stopCoach[0].sql, /WHERE session_id = \$1 AND enabled/);
  assert.deepEqual(stopCoach[0].params, [SESSION_ID]);
  const stopCoachIdx = stop.sqls.findIndex((e) => e.sql.includes('UPDATE session_coach'));
  const stopCommitIdx = stop.sqls.findIndex((e) => e.sql === 'COMMIT');
  assert.ok(stopCoachIdx !== -1 && stopCommitIdx !== -1 && stopCoachIdx < stopCommitIdx,
    'session_coach 更新在 COMMIT 之前（同一事务，不是事后另开连接）');

  // ⑤ 会话归档 ⇒ disabled_reason='archived'
  const arch = recordingSessionPool();
  const archived = await archiveSession(arch.pool, { userId: USER_ID, sessionId: SESSION_ID });
  assert.deepEqual(archived, { archived: true });
  const archCoach = arch.sqls.filter((e) => e.sql.includes('UPDATE session_coach'));
  assert.equal(archCoach.length, 1, 'archiveSession 发且仅发一条 session_coach 关教练 UPDATE');
  assert.match(archCoach[0].sql, /SET enabled = false, disabled_reason = 'archived', nudge_count = 0, updated_at = now\(\)/);
  assert.match(archCoach[0].sql, /WHERE session_id = \$1 AND enabled/);
  const archCoachIdx = arch.sqls.findIndex((e) => e.sql.includes('UPDATE session_coach'));
  const archCommitIdx = arch.sqls.findIndex((e) => e.sql === 'COMMIT');
  assert.ok(archCoachIdx !== -1 && archCommitIdx !== -1 && archCoachIdx < archCommitIdx,
    '归档的 session_coach 更新也在 COMMIT 之前');
});
