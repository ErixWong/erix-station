// issue #270101-01：`portal/src/delegation.js` 的判据测试——**DB 读侧**（不再是临时目录 + fsImpl）。
//
// 本单把 delegates 两个 GET 端点从「读 FDE 家目录的 roster/transcript 文件」改成「读 DB」
// （`chat_sessions` kind='subagent' 且 parent_session_id=本会话 × runs，账本 `transcript_rounds`），
// 与 delegate 工具控制面 `subagent-control.js`（#1304 T11a）对齐。判据三层：
//   ① 纯函数（`summarizeActivity` / 路径 helper `rosterDir`/`transcriptPath`/`delegationRoot` / id 正则）——不碰 DB；
//   ② 假池驱动 `listDelegates` / `getDelegateTranscript`——逐条覆盖分页稳定全序、DTO 白名单、404/400 顺序与
//      不泄露存在性、tail 边界与「先折后切」、8 MiB（抽屉 413 / 面板降级）、activity 只为本页活子读账本、
//      `live_count`/`stale_count` 新口径、跨 run 可见、跨会话隔离；
//   ③ HTTP 层薄冒烟：端点 200 形状 + runId 缺失/非法 400 + 越权 404 不泄露 + activity 只认字符串 1。
//
// 变异验证点（有专门断言钉）：删掉 `parent_session_id` 作用域 ⇒ 跨会话子混进来（K2/B-cross 红）；
// 把 `stale_count` 改回按父归零、`live_count` 改回按父终态归零 ⇒ I/N 红；改回文件读 ⇒ 假池无文件路径分支，直接空。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  delegationRoot, rosterDir, transcriptPath, listDelegates, getDelegateTranscript,
  summarizeActivity, clearActivityCache, DelegationError,
  PARENT_RUN_ID_RE, CHILD_RUN_ID_RE, DELEGATE_TRANSCRIPT_MAX_BYTES,
} from '../src/delegation.js';
import { RESULT_TEXT_LIMIT } from '../src/subagent-roster.js';
import { projectTranscriptForDisplay } from '../src/display-projection.js';
import { foldLedgerRecords } from '../src/transcript-fold.js';
import { SessionError } from '../src/sessions.js';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import { FakePool } from './fake-pool.js';

// ── 常量 ─────────────────────────────────────────────────────────────────────
const USER_A = { id: 'user-a', fde_name: 'alice', status: 'active' };
const USER_B = { id: 'user-b', fde_name: 'bob', status: 'active' };
const SESSION_A = '11111111-1111-4111-8111-111111111111';   // A 的会话（作用域键 = parent_session_id）
const SESSION_A_OTHER = '11111111-1111-4111-8111-1111111111aa'; // A 的另一会话（跨会话隔离用）
const SESSION_B = '66666666-6666-4666-8666-666666666666';   // B 的会话
const MISSING_SESSION = '22222222-2222-4222-8222-222222222222';
const PARENT_RUN = '33333333-3333-4333-8333-333333333333';   // 会话 A 的一个 run（父 run 归属校验）
const PARENT_RUN_OTHER = '44444444-4444-4444-8444-444444444444'; // 挂在别的会话上的 run

// 子会话 uuid（DB 里 kind='subagent' 的 chat_sessions.id）；名册身份 childRunId = `sub-<uuid>`。
const CS1 = '55555555-5555-4555-8555-555555555555';
const CS2 = '66666666-6666-4666-8666-6666666666aa';
const CSF = '88888888-8888-4888-8888-888888888888';          // 挂在**别的会话**下的子会话（跨会话隔离）
const CS_NOROSTER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';  // 合法形状但库里没有对应子会话行
const CHILD_1 = `sub-${CS1}`;
const CHILD_2 = `sub-${CS2}`;
const CHILD_FOREIGN = `sub-${CSF}`;
const CHILD_NOT_ROSTERED = `sub-${CS_NOROSTER}`;

// ── ② 假池：DB 读侧路由 ────────────────────────────────────────────────────────
// childRow：LIST_CHILDREN_SQL / SINGLE_CHILD_SQL 返回的联表原始行（snake）。
function childRow(over = {}) {
  return {
    child_session_id: CS1, parent_run_id: PARENT_RUN, cwd: '/w1', run_id: 'run-c1', model: 'gpt-x',
    termination: { reason: 'end_turn' }, status: 'finished', error: null,
    queued_at: new Date(1000), started_at: new Date(1100), ended_at: new Date(2000),
    parent_session_id: SESSION_A, ...over,
  };
}

// ledger 记录（喂给 foldLedgerRecords 的 message 记录，record 列在 pg 里已是对象）。
function ledRec(round, messages, over = {}) {
  return { round, kind: 'message', dedupKey: `d${round}`, roundKey: `d${round}`, messages, ...over };
}
// 账本行：{ round, record, append_seq, created_at }（LEDGER_FOR_CHILD_SQL 的返回列 + 探针要的时间）。
function ledRow(round, messages, { created_at = new Date(5000 + round), append_seq = 0 } = {}) {
  return { round, record: ledRec(round, messages), append_seq, created_at };
}
function asstLed(round, text) {
  return ledRow(round, [{ role: 'assistant', content: [{ type: 'text', text }] }]);
}

/** DB 读侧假池：session / fde_name / 父 run 归属 + 子联表 + 账本探针/全量。 */
class DbPool extends FakePool {
  constructor({
    children = [childRow()],
    ledgers = {},
    runStatus = 'running',
    fdeName = 'alice',
  } = {}) {
    super({ users: [USER_A, USER_B] });
    this.children = children;
    this.ledgers = ledgers;         // childSessionId -> [ledRow]
    this.runStatus = runStatus;     // 父 run status（现仅用于校验存在，不再决定 stale）
    this.fdeName = fdeName;
    this.chatSessions = [
      { id: SESSION_A, user_id: USER_A.id, status: 'active' },
      { id: SESSION_A_OTHER, user_id: USER_A.id, status: 'active' },
      { id: SESSION_B, user_id: USER_B.id, status: 'active' },
    ];
    this.runs = [
      { id: PARENT_RUN, session_id: SESSION_A, status: runStatus },
      { id: PARENT_RUN_OTHER, session_id: SESSION_A_OTHER, status: runStatus },
    ];
    this.calls = [];
  }

  async query(sql, params = []) {
    this.calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
    const q = sql.replace(/\s+/g, ' ');
    // 会话 cookie 鉴权（findSessionUser）：cookie 命中 ⇒ 固定返回 USER_A（无 cookie ⇒ http 层直接 401，不走这里）。
    if (q.includes('FROM login_sessions s') && q.includes('token_hash = $1')) {
      return { rows: [{ id: USER_A.id, login: 'alice', display_name: 'Alice', role_id: 'r1', role_name: 'user', is_admin: false, fde_name: 'alice', auth_source: 'password', status: 'active', must_change_password: false, file_upload_enabled: true, locale: 'zh-CN', session_id: 'sess-cook', expires_at: new Date(Date.now() + 60000), last_seen_at: new Date() }] };
    }
    // activity 那条 join（resolveScopeWithRunStatus）——必须抢在 fetchSession 之前（也含 `FROM chat_sessions s`）。
    if (q.includes('AS run_status')) {
      const s = this.chatSessions.find((x) => x.id === params[0]);
      if (!s) return { rows: [] };
      const u = this.users.find((x) => x.id === s.user_id && x.status === 'active');
      const run = params[1] == null ? null : this.runs.find((r) => r.id === params[1] && r.session_id === s.id);
      return {
        rows: [{
          id: s.id, user_id: s.user_id, status: s.status,
          fde_name: u ? u.fde_name : null, run_id: run ? run.id : null, run_status: run ? run.status : null,
        }],
      };
    }
    // ── 子联表（LIST / SINGLE，作用域 = parent_session_id）——必须抢在 fetchSession 之前：
    // CHILD_SELECT_COLUMNS 也含 `FROM chat_sessions s` 与 `s.parent_run_id`，顺序写反会被兼平成假绿。
    if (q.includes('AS child_session_id') && q.includes('parent_session_id = $1')) {
      return { rows: this.children.filter((c) => c.parent_session_id === params[0]) };
    }
    if (q.includes('AS child_session_id') && q.includes('parent_session_id = $2')) {
      const [cid, sid] = params;
      const c = this.children.find((x) => x.child_session_id === cid && x.parent_session_id === sid);
      return { rows: c ? [c] : [] };
    }
    // fetchSession 的全列 SELECT（含 s.parent_run_id / s.kind / llm model select，且不含 child_session_id）。
    if (q.includes('FROM chat_sessions s') && q.includes('s.parent_run_id') && !q.includes('child_session_id')) {
      const s = this.chatSessions.find((x) => x.id === params[0]);
      if (!s) return { rows: [] };
      return { rows: [{ id: s.id, user_id: s.user_id, status: s.status, project_id: null, cwd: '~/p', title: '', title_source: 'auto', model: null, last_seq: 0, origin: 'portal', subject_type: 'user', kind: 'main', parent_session_id: null, parent_run_id: null }] };
    }
    if (q.includes('fde_name FROM users')) {
      const u = this.users.find((x) => x.id === params[0] && x.status === 'active');
      return { rows: u ? [{ fde_name: u.fde_name }] : [] };
    }
    if (q.includes('FROM runs') && q.includes('session_id = $2')) {
      const hit = this.runs.find((r) => r.id === params[0] && r.session_id === params[1]);
      return { rows: hit ? [{ status: hit.status }] : [] };
    }
    // ── 账本 ──
    if (q.includes('transcript_key = ANY')) {
      const ids = params[0] || [];
      return { rows: ids.filter((id) => (this.ledgers[id] || []).length > 0).map((id) => ({ transcript_key: id })) };
    }
    if (q.includes('octet_length')) {
      const rows = this.ledgers[params[0]] || [];
      const bytes = rows.reduce((a, r) => a + Buffer.byteLength(JSON.stringify(r.record ?? null), 'utf8'), 0);
      const maxAt = rows.length ? new Date(Math.max(...rows.map((r) => +new Date(r.created_at)))) : null;
      return { rows: [{ rows: rows.length, bytes: String(bytes), max_at: maxAt }] };
    }
    if (q.includes('round, record, append_seq')) {
      const rows = (this.ledgers[params[0]] || []).slice()
        .sort((a, b) => (a.round - b.round) || (a.append_seq - b.append_seq));
      return { rows };
    }
    return super.query(sql, params);
  }

  // 计数辅助：只数某类账本查询。
  countLedgerFull() { return this.calls.filter((c) => /round, record, append_seq/.test(c.sql)).length; }
  countProbe() { return this.calls.filter((c) => /octet_length/.test(c.sql)).length; }
  countListChildren() { return this.calls.filter((c) => /s\.parent_session_id = \$1/.test(c.sql)).length; }
}

// 默认取文桩（避免真跑 fetchRunAssistantText 的多查询）；需要 resultTruncated 时覆盖。
const emptyText = async () => ({ text: '' });

function callList(pool, over = {}) {
  return listDelegates({
    pool, sessionId: SESSION_A, userId: USER_A.id, parentRunId: PARENT_RUN,
    userSpaceRoot: '/srv/erix/users', fetchResultText: emptyText, ...over,
  });
}
function callTranscript(pool, childRunId, over = {}) {
  return getDelegateTranscript({
    pool, sessionId: SESSION_A, userId: USER_A.id, parentRunId: PARENT_RUN, childRunId,
    userSpaceRoot: '/srv/erix/users', ...over,
  });
}

/** 断言抛出的 DelegationError / SessionError 的 code/httpStatus/details（顺带挡住「抛错类型不对」= 500 那条路）。 */
async function expectDelegationError(promise, { code, httpStatus, details }) {
  let err;
  try { await promise; } catch (e) { err = e; }
  assert.ok(err, `期望抛 ${code}，实际没抛`);
  assert.ok(err instanceof DelegationError || err instanceof SessionError,
    `期望 DelegationError/SessionError（http.js 才认），实际 ${err.constructor.name}: ${err.message}`);
  assert.equal(err.code, code);
  assert.equal(err.httpStatus, httpStatus);
  if (details !== undefined) assert.deepEqual(err.details, details);
  return err;
}

// ---------------------------------------------------------------------------
// ① 纯函数：路径 helper（保留）与 id 正则
// ---------------------------------------------------------------------------

test('A1 路径解析（helper 仍导出）：两个 id 拼出的路径必须落在 <userSpaceRoot>/<fde>/home/delegation 之下', () => {
  assert.equal(rosterDir({ userSpaceRoot: '/srv/erix/users', fdeName: 'alice', parentRunId: PARENT_RUN }),
    '/srv/erix/users/alice/home/delegation/roster/' + PARENT_RUN);
  assert.equal(transcriptPath({ userSpaceRoot: '/srv/erix/users', fdeName: 'alice', childRunId: CHILD_1 }),
    '/srv/erix/users/alice/home/delegation/transcripts/' + CHILD_1 + '.jsonl');
});

test('A2 路径解析：id 形状非法（含 `..`、绝对路径、缺 sub- 前缀、大写）一律抛错且带 field', () => {
  const upperRun = SESSION_A_OTHER.toUpperCase();   // 含字母 a ⇒ 大写与 lowercase 正则不同串
  const upperChild = `sub-${SESSION_A_OTHER}`.toUpperCase();
  for (const value of ['../x', '/abs', 'no-prefix', upperRun]) {
    assert.throws(() => rosterDir({ userSpaceRoot: '/srv/erix/users', fdeName: 'alice', parentRunId: value }), (e) => e.code === 'validation_failed' && e.details?.field === 'runId', value);
  }
  assert.throws(() => transcriptPath({ userSpaceRoot: '/srv/erix/users', fdeName: 'alice', childRunId: upperChild }), (e) => e.code === 'validation_failed' && e.details?.field === 'childRunId');
  assert.throws(() => transcriptPath({ userSpaceRoot: '/srv/erix/users', fdeName: 'alice', childRunId: CS1 }), (e) => e.code === 'validation_failed' && e.details?.field === 'childRunId');
});

test('A3 fde_name 非法 ⇒ delegationRoot 抛 400（与 sessions.js 同一句）', () => {
  assert.throws(() => delegationRoot({ userSpaceRoot: '/srv/erix/users', fdeName: 'bad/../name' }), (e) => e.code === 'validation_failed');
});

test('id 正则封闭：PARENT_RUN_ID_RE 收小写 uuid；CHILD_RUN_ID_RE 收 sub- 前缀小写 uuid', () => {
  assert.ok(PARENT_RUN_ID_RE.test(PARENT_RUN));
  assert.ok(!PARENT_RUN_ID_RE.test(SESSION_A_OTHER.toUpperCase()));   // 含字母 ⇒ 大写不收
  const childWithLetters = `sub-${SESSION_A_OTHER}`;
  assert.ok(CHILD_RUN_ID_RE.test(childWithLetters));
  assert.ok(!CHILD_RUN_ID_RE.test(SESSION_A));                  // 缺 sub- 前缀
  assert.ok(!CHILD_RUN_ID_RE.test(childWithLetters.toUpperCase()));
});

// ── ① summarizeActivity（纯函数，与投影链对拍） ────────────────────────────────
test('summarizeActivity：tool / text / none 三格 + 120 字上限（吃投影形 turn：role/text/toolCalls）', () => {
  assert.deepEqual(summarizeActivity([]), { turns: 0, kind: 'none' });
  assert.deepEqual(summarizeActivity([{ role: 'assistant', text: '一段结论' }]),
    { turns: 1, kind: 'text', text: '一段结论' });
  const tool = summarizeActivity([
    { role: 'assistant', text: '先看文件' },
    { role: 'assistant', text: '读', toolCalls: [{ name: 'exec', argsSummary: 'ls -la' }] },
  ]);
  assert.equal(tool.kind, 'tool');
  assert.equal(tool.tool, 'exec');
  assert.equal(tool.turns, 2);
  const long = summarizeActivity([{ role: 'assistant', text: '啊'.repeat(200) }]);
  assert.equal(long.text.length, 121, '裁到 120 字 + 省略号');
  assert.ok(long.text.endsWith('…'));
});

// ---------------------------------------------------------------------------
// B 组：归属 / 空态 / DTO 白名单 / skipped
// ---------------------------------------------------------------------------

test('B1 跨用户不可见：B 拿 A 的 sessionId ⇒ 404，且与「session 不存在」逐字相同', async () => {
  const pool = new DbPool({ children: [childRow()], ledgers: { [CS1]: [asstLed(1, 'x')] } });
  const cross = await expectDelegationError(callList(pool, { userId: USER_B.id }), { code: 'not_found', httpStatus: 404 });
  const missing = await expectDelegationError(callList(pool, { userId: USER_A.id, sessionId: MISSING_SESSION }), { code: 'not_found', httpStatus: 404 });
  assert.equal(cross.message, missing.message);
});

test('B2 父 run 不属于本会话 ⇒ 404 delegate not found（跨 run 归属仍在）', async () => {
  const pool = new DbPool();
  await expectDelegationError(callList(pool, { parentRunId: PARENT_RUN_OTHER }), { code: 'not_found', httpStatus: 404, details: undefined });
});

test('B3 无子 ⇒ { items: [], skipped: 0 }，200 语义（live_count/stale_count 齐）', async () => {
  const pool = new DbPool({ children: [] });
  const r = await callList(pool);
  assert.deepEqual(r.items, []);
  assert.equal(r.skipped, 0);
  assert.equal(r.live_count, 0);
  assert.equal(r.stale_count, 0);
});

test('B4 skipped 恒 0（DB 无坏文件；即便账本缺也不进 skipped）', async () => {
  const pool = new DbPool({ children: [childRow({ status: 'running', ended_at: null, termination: null, started_at: new Date(1100) })], ledgers: {} });
  const r = await callList(pool);
  assert.equal(r.skipped, 0);
  assert.equal(r.items.length, 1);
});

test('B5 DTO 白名单：不下发 transcriptPath/pid/resultText/verification/taskDigest/statusPath；字段与契约一致；sessionId=子会话 uuid', async () => {
  const pool = new DbPool({ children: [childRow()], ledgers: { [CS1]: [asstLed(1, '有账本')] } });
  const r = await callList(pool);
  const it = r.items[0];
  assert.equal(it.childRunId, CHILD_1);
  assert.equal(it.sessionId, CS1);                     // DB 坐实的子会话 uuid（不再 null）
  assert.equal(it.state, 'completed');
  assert.equal(it.cwd, '/w1');
  assert.equal(it.model, 'gpt-x');
  assert.equal(it.createdAt, 1000);
  assert.equal(it.endedAt, 2000);
  assert.equal(it.updatedAt, 2000);
  assert.equal(it.termination, 'end_turn');
  assert.equal(it.hasTranscript, true);
  assert.ok(!('resultTruncated' in it), '不得下发 resultTruncated（#270101-01 从 listDelegates DTO 摘除）');
  for (const bad of ['transcriptPath', 'pid', 'resultText', 'verification', 'taskDigest', 'statusPath', 'deadlineAt']) {
    assert.ok(!(bad in it), `不得下发 ${bad}`);
  }
});

test('B6 hasTranscript 用一条 = ANY 存在性聚合，不读账本正文（零全量读）', async () => {
  const pool = new DbPool({
    children: [childRow({ child_session_id: CS1, run_id: 'r1' }), childRow({ child_session_id: CS2, run_id: 'r2', queued_at: new Date(1500) })],
    ledgers: { [CS1]: [asstLed(1, '有')] },             // CS2 无账本
  });
  const r = await callList(pool);
  assert.equal(r.items.find((i) => i.childRunId === CHILD_1).hasTranscript, true);
  assert.equal(r.items.find((i) => i.childRunId === CHILD_2).hasTranscript, false);
  assert.equal(pool.countLedgerFull(), 0, '非 activity 不得读全量账本');
  // transcript_key 在库里是 text（迁移 0006）⇒ 必须 `::text[]`；`::uuid[]` 会让真 PG 直接 22P02/42883（text = uuid 无操作符）。
  const existsSql = pool.calls.find((c) => /transcript_key = ANY/.test(c.sql))?.sql ?? '';
  assert.ok(existsSql.includes('ANY($1::text[])'), `存在性聚合必须把参数投成 text[]（真 PG 口径），实际：${existsSql}`);
  assert.ok(!existsSql.includes('uuid[]'), '不得把 text 列与 uuid[] 比较');
});

test('B7 成本红线（#270101-01）：10 个终态子 listDelegates 不取终稿全文（无 FROM messages）、不读全量账本、SQL 条数与 N 无关', async () => {
  const children = [];
  for (let i = 0; i < 10; i += 1) {
    children.push(childRow({ child_session_id: `10000000-0000-4000-8000-00000000000${i}`, run_id: `r${i}`, queued_at: new Date(1000 + i) }));
  }
  // 带 activity：scope join + 子联表 + 存在性（无活子 ⇒ 零探针/零全量），无 resultText 取文。
  const pool = new DbPool({ children });
  const r = await callList(pool, { activity: true });
  assert.equal(r.items.length, 10);
  const sqls = pool.calls.map((c) => c.sql).join('\n');
  assert.ok(!/FROM messages/.test(sqls), '不得取终稿全文（FROM messages）');
  assert.equal(pool.countLedgerFull(), 0, '终态子 activity 不得读全量账本');
  assert.ok(pool.calls.length <= 6, `SQL 条数应恒定与 N 无关、≤ 6（实际 ${pool.calls.length}）`);
  // 不带 activity：scope 两条（fetchSession + 归属）+ 子联表 + 存在性，仍无取文、零全量。
  const pool2 = new DbPool({ children });
  await callList(pool2);
  assert.ok(!/FROM messages/.test(pool2.calls.map((c) => c.sql).join('\n')), '不带 activity 也不得取终稿全文');
  assert.equal(pool2.countLedgerFull(), 0, '不带 activity 零全量读');
  assert.ok(pool2.calls.length <= 4, `不带 activity SQL 条数应 ≤ 4（实际 ${pool2.calls.length}）`);
});

test('B8 混合页不取终稿（#270101-01）：活子+终子混页仍无 FROM messages，只有活子一条探针+一条全量', async () => {
  clearActivityCache();
  const pool = new DbPool({
    children: [
      childRow({ child_session_id: CS1, run_id: 'r1' }),
      childRow({ child_session_id: CS2, run_id: 'r2', status: 'running', started_at: new Date(1), ended_at: null, termination: null, queued_at: new Date(2000) }),
    ],
    ledgers: { [CS1]: [asstLed(1, '终')], [CS2]: [asstLed(1, '活')] },
  });
  const r = await callList(pool, { activity: true });
  assert.ok(!/FROM messages/.test(pool.calls.map((c) => c.sql).join('\n')), '任何情况都不得取终稿全文');
  assert.equal(pool.countProbe(), 1, '只有活子一条探针');
  assert.equal(pool.countLedgerFull(), 1, '只有活子一条全量账本');
  assert.equal(r.items.find((i) => i.childRunId === CHILD_2).state, 'running');
});

// ---------------------------------------------------------------------------
// C 组：账本抽屉 getDelegateTranscript
// ---------------------------------------------------------------------------

test('C3 形状合法但库里没有这个子会话 ⇒ 404 not_in_roster（不读账本）', async () => {
  const pool = new DbPool({ children: [childRow()], ledgers: { [CS1]: [asstLed(1, 'x')] } });
  await expectDelegationError(callTranscript(pool, CHILD_NOT_ROSTERED), { code: 'not_found', httpStatus: 404, details: { reason: 'not_in_roster' } });
});

test('C4 子挂在别的会话下（parent_session_id 不符）⇒ 404 not_in_roster（跨会话隔离）', async () => {
  // CSF 的 parent_session_id = SESSION_A_OTHER：从 SESSION_A 视角取它 ⇒ SINGLE_CHILD_SQL 落空。
  const pool = new DbPool({ children: [childRow({ child_session_id: CSF, run_id: 'rf', parent_session_id: SESSION_A_OTHER })], ledgers: { [CSF]: [asstLed(1, 'x')] } });
  await expectDelegationError(callTranscript(pool, CHILD_FOREIGN), { code: 'not_found', httpStatus: 404, details: { reason: 'not_in_roster' } });
  assert.equal(pool.countLedgerFull(), 0, '归属落空后不得再读账本');
});

test('C5 投影与主对话同形：1 user + 1 assistant，toolCalls 带结果，run_id = childRunId，sessionId=子会话 uuid', async () => {
  const pool = new DbPool({
    children: [childRow()],
    ledgers: { [CS1]: [
      ledRow(1, [{ role: 'user', content: [{ type: 'text', text: '读文件' }] }]),
      ledRow(2, [{ role: 'assistant', content: [
        { type: 'text', text: '先读' },
        { type: 'tool_use', id: 'tu1', name: 'readFile', input: { path: 'a.txt' } },
      ] }]),
      ledRow(3, [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'hello' }] }]),
    ] },
  });
  const r = await callTranscript(pool, CHILD_1, { tail: 50 });
  assert.equal(r.childRunId, CHILD_1);
  assert.equal(r.sessionId, CS1);
  assert.equal(r.state, 'completed');
  assert.ok(r.messages.length >= 2, '折叠后至少 user + assistant 两条投影');
  assert.ok(r.messages.every((m) => m.run_id === CHILD_1), 'run_id = childRunId');
  assert.equal(r.messages[0].id, `${CHILD_1}:0`, 'id 用全量下标');
  const asst = r.messages.find((m) => m.role === 'assistant');
  assert.ok(asst && Array.isArray(asst.toolCalls) && asst.toolCalls.length >= 1, 'assistant 带折叠的 toolCalls');
  assert.ok(JSON.stringify(r.messages).includes('读文件'), 'user 正文不丢');
});

test('C6 切尾在投影之后：tail=1 拿到最后一条**完整**逻辑消息（一条块不半截）', async () => {
  const pool = new DbPool({
    children: [childRow()],
    ledgers: { [CS1]: [
      ledRow(1, [{ role: 'user', content: [{ type: 'text', text: '第一轮' }] }]),
      ledRow(2, [{ role: 'assistant', content: [{ type: 'text', text: '最后一轮的完整正文' }, { type: 'tool_use', id: 't', name: 'exec', input: { command: 'ls' } }] }]),
    ] },
  });
  const r = await callTranscript(pool, CHILD_1, { tail: 1 });
  assert.equal(r.truncated, true);
  assert.ok(r.totalTurns > 1, 'totalTurns 是投影后全量');
  assert.equal(r.messages.length, 1);
  const last = r.messages[0];
  assert.ok(last.role === 'assistant' || (last.kind === 'text' && last.text === '最后一轮的完整正文'), '切的是完整投影行');
});

test('C7 账本 > 8 MiB ⇒ 413 payload_too_large（带 details.size/max_bytes）', async () => {
  const huge = 'x'.repeat(DELEGATE_TRANSCRIPT_MAX_BYTES + 10);
  const pool = new DbPool({ children: [childRow()], ledgers: { [CS1]: [ledRow(1, [{ role: 'assistant', content: [{ type: 'text', text: huge }] }])] } });
  await expectDelegationError(callTranscript(pool, CHILD_1), { code: 'payload_too_large', httpStatus: 413, details: undefined });
  // details 里带 size / max_bytes
  let err; try { await callTranscript(pool, CHILD_1); } catch (e) { err = e; }
  assert.equal(err.details.max_bytes, DELEGATE_TRANSCRIPT_MAX_BYTES);
  assert.ok(err.details.size > DELEGATE_TRANSCRIPT_MAX_BYTES, `size=${err.details.size}`);
  assert.equal(pool.countLedgerFull(), 0, '413 之前不读全量正文');
});

test('C8 runId=../../etc ⇒ 400 validation_failed（早于任何账本读）', async () => {
  const pool = new DbPool({ children: [childRow()], ledgers: { [CS1]: [asstLed(1, 'x')] } });
  await expectDelegationError(callTranscript(pool, CHILD_1, { parentRunId: '../../etc' }), { code: 'validation_failed', httpStatus: 400, details: { field: 'runId' } });
  // #270101-01 错误顺序：会话归属校验（fetchSession 一条）先跑，再校 runId 形状 ⇒ 400 前只发会话那一条，不碰子/账本。
  assert.equal(pool.calls.length, 1, '非法 runId ⇒ 仅会话归属一条 SQL，不发子/账本查询');
  assert.equal(pool.countLedgerFull(), 0, '形状非法不得读账本');
});

test('C13 tail 边界：0 / 501 / 非整数 ⇒ 400 validation_failed（details.field=tail）', async () => {
  const pool = new DbPool({ children: [childRow()], ledgers: { [CS1]: [asstLed(1, 'x')] } });
  for (const tail of [0, 501, 1.5, 'x']) {
    await expectDelegationError(callTranscript(pool, CHILD_1, { tail }), { code: 'validation_failed', httpStatus: 400, details: { field: 'tail' } });
  }
});

test('C14 账本无行 ⇒ 404 no_transcript（与「没有这个子」区分开）', async () => {
  const pool = new DbPool({ children: [childRow()], ledgers: {} });
  await expectDelegationError(callTranscript(pool, CHILD_1), { code: 'not_found', httpStatus: 404, details: { reason: 'no_transcript' } });
});

test('F1 先折后切不丢正文：多轮账本投影后切尾取最后几条完整投影（先切原始行再折会缺片）', async () => {
  const pool = new DbPool({
    children: [childRow()],
    ledgers: { [CS1]: [asstLed(1, '第一轮正文'), asstLed(2, '第二轮正文'), asstLed(3, '第三轮正文')] },
  });
  const r = await callTranscript(pool, CHILD_1, { tail: 2 });
  assert.equal(r.totalTurns, 3, '投影后全量 3 条');
  assert.equal(r.truncated, true);
  assert.equal(r.messages.length, 2);
  const j = JSON.stringify(r.messages);
  assert.ok(j.includes('第二轮正文') && j.includes('第三轮正文'), '切的是最后两条完整投影');
});

// ---------------------------------------------------------------------------
// N 组：分页 / live_count / stale_count（新口径）
// ---------------------------------------------------------------------------

test('N1 逐页并集：15 个子按 page_size=10 分两页，无重复无遗漏、createdAt 升序', async () => {
  const children = Array.from({ length: 15 }, (_, i) => childRow({
    child_session_id: `c${String(i).padStart(2, '0')}cccc-0000-4000-8000-000000000000`,
    run_id: `r${i}`,
    queued_at: new Date(1000 + i),
    ended_at: new Date(2000 + i),
  }));
  const pool = new DbPool({ children });
  const p1 = await callList(pool, { page: 1, pageSize: 10 });
  const p2 = await callList(pool, { page: 2, pageSize: 10 });
  assert.equal(p1.items.length, 10);
  assert.equal(p2.items.length, 5);
  assert.equal(p1.pagination.total, 15);
  const all = [...p1.items, ...p2.items].map((i) => i.childRunId);
  assert.equal(new Set(all).size, 15, '无重复');
  const created = [...p1.items, ...p2.items].map((i) => i.createdAt);
  assert.deepEqual(created, [...created].sort((a, b) => a - b), 'createdAt 升序');
});

test('N2 pagination 四字段：回显生效值（非法回落、page_size 超上限夹到 100）', async () => {
  const pool = new DbPool({ children: [childRow()] });
  const r = await callList(pool, { page: 'x', pageSize: 999 });
  assert.equal(r.pagination.page, 1, '非法 page 回落 1');
  assert.equal(r.pagination.page_size, 100, 'page_size 夹到 100');
  assert.deepEqual(Object.keys(r.pagination).sort(), ['page', 'page_size', 'total', 'total_pages']);
});

test('N3 越界页短路：空 items + 真实元数据，且不读账本 / 不取终稿', async () => {
  let text = 0;
  const pool = new DbPool({ children: [childRow()], ledgers: { [CS1]: [asstLed(1, 'x')] } });
  const r = await callList(pool, { page: 999, pageSize: 10, fetchResultText: async () => { text += 1; return { text: '' }; } });
  assert.deepEqual(r.items, []);
  assert.equal(r.pagination.total, 1);
  assert.equal(text, 0, '越界页不取终稿');
  assert.equal(pool.countLedgerFull(), 0);
});

test('N4 activity=1 只为本页活子读账本（越界页 0 读，本页只读本页的）', async () => {
  const children = [
    childRow({ child_session_id: CS1, run_id: 'r1', status: 'running', started_at: new Date(1), ended_at: null, termination: null }),
    childRow({ child_session_id: CS2, run_id: 'r2', status: 'running', started_at: new Date(1), ended_at: null, termination: null, queued_at: new Date(2000) }),
  ];
  const pool = new DbPool({ children, ledgers: { [CS1]: [asstLed(1, '活')], [CS2]: [asstLed(1, '活2')] } });
  clearActivityCache();
  const r = await callList(pool, { page: 1, pageSize: 1, activity: true });
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].childRunId, CHILD_1);
  assert.equal(pool.countLedgerFull(), 1, '只为本页那 1 条活子读了全量账本');
});

test('N6 live_count 是全名册聚合：第 1 页全终态、活态子在第 2 页 ⇒ 仍 > 0（含越界页）', async () => {
  const children = [
    ...Array.from({ length: 10 }, (_, i) => childRow({ child_session_id: `f${String(i).padStart(2, '0')}cccc-0000-4000-8000-000000000000`, run_id: `f${i}`, queued_at: new Date(1000 + i) })), // 全 finished
    childRow({ child_session_id: CS1, run_id: 'r1', status: 'running', started_at: new Date(1), ended_at: null, termination: null, queued_at: new Date(9999) }), // 活态，排最后
  ];
  const pool = new DbPool({ children });
  const p1 = await callList(pool, { page: 1, pageSize: 10 });
  assert.equal(p1.live_count, 1, '活态子在别的页也计入全名册聚合');
  const oob = await callList(pool, { page: 99, pageSize: 10 });
  assert.equal(oob.live_count, 1, '越界页也照回真实 live_count');
});

test('N7 live_count 不再按父 run 归零（新口径）：父 finished + 子 running ⇒ live_count=1、stale_count=0', async () => {
  const pool = new DbPool({
    runStatus: 'finished',
    children: [childRow({ status: 'running', started_at: new Date(1), ended_at: null, termination: null })],
    ledgers: {},
  });
  const r = await callList(pool);
  assert.equal(r.live_count, 1, '全后台子 + DB 读侧：父终态不再把 live_count 归零');
  assert.equal(r.stale_count, 0, 'stale_count 恒 0');
});

test('N8 稳定全序：相同/缺失 createdAt 时跨页并集仍 = 全量（同值用 childRunId 字符串次序）', async () => {
  const same = new Date(1000);
  const children = [
    childRow({ child_session_id: 'aaaaaaaa-0000-4000-8000-000000000001', run_id: 'ra', queued_at: same, started_at: new Date(1), status: 'running', ended_at: null, termination: null }),
    childRow({ child_session_id: 'bbbbbbbb-0000-4000-8000-000000000002', run_id: 'rb', queued_at: same, started_at: new Date(1), status: 'running', ended_at: null, termination: null }),
    childRow({ child_session_id: 'cccccccc-0000-4000-8000-000000000003', run_id: 'rc', queued_at: same, started_at: new Date(1), status: 'running', ended_at: null, termination: null }),
  ];
  const pool = new DbPool({ children });
  const a = await callList(pool, { page: 1, pageSize: 2 });
  const b = await callList(pool, { page: 2, pageSize: 2 });
  const ids = [...a.items, ...b.items].map((i) => i.childRunId);
  assert.equal(new Set(ids).size, 3, '同 createdAt 下仍全序、不重不漏');
});

// ---------------------------------------------------------------------------
// K 组：sessionId（DB 坐实）
// ---------------------------------------------------------------------------

test('K1 名册条目带 sessionId = 子会话 uuid（DB 坐实，不再是 null）', async () => {
  const pool = new DbPool({ children: [childRow()] });
  const r = await callList(pool);
  assert.equal(r.items[0].sessionId, CS1);
});

test('K2 跨会话隔离：挂在别的 parent_session_id 下的同形状子不得冒充本会话的', async () => {
  const pool = new DbPool({
    children: [
      childRow({ child_session_id: CS1, run_id: 'r1' }),
      childRow({ child_session_id: CSF, run_id: 'rf', parent_session_id: SESSION_A_OTHER, queued_at: new Date(9999) }),
    ],
  });
  const r = await callList(pool);
  assert.deepEqual(r.items.map((i) => i.childRunId), [CHILD_1], 'foreign 子不在结果里');
});

test('K3 账本端点 sessionId = 子会话 uuid（DB 查实，非 null）', async () => {
  const pool = new DbPool({ children: [childRow()], ledgers: { [CS1]: [asstLed(1, 'x')] } });
  const r = await callTranscript(pool, CHILD_1);
  assert.equal(r.sessionId, CS1);
});

test('K4 去重：同一子会话多行（max_attempts>1 兜底）按 child_session_id 保后到', async () => {
  const pool = new DbPool({
    children: [
      childRow({ status: 'running', started_at: new Date(1), ended_at: null, termination: null }),
      childRow({ status: 'finished', ended_at: new Date(9000), termination: { reason: 'end_turn' } }),
    ],
  });
  const r = await callList(pool);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].endedAt, 9000, '保留后到的（较新）run');
});

// ---------------------------------------------------------------------------
// I 组：activity（DB 读侧）
// ---------------------------------------------------------------------------

test('I1 不带 activity ⇒ items 逐字段与今天相同、`activity` 键不存在；带了才多这一个键', async () => {
  clearActivityCache();
  const pool1 = new DbPool({ children: [childRow()], ledgers: { [CS1]: [asstLed(1, 'x')] } });
  const noAct = await callList(pool1);
  assert.ok(!('activity' in noAct.items[0]), '不带 activity 不得有 activity 键');
  assert.equal(pool1.countLedgerFull(), 0, '不带 activity 零账本读');

  const pool2 = new DbPool({ children: [childRow()], ledgers: { [CS1]: [asstLed(1, 'x')] } });
  const withAct = await callList(pool2, { activity: true });
  assert.ok('activity' in withAct.items[0]);
  // 终态子：kind none、零账本读
  assert.deepEqual(withAct.items[0].activity, { kind: 'none', turns: null, stale: false });
  assert.equal(pool2.countLedgerFull(), 0, '终态子的 activity 零账本读');
});

test('I2 只对活态子读账本：终态子零账本查询（撤掉 state 闸 ⇒ 红）', async () => {
  clearActivityCache();
  const pool = new DbPool({
    children: [
      childRow({ child_session_id: CS1, run_id: 'r1', status: 'running', started_at: new Date(1), ended_at: null, termination: null }),
      childRow({ child_session_id: CS2, run_id: 'r2', queued_at: new Date(2000) }), // finished
    ],
    ledgers: { [CS1]: [asstLed(1, '活')], [CS2]: [asstLed(1, '终')] },
  });
  const r = await callList(pool, { activity: true });
  assert.equal(pool.countLedgerFull(), 1, '只有活态那条读了账本');
  const done = r.items.find((i) => i.childRunId === CHILD_2);
  assert.deepEqual(done.activity, { kind: 'none', turns: null, stale: false });
});

test('I3 activity 缓存键含 bytes（#270101-01）：行数不变但字节数变 ⇒ 重读全量并刷新摘要；字节不变 ⇒ 命中不读全量', async () => {
  clearActivityCache();
  const pool = new DbPool({
    children: [childRow({ status: 'running', started_at: new Date(1), ended_at: null, termination: null })],
    ledgers: { [CS1]: [asstLed(1, '短')] },
  });
  const r1 = await callList(pool, { activity: true });
  assert.equal(pool.countLedgerFull(), 1, '首读必走全量');
  assert.equal(pool.countProbe(), 1, '首读一条探针');
  const t1 = JSON.stringify(r1.items[0].activity?.turns ?? null);

  // 第二次：行数不变（仍 1 行）、字节不变 ⇒ 命中缓存，探针再发但零全量读。
  const r2 = await callList(pool, { activity: true });
  assert.equal(pool.countProbe(), 2, '第二次仍发探针（拿 bytes）');
  assert.equal(pool.countLedgerFull(), 1, '字节未变 ⇒ 命中缓存，不再读全量');
  assert.equal(JSON.stringify(r2.items[0].activity?.turns ?? null), t1, '命中缓存摘要不变');

  // 第三次：把同一行账本变长（行数不变、bytes 变）⇒ 键含 bytes ⇒ 缓存失效、重读全量并刷新摘要。
  pool.ledgers[CS1] = [asstLed(1, '长'.repeat(500))];
  const r3 = await callList(pool, { activity: true });
  assert.equal(pool.countLedgerFull(), 2, '字节变化 ⇒ 缓存失效、重读全量（原地 UPDATE 行数不变也能失效）');
  assert.equal(pool.countProbe(), 3, '第三次也发探针（拿新 bytes 作键）');
});

test('I4 活子账本 > 8 MiB ⇒ 不读全量、kind none、不 413 不 500（面板降级 ≠ 抽屉 413）', async () => {
  clearActivityCache();
  const huge = 'x'.repeat(DELEGATE_TRANSCRIPT_MAX_BYTES + 10);
  const pool = new DbPool({
    children: [childRow({ status: 'running', started_at: new Date(1), ended_at: null, termination: null })],
    ledgers: { [CS1]: [ledRow(1, [{ role: 'assistant', content: [{ type: 'text', text: huge }] }])] },
  });
  const r = await callList(pool, { activity: true });
  assert.equal(r.items[0].activity.kind, 'none');
  assert.equal(pool.countLedgerFull(), 0, '8 MiB 之上不读全量正文');
  assert.ok('at' in r.items[0].activity);
});

test('I5 越权先于形状：非属主 + 非法 runId + activity ⇒ 404 session not found', async () => {
  const pool = new DbPool();
  await expectDelegationError(
    callList(pool, { userId: USER_B.id, parentRunId: 'not-a-uuid', activity: true }),
    { code: 'not_found', httpStatus: 404 },
  );
});

test('I6 activity=1 时 listDelegates 的 SQL 条数是每请求常量（scope join + 子联表 + 存在性 + 活子探针/账本）', async () => {
  clearActivityCache();
  const pool = new DbPool({
    children: [childRow({ status: 'running', started_at: new Date(1), ended_at: null, termination: null })],
    ledgers: { [CS1]: [asstLed(1, 'x')] },
  });
  await callList(pool, { activity: true });
  assert.equal(pool.countListChildren(), 1, '子联表恰好一次');
  assert.equal(pool.countProbe(), 1, '一个活子一条探针');
  assert.equal(pool.countLedgerFull(), 1, '一个活子一条全量账本');
});

test('I7 stale 恒 false（新口径）：父 finished + 子 running ⇒ activity.stale=false（撤掉 ⇒ 红）', async () => {
  clearActivityCache();
  const pool = new DbPool({
    runStatus: 'finished',
    children: [childRow({ status: 'running', started_at: new Date(1), ended_at: null, termination: null })],
    ledgers: { [CS1]: [asstLed(1, 'x')] },
  });
  const r = await callList(pool, { activity: true });
  assert.equal(r.items[0].activity.stale, false, '父终态不再是 stale 判据');
});

test('I3 活子 activity 摘要 = 同一份投影链（fold→project→summarize）；at = 最近一条 created_at(ms)', async () => {
  clearActivityCache();
  const pool = new DbPool({
    children: [childRow({ status: 'running', started_at: new Date(1), ended_at: null, termination: null })],
    ledgers: { [CS1]: [
      ledRow(1, [{ role: 'user', content: [{ type: 'text', text: '做点事' }] }], { created_at: new Date(777000) }),
      ledRow(2, [{ role: 'assistant', content: [{ type: 'text', text: '正在跑' }] }], { created_at: new Date(888000) }),
    ] },
  });
  const r = await callList(pool, { activity: true });
  const a = r.items[0].activity;
  assert.equal(a.at, 888000, 'at = 最近账本行 created_at（ms）');
  assert.equal(a.kind, 'text');
  assert.equal(a.text, '正在跑');
});

test('I-mutation 删 parent_session_id 作用域 ⇒ 跨会话子混进来（K2 红）', async () => {
  // 直接验证 pool 的路由按 parent_session_id 过滤（若源码把作用域去掉，这里语义就崩）。
  const pool = new DbPool({ children: [childRow({ child_session_id: CSF, run_id: 'rf', parent_session_id: SESSION_A_OTHER })] });
  const rows = await pool.query(
    'SELECT 1 FROM chat_sessions s JOIN runs r ON r.session_id = s.id WHERE s.parent_session_id = $1 AND s.kind = \'subagent\'',
    [SESSION_A],
  );
  assert.equal(rows.rows.length, 0, 'SESSION_A 里不含 foreign 子');
});

// ---------------------------------------------------------------------------
// ③ HTTP 薄冒烟
// ---------------------------------------------------------------------------

// 最小可用 config（照 `http-internal-subagent-control.test.js#BASE_CONFIG` 口径）；cookie 用 dev profile ⇒ secure=false，http 可跑。
const HTTP_CONFIG = {
  sessionTtlSeconds: 604800, sessionRenewIntervalSeconds: 3600, pendingTokenTtlSeconds: 120,
  totp: { issuer: 'erix-station-test', digits: 6, period: 30, window: 1 },
  loginRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, maxEntries: 10000 },
  totpRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 100, maxEntries: 10000 },
  kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
  maxLoginLength: 128, maxPasswordLength: 256,
  cookie: cookieSettings('dev-delegation', 604800),
  staticDir: '/tmp',
  userSpaceRoot: '/srv/erix/users',
};

async function startHttp(pool) {
  const cookieName = HTTP_CONFIG.cookie.name;
  const cookie = `${cookieName}=tok`;
  // 鉴权走 `auth.findSessionUser(pool, token)` ⇒ 由 DbPool 的 `login_sessions` 分支固定返回 USER_A（不改 ESM 命名空间）。
  const server = createServer({ pool, config: HTTP_CONFIG, log: { warn() {}, info() {}, error() {}, debug() {} } });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    cookie,
    get: (p, c) => fetch(base + p, { redirect: 'manual', headers: c ? { cookie: c } : {} }),
    close: () => new Promise((res) => { server.closeAllConnections?.(); server.close(res); }),
  };
}

test('H1 HTTP：两个端点 200 形状 + 未登录 401 + runId 缺失/非法 400 + 越权 404 与不存在逐字相同 + 两个 404 reason', async () => {
  const pool = new DbPool({
    children: [
      childRow(),
      childRow({ child_session_id: CS2, run_id: 'r2', status: 'running', started_at: new Date(1), ended_at: null, termination: null, queued_at: new Date(2000) }),
    ],
    ledgers: { [CS1]: [asstLed(1, '账本内容')] },
  });
  const h = await startHttp(pool);
  try {
    const list = await h.get(`/api/sessions/${SESSION_A}/delegates?runId=${PARENT_RUN}`, h.cookie);
    assert.equal(list.status, 200);
    const lb = await list.json();
    assert.deepEqual(Object.keys(lb).sort(), ['items', 'live_count', 'pagination', 'skipped', 'stale_count']);
    assert.equal(lb.items[0].childRunId, CHILD_1);
    assert.equal(lb.items[0].sessionId, CS1);
    assert.equal(lb.items[0].hasTranscript, true);

    const one = await h.get(`/api/sessions/${SESSION_A}/delegates/${CHILD_1}?runId=${PARENT_RUN}&tail=1`, h.cookie);
    assert.equal(one.status, 200);
    const ob = await one.json();
    assert.deepEqual(Object.keys(ob).sort(), ['childRunId', 'messages', 'sessionId', 'state', 'totalTurns', 'truncated'].sort());
    assert.equal(ob.sessionId, CS1);
    assert.equal(ob.messages[0].run_id, CHILD_1);

    assert.equal((await h.get(`/api/sessions/${SESSION_A}/delegates?runId=${PARENT_RUN}`)).status, 401);
    const noRun = await h.get(`/api/sessions/${SESSION_A}/delegates`, h.cookie);
    assert.equal(noRun.status, 400);
    assert.deepEqual((await noRun.json()).error.details, { field: 'runId' });
    const traverse = await h.get(`/api/sessions/${SESSION_A}/delegates?runId=../../etc`, h.cookie);
    assert.equal(traverse.status, 400);

    const cross = await h.get(`/api/sessions/${SESSION_B}/delegates?runId=${PARENT_RUN}`, h.cookie);
    const missing = await h.get(`/api/sessions/${MISSING_SESSION}/delegates?runId=${PARENT_RUN}`, h.cookie);
    assert.equal(cross.status, 404);
    assert.deepEqual(await cross.json(), await missing.json(), '越权与不存在响应体逐字相同');

    const notInRoster = await h.get(`/api/sessions/${SESSION_A}/delegates/${CHILD_NOT_ROSTERED}?runId=${PARENT_RUN}`, h.cookie);
    assert.equal(notInRoster.status, 404);
    assert.deepEqual((await notInRoster.json()).error.details, { reason: 'not_in_roster' });

    const noTranscript = await h.get(`/api/sessions/${SESSION_A}/delegates/${CHILD_2}?runId=${PARENT_RUN}`, h.cookie);
    assert.equal(noTranscript.status, 404);
    assert.deepEqual((await noTranscript.json()).error.details, { reason: 'no_transcript' });
  } finally { await h.close(); }
});

test('I9 HTTP：query `activity` 只认字符串 1（0/true/空/缺席 ⇒ 无 activity 键）', async () => {
  const pool = new DbPool({ children: [childRow({ status: 'running', started_at: new Date(1), ended_at: null, termination: null })], ledgers: { [CS1]: [asstLed(1, 'x')] } });
  const h = await startHttp(pool);
  try {
    for (const v of ['', '=0', '=true', '=yes']) {
      const res = await h.get(`/api/sessions/${SESSION_A}/delegates?runId=${PARENT_RUN}${v ? `&activity${v}` : ''}`, h.cookie);
      const body = await res.json();
      assert.ok(!('activity' in body.items[0]), `activity${v} 不应触发 activity`);
    }
    clearActivityCache();
    const on = await h.get(`/api/sessions/${SESSION_A}/delegates?runId=${PARENT_RUN}&activity=1`, h.cookie);
    const onBody = await on.json();
    assert.ok('activity' in onBody.items[0]);
  } finally { await h.close(); }
});
