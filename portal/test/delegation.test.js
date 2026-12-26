// 子 run（delegation）门户读侧判据（工单 `P2-WORKORDER.md` §5 的 10 条 + 白名单/成本红线）。
// 隔离约定（docs/testing.md §2.1）：注入内存 fake pool + `fs.mkdtemp` 临时用户空间，不碰真实 DB / 真实家目录。
//
// ⚠ 读侧三件事各有一条「撤掉就没牙」的判据，位置写在这里免得下一个人找不到：
//   · 路径只能由两个 id 拼 ⇒ `C8`（正则 + 零 fs 调用）；
//   · 归属三段校验（会话 / 父 run / 子 run 必须在名册里）⇒ `B1`/`B2`/`C3`；
//   · **先折叠 → 再投影 → 最后才切尾** ⇒ `C5`（同形）/`C6`（切尾在投影后）/`F1`（解链闸在本入口的复验）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';import {
  delegationRoot, rosterDir, transcriptPath, listDelegates, getDelegateTranscript,
  summarizeActivity, clearActivityCache, activityCacheSize, nodeFs,
  DelegationError, DELEGATE_TRANSCRIPT_MAX_BYTES, DELEGATE_TAIL_DEFAULT, ROSTER_STATES, LIVE_ROSTER_STATES,
  ACTIVITY_SNIPPET_MAX_CHARS,
} from '../src/delegation.js';
import { foldLedgerRecords } from '../src/transcript-fold.js';
import { projectTranscriptForDisplay } from '../src/display-projection.js';
import { SessionError } from '../src/sessions.js';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import { FakePool } from './fake-pool.js';

const USER_A = {
  id: '00000000-0000-4000-8000-0000000000a1', login: 'alice', display_name: 'alice',
  role: 'fde', fde_name: 'alice', auth_source: 'local', status: 'active',
};
const USER_B = {
  id: '00000000-0000-4000-8000-0000000000b2', login: 'bob', display_name: 'bob',
  role: 'fde', fde_name: 'bob', auth_source: 'local', status: 'active',
};
const SESSION_A = 'a1b2c3d4-2222-4222-8222-abcdefabcdef';
const SESSION_A_OTHER = 'a1b2c3d4-4444-4444-8444-abcdefabcdef'; // A 的**另一个**会话（判据 2）
const SESSION_B = 'a1b2c3d4-3333-4333-8333-abcdefabcdef';
const MISSING_SESSION = 'a1b2c3d4-9999-4999-8999-abcdefabcdef';
const PARENT_RUN = 'b0b0b0b0-1111-4111-8111-222222222222';
const PARENT_RUN_B = 'c0c0c0c0-1111-4111-8111-222222222222';
const CHILD_1 = 'sub-11111111-2222-4222-8222-333333333333';
const CHILD_2 = 'sub-aaaaaaaa-bbbb-4bbb-8bbb-cccccccccccc';
const CHILD_NOT_ROSTERED = 'sub-eeeeeeee-ffff-4fff-8fff-000000000000';

// ---------------------------------------------------------------------------
// 现场：临时用户空间 + 名册/账本落盘
// ---------------------------------------------------------------------------

/** 名册记录的最小真形：只写字段名与引擎 `roster.js#OPTIONAL_KEYS` 一致的那些。 */
function rosterRecord({ childRunId, state = 'completed', createdAt = 1_700_000_000_000, extra = {} }) {
  return {
    runId: childRunId,
    state,
    updatedAt: createdAt + 2_000,
    parentRunId: PARENT_RUN,
    cwd: '/home/erix/projects/probe',
    model: 'mock-chat',
    createdAt,
    endedAt: createdAt + 1_000,
    termination: 'end_turn',
    ...extra,
  };
}

/** 一条名册记录落盘（文件名 = 身份，引擎同口径）。 */
async function writeRoster(dir, childRunId, record) {
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, `${childRunId}.json`), JSON.stringify(record, null, 2));
}

/**
 * 读侧 fs 的 spy 包装：**所有**动作全记账，判据 3/7/9/10 与 #593 的成本格全靠它数「到底读没读」。
 * `readBounded` 额外把**请求的字节数**记成第三元（`#593` 必修 B：有界读的上限本身要能断言）。
 * 默认实现直接转发 `nodeFs`（真读），需要桩时按用例覆盖那一个方法。
 */
function spyFs() {
  const calls = [];
  return {
    calls,
    readdir: (p) => { calls.push(['readdir', p]); return fsp.readdir(p); },
    readFile: (p) => { calls.push(['readFile', p]); return fsp.readFile(p, 'utf8'); },
    stat: (p) => { calls.push(['stat', p]); return fsp.stat(p); },
    existsSync: (p) => { calls.push(['existsSync', p]); return fs.existsSync(p); },
    readBounded: (p, maxBytes) => {
      calls.push(['readBounded', p, maxBytes]);
      return nodeFs.readBounded(p, maxBytes);
    },
  };
}

/** 真正读了账本内容的调用（`existsSync` 不算：它就是 hasTranscript 唯一允许的那个动作）。 */
const CONTENT_READ_OPS = new Set(['readFile', 'readBounded']);
const transcriptReads = (calls) => calls
  .filter(([op, p]) => p.endsWith('.jsonl') && (CONTENT_READ_OPS.has(op) || op === 'stat'));
const transcriptStats = (calls) => calls.filter(([op, p]) => p.endsWith('.jsonl') && op === 'stat');

/**
 * 真引擎形状的账本（**手抄**自 `runToolLoop` + `createFileTranscriptStore` 的实测落盘，
 * 行形状对齐 `erix-agent/src/loop/orchestrator.js` 的 `appendMessageRowToTranscript` 与
 * `:5725` 的轮记录）：一轮 = 载体行 `<id>:engine:round:<n>` + 若干 `kind:"message"` 行。
 * 不用真引擎现跑：跑一次要 provider 桩 + 折叠策略，而本单要钉的是**读侧**，行形状对得上就够。
 */
function engineLedgerLines(runId, { round = 1 } = {}) {
  const k = (n) => `${runId}:msg:${round}:${n}`;
  return [
    {
      round: 0,
      roundKey: `${runId}:round:0`,
      dedupKey: `${runId}:engine:round:0:seed`,
      ts: '2026-11-08T10:00:00.000Z',
      messages: [{ role: 'user', content: [{ type: 'text', text: '数一下 README 有几行' }] }],
    },
    {
      round, kind: 'message', seq: 0, dedupKey: k(0), roundKey: `${runId}:round:${round}`,
      ts: '2026-11-08T10:00:01.000Z',
      messages: [{
        role: 'assistant',
        content: [
          { type: 'text', text: '先看文件' },
          { type: 'tool_use', id: 'c1', name: 'readFile', input: { path: 'README.md' } },
          { type: 'tool_use', id: 'c2', name: 'shell', input: { command: 'wc -l README.md' } },
        ],
      }],
    },
    // 一轮多工具：每个 tool_result 单独成行，第 2 个起用 `partOf` 接回首片（0.23 写侧口径）
    {
      round, kind: 'message', seq: 1, dedupKey: k(1), roundKey: `${runId}:round:${round}`,
      ts: '2026-11-08T10:00:02.000Z',
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'README 内容' }] }],
    },
    {
      round, kind: 'message', seq: 2, dedupKey: k(2), roundKey: `${runId}:round:${round}`,
      partOf: k(1), ts: '2026-11-08T10:00:03.000Z',
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c2', content: '42 README.md' }] }],
    },
    // 轮记录：0.23 之后**不带正文**（正文在消息行里），只有元数据
    {
      round, roundKey: `${runId}:round:${round}`, dedupKey: `${runId}:engine:round:${round}`,
      ts: '2026-11-08T10:00:04.000Z',
      response: { content: [], stopReason: 'tool_use' },
      toolUses: 2,
    },
  ].map((row) => JSON.stringify(row));
}

async function makeHarness({ roster = [], transcripts = {}, parentRunId = PARENT_RUN, sessionId = SESSION_A, subagentSessions = [] } = {}) {
  const userSpaceRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'station-delegation-'));
  const root = path.join(userSpaceRoot, 'alice', 'home', 'delegation');
  await fsp.mkdir(path.join(root, 'roster', parentRunId), { recursive: true });
  await fsp.mkdir(path.join(root, 'transcripts'), { recursive: true });
  for (const [childRunId, record] of roster) {
    await writeRoster(path.join(root, 'roster', parentRunId), childRunId, record);
  }
  for (const [childRunId, lines] of Object.entries(transcripts)) {
    await fsp.writeFile(path.join(root, 'transcripts', `${childRunId}.jsonl`), `${lines.join('\n')}\n`);
  }
  const pool = new DelegationPool();
  // issue #1288：读侧 `sessionId` 的数据源（`chat_sessions` 里 kind='subagent' 的行）；默认空 ⇒ 旧用例里的子都是 legacy。
  pool.subagentSessions.push(...subagentSessions);
  const fsSpy = spyFs();
  // activity 缓存是**进程级**模块状态（真实形态就应如此：2s 一轮的抽屉不会每个请求重建缓存）。
  // 测试这边必须逐格清一遗：同一个 childRunId 在另一个临时目录里 size+mtime 碰巧相同就会跨用例命中。
  clearActivityCache();
  const scope = { pool, userSpaceRoot, fsImpl: fsSpy, sessionId, parentRunId };
  return {
    ...scope,
    root,
    fsSpy,
    users: USER_A,
    cleanup: () => fs.rmSync(userSpaceRoot, { recursive: true, force: true }),
  };
}

/** 会话 / fde_name / 父 run 归属三条查询的 fake（其余语句交回 FakePool）。 */
class DelegationPool extends FakePool {
  constructor() {
    super({ users: [USER_A, USER_B] });
    this.chatSessions = [
      { id: SESSION_A, user_id: USER_A.id, status: 'active' },
      { id: SESSION_A_OTHER, user_id: USER_A.id, status: 'active' },
      { id: SESSION_B, user_id: USER_B.id, status: 'active' },
    ];
    this.runs = [
      // `status` 只服务 `#593` 的 `activity.stale`（一条 join 顺带取父 run 状态）；既有格不读它。
      { id: PARENT_RUN, session_id: SESSION_A, status: 'running' },
      { id: PARENT_RUN_B, session_id: SESSION_B, status: 'running' },
    ];
    this.sqlLog = [];
    // issue #1288：子会话行（读侧 `sessionId` 的数据源）。
    this.subagentSessions = [];
  }

  async query(sql, params = []) {
    this.sqlLog.push(sql.replace(/\s+/g, ' ').trim());
    // `#593` 的那一条 join（`chat_sessions × users × runs`）**必须抢在下面那条之前**：
    // 它的文本里也带 `FROM chat_sessions s`，顺序写反就会被属主查询兼平成假绿。
    if (sql.includes('AS run_status')) {
      const s = this.chatSessions.find((x) => x.id === params[0]);
      if (!s) return { rows: [] };
      const u = this.users.find((x) => x.id === s.user_id && x.status === 'active');
      const run = params[1] == null
        ? null
        : this.runs.find((r) => r.id === params[1] && r.session_id === s.id);
      return {
        rows: [{
          id: s.id,
          user_id: s.user_id,
          status: s.status,
          fde_name: u ? u.fde_name : null,
          run_id: run ? run.id : null,
          run_status: run ? run.status : null,
        }],
      };
    }
    // issue #1288：读侧的两条子会话查询共用一条分支（整页映射 = 1 参；单条坐实 = 2 参且验 id）。
    if (sql.includes("kind = 'subagent' AND parent_run_id")) {
      const wantParent = params.length === 1 ? params[0] : params[1];
      const rows = this.subagentSessions
        .filter((s) => s.parent_run_id === wantParent)
        .filter((s) => params.length === 1 || String(s.id).toLowerCase() === String(params[0]).toLowerCase())
        .map((s) => ({ id: s.id }));
      return { rows };
    }
    if (sql.includes('FROM chat_sessions s')) {
      const row = this.chatSessions.find((s) => s.id === params[0]);
      return { rows: row ? [{ ...row, project_id: null, cwd: '~/projects/p', title: '', title_source: 'auto', model: null, last_seq: 0 }] : [] };
    }
    if (sql.includes('fde_name FROM users')) {
      const u = this.users.find((x) => x.id === params[0] && x.status === 'active');
      return { rows: u ? [{ fde_name: u.fde_name }] : [] };
    }
    if (sql.includes('FROM runs WHERE id = $1 AND session_id = $2')) {
      // 取 `status`（`live_count` 的 stale 判据）：同一条查询、同一行，只多一列。
      const hit = this.runs.find((r) => r.id === params[0] && r.session_id === params[1]);
      return { rows: hit ? [{ status: hit.status }] : [] };
    }
    return super.query(sql, params);
  }
}

const callList = (h, over = {}) => listDelegates({
  userId: USER_A.id, ...h, ...over,
});
const callTranscript = (h, childRunId, over = {}) => getDelegateTranscript({
  userId: USER_A.id, childRunId, ...h, ...over,
});

/** 断言抛出的 DelegationError 的 code/httpStatus/details（顺带挡住「抛错类型不对」= 500 那条路）。 */
async function expectDelegationError(promise, { code, httpStatus, details }) {
  let err;
  try {
    await promise;
  } catch (e) {
    err = e;
  }
  assert.ok(err, `期望抛 ${code}，实际没抛`);
  assert.ok(err instanceof DelegationError || err instanceof SessionError,
    `期望 DelegationError/SessionError（http.js 才认），实际 ${err.constructor.name}: ${err.message}`);
  assert.equal(err.code, code);
  assert.equal(err.httpStatus, httpStatus);
  if (details !== undefined) assert.deepEqual(err.details, details);
  return err;
}

// ---------------------------------------------------------------------------
// A 组：路径解析（安全红线，判据 8 的实现面）
// ---------------------------------------------------------------------------

test('A1 路径解析：两个 id 拼出的路径必须落在 <userSpaceRoot>/<fde>/home/delegation 之下', () => {
  const root = delegationRoot({ userSpaceRoot: '/srv/erix/users', fdeName: 'alice' });
  assert.equal(root, '/srv/erix/users/alice/home/delegation');
  assert.equal(rosterDir({ userSpaceRoot: '/srv/erix/users', fdeName: 'alice', parentRunId: PARENT_RUN }),
    `${root}/roster/${PARENT_RUN}`);
  assert.equal(transcriptPath({ userSpaceRoot: '/srv/erix/users', fdeName: 'alice', childRunId: CHILD_1 }),
    `${root}/transcripts/${CHILD_1}.jsonl`);
});

test('A2 路径解析：id 形状非法（含 `..`、绝对路径、缺 sub- 前缀、大写）一律 400 validation_failed 且带 field', () => {
  const bad = [
    '../../etc', '/etc/passwd', `${PARENT_RUN}/../../..`, 'sub-x', PARENT_RUN.toUpperCase(),
  ];
  for (const value of bad) {
    assert.throws(
      () => rosterDir({ userSpaceRoot: '/srv/erix/users', fdeName: 'alice', parentRunId: value }),
      (err) => err instanceof DelegationError && err.code === 'validation_failed'
        && err.httpStatus === 400 && err.details.field === 'runId',
      `parentRunId=${value} 必须被拒`,
    );
  }
  for (const value of ['../../etc', CHILD_1.slice(4), 'sub-%2e%2e/x', CHILD_1.toUpperCase()]) {
    assert.throws(
      () => transcriptPath({ userSpaceRoot: '/srv/erix/users', fdeName: 'alice', childRunId: value }),
      (err) => err instanceof DelegationError && err.details.field === 'childRunId',
      `childRunId=${value} 必须被拒`,
    );
  }
});

test('A3 路径解析：userSpaceRoot 缺失 ⇒ 500 internal；fde_name 缺失/非法 ⇒ 与 sessions.js 同一句 400', () => {
  assert.throws(() => delegationRoot({ userSpaceRoot: '', fdeName: 'alice' }),
    (e) => e.code === 'internal' && e.httpStatus === 500);
  for (const fdeName of [undefined, '', 'A/../b', 'a/b']) {
    assert.throws(() => delegationRoot({ userSpaceRoot: '/srv/erix/users', fdeName }),
      (e) => e.code === 'validation_failed' && e.details.field === 'fde_name'
        && e.message === '当前用户未配置 fde_name，无法确定家目录',
      `fdeName=${fdeName}`);
  }
});

// ---------------------------------------------------------------------------
// B 组：名册列表
// ---------------------------------------------------------------------------

test('B1 判据1 跨用户不可见：B 拿 A 的 sessionId ⇒ 404，且响应体与「session 不存在」逐字相同', async () => {
  const h = await makeHarness({ roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]] });
  try {
    const crossUser = await expectDelegationError(
      listDelegates({ ...h, userId: USER_B.id }),
      { code: 'not_found', httpStatus: 404 },
    );
    const missing = await expectDelegationError(
      listDelegates({ ...h, userId: USER_A.id, sessionId: MISSING_SESSION }),
      { code: 'not_found', httpStatus: 404 },
    );
    // 「不泄露存在性」的可执行形式：两条路的 message 一模一样（错误信封由 http.js 由 code/message 生成）
    assert.equal(crossUser.message, missing.message);
    // #1031 第3片：这一路的 message 出自 `sessions.js#fetchSession`（本已改中文 + `en` 对）。
    assert.equal(crossUser.message, '会话不存在');
    // 越权的人**不该**从错误码里读出「这个 session 存在」⇒ 归属 404 必须早于任何读盘
    assert.deepEqual(h.fsSpy.calls, []);
  } finally { h.cleanup(); }
});

test('B2 判据2 跨会话不可见：同用户的**另一个** sessionId + 本会话的 parentRunId ⇒ 404', async () => {
  const h = await makeHarness({ roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]] });
  try {
    // 必须走 `callList`（它带上 userId）：直接 `listDelegates({...h})` 会漏掉 userId，
    // 于是 404 来自「会话不属你」而不是「父 run 不属该会话」——两者同一个 404，假绿得很难看。
    // （实测：这一格写成直调时，摘掉 `SELECT 1 FROM runs` 那条归属查询**不会红**。）
    await expectDelegationError(
      callList(h, { sessionId: SESSION_A_OTHER }),
      { code: 'not_found', httpStatus: 404 },
    );
    assert.deepEqual(h.fsSpy.calls, [], '父 run 不属于该会话 ⇒ 一个文件都不许读');
  } finally { h.cleanup(); }
});

test('B4 判据4 坏名册文件不 500：坏 JSON / 身份不符 / 非对象 ⇒ 跳过并计数，其余项照常', async () => {
  const dir = path.join('roster', PARENT_RUN);
  const h = await makeHarness({ roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, createdAt: 1 })]] });
  try {
    const rosterAbs = path.join(h.root, dir);
    await fsp.writeFile(path.join(rosterAbs, `${CHILD_2}.json`), '{"oops"');
    await fsp.writeFile(path.join(rosterAbs, `${CHILD_NOT_ROSTERED}.json`),
      JSON.stringify({ runId: 'sub-ffffffff-ffff-4fff-8fff-ffffffffffff', state: 'completed', updatedAt: 5 }));
    await fsp.writeFile(path.join(rosterAbs, 'not-a-child.json'),
      // 内容自身**完全合法**（runId 与文件名相符）：把它挡在外的唯一东西是「文件名就不是 sub-<uuid>」
      // ⇒ 撤掉那一道形状判据就多得一条假子 run（而不是靠后面的身份比对兼平）。
      JSON.stringify({ runId: 'not-a-child', state: 'completed', updatedAt: 9 }));
    await fsp.writeFile(path.join(rosterAbs, `${CHILD_1}.json.tmp-1-0`), '{"half');
    const res = await callList(h);
    assert.equal(res.items.length, 1, `只剩真件：${JSON.stringify(res.items)}`);
    assert.deepEqual(res.items.map((i) => i.childRunId), [CHILD_1]);
    assert.equal(res.skipped, 3, `坏件要逐件点名（坏 JSON / 身份不符 / 名字不是子 run 形状），实际 skipped=${res.skipped}`);
  } finally { h.cleanup(); }
});

test('B9 判据9 名册目录不存在 ⇒ { items: [], skipped: 0 }，200 语义且零 transcript 读', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]],
    transcripts: { [CHILD_1]: engineLedgerLines(CHILD_1) },
  });
  try {
    // 真把名册目录拿掉（不是「目录在但空」——那条路另有 B12 管）：从未派生子 run / 没开过
    // ERIX_DELEGATE_ENABLED 的会话就是这一格，而 P1 只在开关开时才建 roster/<runId>/。
    await fsp.rm(path.join(h.root, 'roster', PARENT_RUN), { recursive: true, force: true });
    const res = await callList(h);
    assert.deepEqual(res, {
      items: [], skipped: 0, live_count: 0, stale_count: 0, pagination: { page: 1, page_size: 10, total: 0, total_pages: 0 },
    });
    assert.deepEqual(transcriptReads(h.fsSpy.calls), [], '一条 transcript 都不许碰');
    assert.equal(h.fsSpy.calls.filter(([op]) => op === 'readdir').length, 1, '只 readdir 那一次');
    assert.deepEqual(h.fsSpy.calls.filter(([op]) => op === 'existsSync'), [], '没子 run ⇒ 连 existsSync 都不该发');

    // 账本入口同样不吃 500：名册目录整个不在 ⇒ 404 not_in_roster
    await expectDelegationError(callTranscript(h, CHILD_1),
      { code: 'not_found', httpStatus: 404, details: { reason: 'not_in_roster' } });
  } finally { h.cleanup(); }
});

test('B10 判据10 hasTranscript 只用 existsSync：账本有与没有都不产生 .jsonl 内容读', async () => {
  const h = await makeHarness({
    roster: [
      [CHILD_1, rosterRecord({ childRunId: CHILD_1, createdAt: 1 })],
      [CHILD_2, rosterRecord({ childRunId: CHILD_2, createdAt: 2 })],
    ],
    transcripts: { [CHILD_1]: engineLedgerLines(CHILD_1) }, // 只有 CHILD_1 有账本
  });
  try {
    const res = await callList(h);
    assert.deepEqual(res.items.map((i) => [i.childRunId, i.hasTranscript]),
      [[CHILD_1, true], [CHILD_2, false]]);
    const stats = h.fsSpy.calls.filter(([op]) => op === 'existsSync');
    assert.equal(stats.length, 2, '每个子 run 恰好一次 existsSync');
    assert.deepEqual(transcriptStats(h.fsSpy.calls), [], 'existsSync 就够，不必 stat');
  } finally { h.cleanup(); }
});

test('B11 DTO 白名单：roster record 不被原样下发；字段类型与 createdAt 升序照契约', async () => {
  const h = await makeHarness({
    roster: [
      [CHILD_2, rosterRecord({
        childRunId: CHILD_2,
        createdAt: 2_000,
        state: 'running',
        extra: {
          resultText: 'x'.repeat(4000), // 一整段子 run 终稿：下发它就是契约扩张
          pid: 1213,
          statusPath: '/home/erix/delegation/transcripts/out/status.json',
          transcriptPath: '/home/erix/delegation/transcripts/out/x.jsonl',
          verification: { status: 'verified' },
          taskDigest: 'sha256:deadbeef',
          budgetSource: 'env',
          errorMessage: 'boom',
          resultTruncated: true,
          termination: 'timeout',
        },
      })],
      [CHILD_1, rosterRecord({ childRunId: CHILD_1, createdAt: 1_000, state: 'queued', extra: { termination: 'no_tool' } })],
    ],
  });
  try {
    const res = await callList(h);
    assert.deepEqual(res.items.map((i) => i.childRunId), [CHILD_1, CHILD_2], 'createdAt 升序');
    // 缺位的位不得臬造：CHILD_1 的名册件**没写** resultTruncated / errorMessage
    assert.equal(res.items[0].resultTruncated, false, '缺位必须归一成 false（不是 true、不是 undefined）');
    assert.equal(res.items[0].errorMessage, null);
    assert.equal(res.items[0].termination, 'no_tool', '归一前的引擎 reason 照字符串下发（P1 已在写侧归一）');
    assert.deepEqual(Object.keys(res.items[0]).sort(), [
      'childRunId', 'createdAt', 'cwd', 'endedAt', 'errorMessage', 'hasTranscript', 'model',
      'resultTruncated', 'sessionId', 'state', 'termination', 'updatedAt',
    ].sort());
    const running = res.items[1];
    assert.equal(running.state, 'running');
    assert.equal(running.termination, 'timeout');
    assert.equal(running.errorMessage, 'boom');
    assert.equal(running.resultTruncated, true);
    assert.equal(running.hasTranscript, false);
    assert.equal(running.cwd, '/home/erix/projects/probe');
    assert.equal(running.model, 'mock-chat');
    assert.deepEqual([running.createdAt, running.endedAt, running.updatedAt], [2_000, 3_000, 4_000]);
    const json = JSON.stringify(res);
    for (const leak of ['resultText', 'taskDigest', 'statusPath', 'verification', 'budgetSource', '"pid"']) {
      assert.ok(!json.includes(leak), `${leak} 不该出现在响应里`);
    }
    // 在 7 值之外的字符串 state **照原样下发**（词汇表封闭性是写侧不变量，读侧不拿它当过滤器）
    assert.equal(res.items[0].state, 'queued');
    assert.ok(ROSTER_STATES.includes('queued'));
  } finally { h.cleanup(); }
});

test('B12 state 非字符串 / 非对象 record ⇒ 损坏件，进 skipped 而不是下发一个空 state', async () => {
  const h = await makeHarness();
  try {
    const rosterAbs = path.join(h.root, 'roster', PARENT_RUN);
    await fsp.writeFile(path.join(rosterAbs, `${CHILD_1}.json`), JSON.stringify({ runId: CHILD_1, updatedAt: 1 }));
    await fsp.writeFile(path.join(rosterAbs, `${CHILD_2}.json`), JSON.stringify([1, 2]));
    const res = await callList(h);
    assert.deepEqual(res, {
      items: [], skipped: 2, live_count: 0, stale_count: 0, pagination: { page: 1, page_size: 10, total: 0, total_pages: 0 },
    });
  } finally { h.cleanup(); }
});

// ---------------------------------------------------------------------------
// C 组：账本投影
// ---------------------------------------------------------------------------

test('C3 判据3 childRunId 必须出现在名册里：形状合法但名册没有 ⇒ 404，且没读 transcript 文件', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]],
    transcripts: {
      [CHILD_1]: engineLedgerLines(CHILD_1),
      [CHILD_NOT_ROSTERED]: engineLedgerLines(CHILD_NOT_ROSTERED), // 账本在，名册里没有
    },
  });
  try {
    await expectDelegationError(
      callTranscript(h, CHILD_NOT_ROSTERED),
      { code: 'not_found', httpStatus: 404, details: { reason: 'not_in_roster' } },
    );
    const touched = transcriptReads(h.fsSpy.calls);
    assert.deepEqual(touched, [], `名册没这个子 run 就不该碰任何账本：${JSON.stringify(touched)}`);
  } finally { h.cleanup(); }
});

test('C5 判据5 投影与主对话同形：1 条 user + 1 条 assistant，toolCalls 带结果，run_id = childRunId', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]],
    transcripts: { [CHILD_1]: engineLedgerLines(CHILD_1) },
  });
  try {
    const res = await callTranscript(h, CHILD_1);
    assert.equal(res.childRunId, CHILD_1);
    assert.equal(res.state, 'completed');
    assert.equal(res.totalTurns, 2, `一轮 = 1 user + 1 assistant，实际 ${res.totalTurns}`);
    assert.equal(res.truncated, false);
    assert.deepEqual(res.messages.map((m) => m.role), ['user', 'assistant']);
    const [userTurn, assistantTurn] = res.messages;
    assert.equal(userTurn.text, '数一下 README 有几行');
    assert.equal(assistantTurn.text, '先看文件');
    // 工具结果必须配得上对（#337 的病根：折叠没做 ⇒ 卡片从 ✓ 退化成 …）
    assert.equal(assistantTurn.toolCalls.length, 2);
    assert.deepEqual(assistantTurn.toolCalls.map((c) => [c.name, c.resultPreview]), [
      ['readFile', 'README 内容'],
      ['shell', '42 README.md'],
    ]);
    assert.ok(assistantTurn.toolCalls.every((c) => c.isError !== true), '成功的调用不得带 isError');
    // 宿主字段 + 不覆盖上游字段
    assert.deepEqual([userTurn.id, userTurn.seq, userTurn.run_id], [`${CHILD_1}:0`, 0, CHILD_1]);
    assert.equal(assistantTurn.id, `${CHILD_1}:1`);
    // ⚠ `created_at` = **轮行落盘时刻**（投影的 `turn.ts` 取自载体行），不是消息成型时刻：
    //    折叠把正文折回轮行时只往消息上盖行级 `ts`（#439 A），而投影的 `ts` 一直读轮记录本身。
    //    子 run 抽屉上不拿它当「这条消息什么时候出现」的精确尺，只当轮级时间戳。
    assert.equal(assistantTurn.created_at, '2026-11-08T10:00:04.000Z');
    assert.equal(assistantTurn.round, 1, '上游字段（round）在位 ⇒ 宿主字段没把投影改写掉');
    assert.ok('ts' in assistantTurn && 'key' in assistantTurn && 'meta' in assistantTurn);
  } finally { h.cleanup(); }
});

test('C6 判据6 切尾在投影之后：tail=1 拿到最后一条**完整**逻辑消息，不是半条', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]],
    transcripts: {
      [CHILD_1]: [
        ...engineLedgerLines(CHILD_1),
        // 第二个 round 的正文行 + 轮行（切在它们中间就会拿到缺正文的一轮）
        JSON.stringify({
          round: 2, kind: 'message', seq: 0, dedupKey: `${CHILD_1}:msg:2:0`, roundKey: `${CHILD_1}:round:2`,
          ts: '2026-11-08T10:00:05.000Z',
          messages: [{ role: 'assistant', content: [{ type: 'text', text: '42 行' }] }],
        }),
        JSON.stringify({
          round: 2, roundKey: `${CHILD_1}:round:2`, dedupKey: `${CHILD_1}:engine:round:2`,
          ts: '2026-11-08T10:00:06.000Z', response: { content: [], stopReason: 'end_turn' },
        }),
      ],
    },
  });
  try {
    const res = await callTranscript(h, CHILD_1, { tail: 1 });
    assert.equal(res.totalTurns, 3);
    assert.equal(res.truncated, true);
    assert.equal(res.messages.length, 1);
    const last = res.messages[0];
    assert.equal(last.role, 'assistant');
    assert.equal(last.text, '42 行');
    assert.equal(last.seq, 2, 'seq 用全量下标 ⇒ 向前翻页时同一条消息的 id 不漂移');
    assert.equal(last.id, `${CHILD_1}:2`);
    // 中间窗口也完整：tail=1 取最后一条，tail=2 取最后两条，都不许出现半截正文
    const two = await callTranscript(h, CHILD_1, { tail: 2 });
    assert.deepEqual(two.messages.map((m) => [m.seq, m.role, m.text]),
      [[1, 'assistant', '先看文件'], [2, 'assistant', '42 行']]);
    const toolTurn = two.messages[0];
    assert.equal(toolTurn.toolCalls.length, 2, '切尾之后这一条的工具面仍然完整');
  } finally { h.cleanup(); }
});

test('C7 判据7 超大账本 ⇒ 413 payload_too_large（带 details.size），且先 stat 再读 ⇒ 没读内容', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]],
    transcripts: { [CHILD_1]: [] },
  });
  try {
    const file = path.join(h.root, 'transcripts', `${CHILD_1}.jsonl`);
    // 9 MiB：用稀疏文件撑大小（写 9 MiB 真字节要几十毫秒，但 stat 只看 st_size，语义等价）
    await fsp.truncate(file, DELEGATE_TRANSCRIPT_MAX_BYTES + 1024 * 1024);
    const err = await expectDelegationError(
      callTranscript(h, CHILD_1),
      { code: 'payload_too_large', httpStatus: 413 },
    );
    assert.equal(err.details.size, DELEGATE_TRANSCRIPT_MAX_BYTES + 1024 * 1024);
    assert.equal(err.details.max_bytes, DELEGATE_TRANSCRIPT_MAX_BYTES);
    const reads = ledgerReads(h.fsSpy.calls);
    assert.deepEqual(reads, [], '超限的文件一个字节都不许读进内存（上限判定只能靠 stat）');
    assert.equal(transcriptStats(h.fsSpy.calls).length, 1, '判大小靠一次 stat');
  } finally { h.cleanup(); }
});

test('C8 判据8 路径穿越：runId=../../etc ⇒ 400 validation_failed，零 fs 调用（早于归属查询之后读盘）', async () => {
  const h = await makeHarness({ roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]] });
  try {
    await expectDelegationError(
      callList(h, { parentRunId: '../../etc' }),
      { code: 'validation_failed', httpStatus: 400, details: { field: 'runId' } },
    );
    await expectDelegationError(
      callTranscript(h, CHILD_1, { parentRunId: '../../../../etc/passwd' }),
      { code: 'validation_failed', httpStatus: 400, details: { field: 'runId' } },
    );
    await expectDelegationError(
      callTranscript(h, '../../etc/passwd'),
      { code: 'validation_failed', httpStatus: 400, details: { field: 'childRunId' } },
    );
    assert.deepEqual(h.fsSpy.calls, [], '形状非法 ⇒ 一个文件都不许读');
  } finally { h.cleanup(); }
});

test('C13 tail 边界：0 / 501 / 非整数 ⇒ 400 validation_failed（details.field=tail）', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]],
    transcripts: { [CHILD_1]: engineLedgerLines(CHILD_1) },
  });
  try {
    for (const tail of [0, 501, 2.5, 'x', null]) {
      await expectDelegationError(callTranscript(h, CHILD_1, { tail }),
        { code: 'validation_failed', httpStatus: 400, details: { field: 'tail' } });
    }
    const ok = await callTranscript(h, CHILD_1, { tail: 500 });
    assert.equal(ok.truncated, false);
  } finally { h.cleanup(); }
});

test('C14 账本不存在 ⇒ 404 details.reason=no_transcript（与「名册里没这个子」区分开，前端要靠它给空态）', async () => {
  const h = await makeHarness({ roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]] });
  try {
    await expectDelegationError(callTranscript(h, CHILD_1),
      { code: 'not_found', httpStatus: 404, details: { reason: 'no_transcript' } });
  } finally { h.cleanup(); }
});

test('C15 坏行/空行跳过：账本被崩溃截断在最后一行 ⇒ 200 而不是 500', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]],
    transcripts: { [CHILD_1]: [...engineLedgerLines(CHILD_1), '', '{"round":2,"kind":"mes'] },
  });
  try {
    const res = await callTranscript(h, CHILD_1);
    assert.equal(res.totalTurns, 2);
  } finally { h.cleanup(); }
});

// ---------------------------------------------------------------------------
// F 组：折叠口径在本入口的复验（ 那条既有保证）
// ---------------------------------------------------------------------------

test('F1 判据5b 0.23 链式 partOf（msg:1:3 → msg:1:2 → msg:1:1）必须折回 1 条聚合 tool_result', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]],
    transcripts: { [CHILD_1]: [] },
  });
  try {
    const k = (n) => `${CHILD_1}:msg:1:${n}`;
    const rows = [
      { round: 1, kind: 'message', seq: 0, dedupKey: k(0), messages: [{ role: 'assistant', content: [
        { type: 'tool_use', id: 't1', name: 'shell', input: {} },
        { type: 'tool_use', id: 't2', name: 'shell', input: {} },
        { type: 'tool_use', id: 't3', name: 'shell', input: {} },
      ] }] },
      { round: 1, kind: 'message', seq: 1, dedupKey: k(1), messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'r1' }] }] },
      { round: 1, kind: 'message', seq: 2, dedupKey: k(2), partOf: k(1), messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'r2' }] }] },
      // ⚠ 0.23 写侧把 partOf 写成**链**（第 3 片指第 2 片，而不是聚合消息首片）
      { round: 1, kind: 'message', seq: 3, dedupKey: k(3), partOf: k(2), messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: 'r3' }] }] },
      { round: 1, dedupKey: `${CHILD_1}:engine:round:1`, response: { content: [], stopReason: 'tool_use' } },
    ];
    const file = path.join(h.root, 'transcripts', `${CHILD_1}.jsonl`);
    await fsp.writeFile(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

    const folded = foldLedgerRecords(rows.map((r) => ({ ...r })));
    const carrier = folded.find((r) => r.dedupKey === `${CHILD_1}:engine:round:1`);
    const users = carrier.messages.filter((m) => m.role === 'user');
    assert.equal(users.length, 1, `3 个分片必须折回**一条**聚合 user 消息，实际 ${users.length} 条：`
      + JSON.stringify(users.map((m) => m.content.map((b) => b.type))))
      ;
    assert.deepEqual(users[0].content.map((b) => [b.type, b.tool_use_id]),
      [['tool_result', 't1'], ['tool_result', 't2'], ['tool_result', 't3']]);
    // 端点侧同样不给额外的 turn（撤闸后第 3 片会自成一条记录，resume 侧则是 invalid_messages）
    const res = await callTranscript(h, CHILD_1);
    assert.equal(res.totalTurns, 1, '链上的分片不得变成独立 turn');
    assert.deepEqual(res.messages[0].toolCalls.map((c) => [c.name, c.resultPreview]), [
      ['shell', 'r1'], ['shell', 'r2'], ['shell', 'r3'],
    ]);
  } finally { h.cleanup(); }
});

test('F2 投影输入必须是折叠后的记录：把顺序写反（先切原始行再投影）会丢正文', async () => {
  // 这条**不测实现**，它测的是「顺序为什么不能反」这件事仍然为真：
  // 同一批行，全量投影给 2 条 turn，只取尾 2 行投影给 0 条（载体行与正文行被切在两侧）。
  const lines = engineLedgerLines(CHILD_1).map((l) => JSON.parse(l));
  assert.equal(projectTranscriptForDisplay(foldLedgerRecords(lines)).length, 2);
  assert.equal(projectTranscriptForDisplay(foldLedgerRecords(lines.slice(-2))).length, 0);
});

// ---------------------------------------------------------------------------
// H 组：HTTP 接线（鉴权 / 必填参数 / 401 / 状态码）
// ---------------------------------------------------------------------------

async function startHttp() {
  const userSpaceRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'station-delegation-http-'));
  const staticDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'station-delegation-static-'));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'SECRET_INDEX');
  const pool = new DelegationPool();
  pool.sessions.push({
    id: 's1', user_id: USER_A.id, token_hash: auth.hashToken('tok-delegation'),
    created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000),
    last_seen_at: new Date(), revoked_at: null,
  });
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 900_000, blockMs: 60_000, maxEntries: 1000 },
    totpRateLimit: { maxFailures: 5, windowMs: 900_000, blockMs: 60_000, perTokenMaxFailures: 5, maxEntries: 1000 },
    kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30_000,
    maxLoginLength: 128, maxPasswordLength: 256,
    staticDir, userSpaceRoot,
  };
  const server = createServer({ pool, config });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    pool,
    userSpaceRoot,
    cookie: `${config.cookie.name}=tok-delegation`,
    get: (p, cookieHeader) => fetch(`${base}${p}`, { headers: cookieHeader ? { cookie: cookieHeader } : {} }),
    close: async () => {
      await new Promise((res) => server.close(res));
      fs.rmSync(staticDir, { recursive: true, force: true });
      fs.rmSync(userSpaceRoot, { recursive: true, force: true });
    },
  };
}

/** 在 <userSpaceRoot>/<fde>/home/delegation 下写一份名册 + 账本（HTTP 用例走真盘；#1216：目录名 = <fde_name>，不再带 fde- 前缀）。 */
async function seedFiles(userSpaceRoot, fde, { parentRunId = PARENT_RUN, roster = {}, transcripts = {} } = {}) {
  const root = path.join(userSpaceRoot, fde, 'home', 'delegation');
  await fsp.mkdir(path.join(root, 'roster', parentRunId), { recursive: true });
  await fsp.mkdir(path.join(root, 'transcripts'), { recursive: true });
  for (const [childRunId, record] of Object.entries(roster)) {
    await writeRoster(path.join(root, 'roster', parentRunId), childRunId, record);
  }
  for (const [childRunId, lines] of Object.entries(transcripts)) {
    await fsp.writeFile(path.join(root, 'transcripts', `${childRunId}.jsonl`), `${lines.join('\n')}\n`);
  }
}

test('H1 HTTP：两个端点 200 的形状 + 未登录 401 + runId 缺失/非法 400 + 越权 404 与「不存在」逐字相同', async () => {
  const h = await startHttp();
  try {
    await seedFiles(h.userSpaceRoot, 'alice', {
      roster: {
        [CHILD_1]: rosterRecord({ childRunId: CHILD_1 }),
        // CHILD_2：名册里有、账本还没落盘 ⇒ 专用于 `no_transcript` 那一格（state=running 顺带给形状）
        [CHILD_2]: rosterRecord({ childRunId: CHILD_2, state: 'running' }),
      },
      transcripts: { [CHILD_1]: engineLedgerLines(CHILD_1) },
    });
    const list = await h.get(`/api/sessions/${SESSION_A}/delegates?runId=${PARENT_RUN}`, h.cookie);
    assert.equal(list.status, 200);
    const listBody = await list.json();
    assert.deepEqual(Object.keys(listBody).sort(), ['items', 'live_count', 'pagination', 'skipped', 'stale_count']);
    assert.equal(listBody.items[0].childRunId, CHILD_1);
    assert.equal(listBody.items[0].hasTranscript, true);

    const one = await h.get(`/api/sessions/${SESSION_A}/delegates/${CHILD_1}?runId=${PARENT_RUN}&tail=1`, h.cookie);
    assert.equal(one.status, 200);
    const oneBody = await one.json();
    assert.deepEqual(Object.keys(oneBody).sort(),
      ['childRunId', 'messages', 'sessionId', 'state', 'totalTurns', 'truncated'].sort());
    // issue #1288：这个夹具里没有子会话行 ⇒ 必须是 null（不是编出来的 uuid）
    assert.equal(oneBody.sessionId, null);
    assert.equal(oneBody.messages.length, 1);
    assert.equal(oneBody.messages[0].run_id, CHILD_1);

    assert.equal((await h.get(`/api/sessions/${SESSION_A}/delegates?runId=${PARENT_RUN}`)).status, 401);

    const noRun = await h.get(`/api/sessions/${SESSION_A}/delegates`, h.cookie);
    assert.equal(noRun.status, 400);
    assert.deepEqual((await noRun.json()).error.details, { field: 'runId' });

    const traverse = await h.get(`/api/sessions/${SESSION_A}/delegates?runId=../../etc`, h.cookie);
    assert.equal(traverse.status, 400);
    const traverseBody = await traverse.json();
    assert.equal(traverseBody.error.code, 'validation_failed');
    assert.deepEqual(traverseBody.error.details, { field: 'runId' });

    const badTail = await h.get(`/api/sessions/${SESSION_A}/delegates/${CHILD_1}?runId=${PARENT_RUN}&tail=0`, h.cookie);
    assert.equal(badTail.status, 400);
    assert.deepEqual((await badTail.json()).error.details, { field: 'tail' });

    // 越权（B 的 cookie 看不到，直接换 sessionId 归属）与「不存在」同一个体
    const cross = await h.get(`/api/sessions/${SESSION_B}/delegates?runId=${PARENT_RUN}`, h.cookie);
    const missing = await h.get(`/api/sessions/${MISSING_SESSION}/delegates?runId=${PARENT_RUN}`, h.cookie);
    assert.equal(cross.status, 404);
    const crossBody = await cross.json();
    const missingBody = await missing.json();
    assert.deepEqual(crossBody, missingBody, '越权与不存在的响应体必须逐字相同（不泄露存在性）');
    assert.equal(crossBody.error.code, 'not_found');

    const notInRoster = await h.get(
      `/api/sessions/${SESSION_A}/delegates/${CHILD_NOT_ROSTERED}?runId=${PARENT_RUN}`, h.cookie);
    assert.equal(notInRoster.status, 404);
    assert.deepEqual((await notInRoster.json()).error.details, { reason: 'not_in_roster' });

    const noTranscript = await h.get(
      `/api/sessions/${SESSION_A}/delegates/${CHILD_2}?runId=${PARENT_RUN}`, h.cookie);
    assert.equal(noTranscript.status, 404);
    assert.deepEqual((await noTranscript.json()).error.details, { reason: 'no_transcript' });
  } finally { await h.close(); }
});

test('H2 大写 id 归一化：路径参数与 query 参数经 decodeUuid 落小写 ⇒ 名册目录名（引擎写的小写）能命中', async () => {
  const h = await startHttp();
  try {
    await seedFiles(h.userSpaceRoot, 'alice', {
      roster: { [CHILD_1]: rosterRecord({ childRunId: CHILD_1 }) },
      transcripts: { [CHILD_1]: engineLedgerLines(CHILD_1) },
    });
    const res = await h.get(
      `/api/sessions/${SESSION_A}/delegates/${CHILD_1.toUpperCase()}?runId=${PARENT_RUN.toUpperCase()}`, h.cookie);
    assert.equal(res.status, 200, JSON.stringify(await res.json()));
  } finally { await h.close(); }
});

// ---------------------------------------------------------------------------
// I 组：`activity=1`（issue #593，契约 `docs/api/portal.md` §4.4c，含前端消费口径；判据已落在本文件）
// 八格逐条对应设计里那八条；每格都写了「撤掉哪一行会红」。
// ---------------------------------------------------------------------------

/** 活态子的账本：末轮 = 一条 assistant（正文 + 3 个工具调用），3 个 tool_result 用**链式 partOf** 分片落盘。 */
function partOfActivityLedger(runId) {
  const k = (n) => `${runId}:msg:1:${n}`;
  return [
    JSON.stringify({
      round: 0, roundKey: `${runId}:round:0`, dedupKey: `${runId}:engine:round:0:seed`,
      ts: '2026-11-16T10:00:00.000Z',
      messages: [{ role: 'user', content: [{ type: 'text', text: '跑一遍测试并整理结论' }] }],
    }),
    JSON.stringify({
      round: 1, kind: 'message', seq: 0, dedupKey: k(0), roundKey: `${runId}:round:1`,
      ts: '2026-11-16T10:00:01.000Z',
      messages: [{
        role: 'assistant',
        content: [
          { type: 'text', text: '先看两个文件再跑测试' },
          { type: 'tool_use', id: 't1', name: 'readFile', input: { path: 'a.md' } },
          { type: 'tool_use', id: 't2', name: 'readFile', input: { path: 'b.md' } },
          { type: 'tool_use', id: 't3', name: 'shell', input: { command: 'npm test' } },
        ],
      }],
    }),
    JSON.stringify({
      round: 1, kind: 'message', seq: 1, dedupKey: k(1), roundKey: `${runId}:round:1`,
      ts: '2026-11-16T10:00:02.000Z',
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'A 内容' }] }],
    }),
    // ⚠ 0.23 写侧的 partOf 是**链**（第 3 片指第 2 片）：不走折叠链就拿不到这条聚合结果
    JSON.stringify({
      round: 1, kind: 'message', seq: 2, dedupKey: k(2), partOf: k(1), roundKey: `${runId}:round:1`,
      ts: '2026-11-16T10:00:03.000Z',
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'B 内容' }] }],
    }),
    JSON.stringify({
      round: 1, kind: 'message', seq: 3, dedupKey: k(3), partOf: k(2), roundKey: `${runId}:round:1`,
      ts: '2026-11-16T10:00:04.000Z',
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: '2678 tests passed' }] }],
    }),
    JSON.stringify({
      round: 1, roundKey: `${runId}:round:1`, dedupKey: `${runId}:engine:round:1`,
      ts: '2026-11-16T10:00:05.000Z', response: { content: [], stopReason: 'tool_use' }, toolUses: 3,
    }),
  ];
}

/**
 * `kind:'tool_result'` 那一格的夹具：末轮 assistant **只有工具调用**（`input:{}` ⇒ 上游不给 `argsSummary`），
 * 结果走 partOf 链落盘，而轮行**还带着一份 `response.content` 正文副本**（#335 停写前的老形状）。
 * 这个夹具的意义在于它**只有走折叠链才读对**：
 *   · 折叠后 ⇒ 结果与调用配得上对 ⇒ `kind:'tool_result'` + 末片正文；`turns` = 2（seed + assistant）。
 *   · 不走折叠（自己拿原始行喂投影）⇒ 结果在别的记录里配不上对，轮行那份正文副本又自成一条
 *     assistant turn ⇒ `kind:'text'` + `turns` = 3 ⇒ 用例红（这就是判据 8 要的「自己拼原始行 ⇒ 红」）。
 */
function toolResultChainLedger(runId) {
  const k = (n) => `${runId}:msg:1:${n}`;
  return [
    JSON.stringify({
      round: 0, roundKey: `${runId}:round:0`, dedupKey: `${runId}:engine:round:0:seed`,
      ts: '2026-11-16T10:00:00.000Z',
      messages: [{ role: 'user', content: [{ type: 'text', text: '跑测试' }] }],
    }),
    JSON.stringify({
      round: 1, kind: 'message', seq: 0, dedupKey: k(0), roundKey: `${runId}:round:1`,
      ts: '2026-11-16T10:00:01.000Z',
      messages: [{ role: 'assistant', content: [
        { type: 'tool_use', id: 't1', name: 'shell', input: {} },
        { type: 'tool_use', id: 't2', name: 'shell', input: {} },
      ] }],
    }),
    JSON.stringify({
      round: 1, kind: 'message', seq: 1, dedupKey: k(1), roundKey: `${runId}:round:1`,
      ts: '2026-11-16T10:00:02.000Z',
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '编译中' }] }],
    }),
    JSON.stringify({
      round: 1, kind: 'message', seq: 2, dedupKey: k(2), partOf: k(1), roundKey: `${runId}:round:1`,
      ts: '2026-11-16T10:00:03.000Z',
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: '尾部：2678 tests passed' }] }],
    }),
    JSON.stringify({
      round: 1, roundKey: `${runId}:round:1`, dedupKey: `${runId}:engine:round:1`,
      ts: '2026-11-16T10:00:04.000Z',
      // 正文副本：折叠后它被消息行那份**取代**（只出一份条目），不折叠就多出一条 assistant turn
      response: { content: [{ type: 'text', text: '先看两个文件' }], stopReason: 'tool_use' }, toolUses: 2,
    }),
  ];
}

/** 只有一条 assistant 正文的账本（`kind:'text'` 那一格）。 */
function textOnlyLedger(runId) {
  return [
    JSON.stringify({
      round: 0, roundKey: `${runId}:round:0`, dedupKey: `${runId}:engine:round:0:seed`,
      ts: '2026-11-16T10:00:00.000Z',
      messages: [{ role: 'user', content: [{ type: 'text', text: '说句话' }] }],
    }),
    JSON.stringify({
      round: 1, kind: 'message', seq: 0, dedupKey: `${runId}:msg:1:0`, roundKey: `${runId}:round:1`,
      ts: '2026-11-16T10:00:01.000Z',
      messages: [{ role: 'assistant', content: [{ type: 'text', text: '正在整理结论…' }] }],
    }),
    JSON.stringify({
      round: 1, roundKey: `${runId}:round:1`, dedupKey: `${runId}:engine:round:1`,
      ts: '2026-11-16T10:00:02.000Z', response: { content: [], stopReason: 'end_turn' },
    }),
  ];
}

/** 账本 .jsonl 上的读面（`stat` / `readFile`），`existsSync` 不算（它是 `hasTranscript` 唯一允许的动作）。 */
const ledgerOps = (calls) => calls
  .filter(([op, p]) => p.endsWith('.jsonl') && (op === 'stat' || CONTENT_READ_OPS.has(op)));
const ledgerReads = (calls) => calls
  .filter(([op, p]) => p.endsWith('.jsonl') && CONTENT_READ_OPS.has(op));

test('I1 判据1 不带 activity ⇒ items 逐字段与今天相同、`activity` 键不存在；带了才多这一个键', async () => {
  const h = await makeHarness({
    roster: [
      [CHILD_1, rosterRecord({ childRunId: CHILD_1, createdAt: 1_000, state: 'running', endedAt: undefined })],
      [CHILD_2, rosterRecord({ childRunId: CHILD_2, createdAt: 2_000, state: 'completed' })],
    ],
    transcripts: { [CHILD_1]: partOfActivityLedger(CHILD_1), [CHILD_2]: textOnlyLedger(CHILD_2) },
  });
  try {
    const WHITE_LIST = [
      'childRunId', 'createdAt', 'cwd', 'endedAt', 'errorMessage', 'hasTranscript', 'model',
      // issue #1288：DTO 新增的一格（有子会话时是那个 uuid，旧子为 null）——白名单仍是显式清单，不是摊开 record
      'resultTruncated', 'sessionId', 'state', 'termination', 'updatedAt',
    ].sort();
    // ① 不带：形状与今天逐字段相同，`activity` 一格都不许多（变异「无条件给每条加 activity」⇒ 这里红）
    const plain = await callList(h);
    assert.deepEqual(Object.keys(plain).sort(), ['items', 'live_count', 'pagination', 'skipped', 'stale_count']);
    for (const item of plain.items) {
      assert.deepEqual(Object.keys(item).sort(), WHITE_LIST, `白名单外的键进了响应：${JSON.stringify(item)}`);
      assert.ok(!('activity' in item), `不带 activity=1 却多了 activity 键：${JSON.stringify(item)}`);
    }
    assert.ok(!JSON.stringify(plain).includes('"activity"'));
    assert.deepEqual(ledgerReads(h.fsSpy.calls), [], '不带 activity ⇒ 一个账本都不许读（成本口径与今天相同）');

    // ② 带了：白名单**减去**原样 + 只多 `activity` 这一个键，其余一格不少（DTO 白名单不变）
    clearActivityCache();
    const withAct = await callList(h, { activity: true });
    assert.deepEqual(Object.keys(withAct).sort(), ['items', 'live_count', 'pagination', 'skipped', 'stale_count']);
    for (const item of withAct.items) {
      assert.deepEqual(Object.keys(item).sort(), [...WHITE_LIST, 'activity'].sort());
    }
    // 活态那一条拿到了摘要，终态那一条没读盘（I2 管计数，这里只管形状）
    assert.equal(withAct.items[0].activity.kind, 'tool');
    assert.equal(withAct.items[1].activity.kind, 'none');
    // ③ 除 `activity` 外两条响应逐字段相同（「不改变现有响应形状」的可执行形式）
    const stripped = withAct.items.map(({ activity, ...rest }) => rest); // eslint-disable-line no-unused-vars
    assert.deepEqual(stripped, plain.items);
  } finally { h.cleanup(); }
});

test('I2 判据2 只对活态子读账本：终态子 stat/readFile 全 0（撤掉 state 闸 ⇒ 红）', async () => {
  const h = await makeHarness({
    roster: [
      [CHILD_1, rosterRecord({ childRunId: CHILD_1, createdAt: 1_000, state: 'running' })],
      [CHILD_2, rosterRecord({ childRunId: CHILD_2, createdAt: 2_000, state: 'completed' })],
    ],
    transcripts: { [CHILD_1]: partOfActivityLedger(CHILD_1), [CHILD_2]: textOnlyLedger(CHILD_2) },
  });
  try {
    const res = await callList(h, { activity: true });
    const ops = ledgerOps(h.fsSpy.calls);
    assert.ok(ops.every(([ , p]) => p.includes(CHILD_1)), `终态子的账本被碰了：${JSON.stringify(ops)}`);
    assert.equal(new Set(ops.map(([, p]) => p)).size, 1, '只有活态那一个文件上过');
    assert.equal(ledgerReads(h.fsSpy.calls).length, 1, '活态子读一次，终态子零读');
    assert.equal(res.items[1].state, 'completed');
    // 终态子的 activity：**没 stat 就没写盘证据** ⇒ `at` 不写（「不给的字段不写」），turns 也不能编
    assert.deepEqual(res.items[1].activity, { kind: 'none', turns: null, stale: false });
    assert.ok(!('at' in res.items[1].activity), '没读盘就不许给 at（写盘证据只能来自 stat）');
  } finally { h.cleanup(); }
});

test('I3 判据3 缓存命中：同 (size,mtime) 第二次 readFile = 0 且 activity 相同；clearActivityCache 后又读（变异「去掉缓存」⇒ 红）', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'running' })]],
    transcripts: { [CHILD_1]: partOfActivityLedger(CHILD_1) },
  });
  try {
    assert.equal(activityCacheSize(), 0, 'harness 必须把进程级缓存清干净（跨用例命中 = 假绿）');
    const first = await callList(h, { activity: true });
    const readsAfterFirst = ledgerReads(h.fsSpy.calls).length;
    assert.equal(readsAfterFirst, 1, '第一发必须真读一次');
    assert.ok(activityCacheSize() >= 1, '读完要落缓存');

    const second = await callList(h, { activity: true });
    assert.equal(ledgerReads(h.fsSpy.calls).length, readsAfterFirst, '第二发缓存命中 ⇒ 零 readFile');
    assert.deepEqual(second.items[0].activity, first.items[0].activity);
    // 命中仍要 stat（键就是 (size,mtime)，不 stat 就不知道变没变）：稳态成本 = N 次 stat
    assert.ok(ledgerOps(h.fsSpy.calls).some(([op]) => op === 'stat'));

    // 显式清理口存在且真的清了：否则「可注入清理」这条是空的
    clearActivityCache();
    assert.equal(activityCacheSize(), 0);
    await callList(h, { activity: true });
    assert.equal(ledgerReads(h.fsSpy.calls).length, readsAfterFirst + 1, '清完缓存要回落到真读');
  } finally { h.cleanup(); }
});

test('I4 判据4 账本 > 8MiB ⇒ 不读、kind:none、不 413 也不 500（抽屉那条才 413）', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'running' })]],
    transcripts: { [CHILD_1]: [] },
  });
  try {
    await fsp.truncate(path.join(h.root, 'transcripts', `${CHILD_1}.jsonl`),
      DELEGATE_TRANSCRIPT_MAX_BYTES + 1024 * 1024);
    const res = await callList(h, { activity: true }); // 不许抛：降级而不是打故障
    assert.equal(res.items.length, 1);
    assert.deepEqual(res.items[0].activity, {
      at: res.items[0].activity.at, kind: 'none', turns: null, stale: false,
    });
    assert.ok(Number.isFinite(res.items[0].activity.at), 'at 来自 stat，超限也拿得到');
    assert.equal(ledgerReads(h.fsSpy.calls).length, 0, '超限的文件一个字节都不许读进内存');
    assert.equal(ledgerOps(h.fsSpy.calls).length, 1, '判大小只花一次 stat');
  } finally { h.cleanup(); }
});

test('I5 判据5 越权先于形状：非属主 + 非法 runId ⇒ 404 session not found（先校验 runId 就红）', async () => {
  const h = await makeHarness({ roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]] });
  try {
    // 越权 + 形状非法同时成立 ⇒ 只能是 404（400 会把「这个 session 存在」泄露给外人）
    await expectDelegationError(
      listDelegates({ ...h, userId: USER_B.id, parentRunId: 'not-a-uuid', activity: true }),
      { code: 'not_found', httpStatus: 404 },
    );
    // 反面对照：属主本人形状非法 ⇒ 仍然 400（不是被兼平成 404）
    await expectDelegationError(
      callList(h, { parentRunId: '../../etc', activity: true }),
      { code: 'validation_failed', httpStatus: 400, details: { field: 'runId' } },
    );
    assert.deepEqual(h.fsSpy.calls, [], '两条路都不该读一个文件');
  } finally { h.cleanup(); }
});

/**
 * 判据 6 的**边界**（别读成「整条 HTTP 请求只有 1 条 SQL」）：这里数的是
 * **`listDelegates()` 这个函数内部**发的语句数——`activity=1` 那条 join 要把
 * 属主 / `fde_name` / 父 run 状态一次拿齐（复用 `resolveScope` 的三连 ⇒ 这里红）。
 * 走完整端点时还有**既有** `requireSession()` 的认证查询（会话 cookie 那一条，#593 之前就在，
 * 不属本单口径也不该被算进来）⇒ 后来人别拿这条断言去推「一次 `GET .../delegates?activity=1`
 * 全链路只查库一次」。
 */
test('I6 判据6 listDelegates 的 SQL 条数是**每请求常量**（#1288 后：join + 整页一次子会话映射 = 2 条）', async () => {
  const h = await makeHarness({ roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'running' })]] });
  let baselineCount;
  try {
    await callList(h, { activity: true });
    // #593 的那一条 join + issue #1288 的**整页一次**子会话映射（不是每条一次）⇒ 两条。
    assert.equal(h.pool.sqlLog.length, 2, `join + 子会话映射共两条：${JSON.stringify(h.pool.sqlLog)}`);
    baselineCount = h.pool.sqlLog.length;
    assert.match(h.pool.sqlLog[1], /kind = 'subagent' AND parent_run_id = \$1/, '第二条是子会话映射（按父 run 一次拿全）');
    const sql = h.pool.sqlLog[0];
    for (const table of ['chat_sessions', 'users', 'runs']) {
      assert.ok(sql.includes(table), `那条 join 少了 ${table}：${sql}`);
    }
  } finally { h.cleanup(); }

  // 三条子 ⇒ 条数**不变**。这才是成本红线本身：红在「按条查」，不是红在「比昨天多一条」。
  const many = await makeHarness({
    roster: [
      [CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'running' })],
      [CHILD_2, rosterRecord({ childRunId: CHILD_2, state: 'running' })],
      [CHILD_NOT_ROSTERED, rosterRecord({ childRunId: CHILD_NOT_ROSTERED, state: 'running' })],
    ],
  });
  try {
    await callList(many, { activity: true });
    assert.equal(many.pool.sqlLog.length, baselineCount,
      `三条子的 SQL 条数必须与一条相同：${JSON.stringify(many.pool.sqlLog)}`);
  } finally { many.cleanup(); }

  // 对照：不带 activity 走原路（3 + 1 = 4 条）——这条断言只为「我没顺手改基端点」作证
  const base = await makeHarness({ roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]] });
  try {
    await callList(base);
    assert.equal(base.pool.sqlLog.length, 4);
  } finally { base.cleanup(); }
});

test('I7 判据7 stale：父 run 终态 + 子活态 ⇒ true；父活态 ⇒ false；且**不进缓存**（恒 false ⇒ 红）', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'running' })]],
    transcripts: { [CHILD_1]: partOfActivityLedger(CHILD_1) },
  });
  try {
    h.pool.runs.find((r) => r.id === PARENT_RUN).status = 'running';
    const live = await callList(h, { activity: true });
    assert.equal(live.items[0].activity.stale, false, '父 run 还在跑 ⇒ 不许标 stale');

    h.pool.runs.find((r) => r.id === PARENT_RUN).status = 'finished';
    // 账本一个字节没变 ⇒ 这一发**必然**命中缓存；stale 若被缓存过，这里就会假绿成 false
    const done = await callList(h, { activity: true });
    assert.equal(done.items[0].activity.stale, true, '父终态 + 子还写着 running ⇒ stale（设计 §4.4 ③）');
    assert.equal(ledgerReads(h.fsSpy.calls).length, 1, 'stale 翻转不该多花一次账本读');
    assert.equal(done.items[0].activity.kind, live.items[0].activity.kind, '除 stale 外摘要不变');

    h.pool.runs.find((r) => r.id === PARENT_RUN).status = 'failed';
    const failed = await callList(h, { activity: true });
    assert.equal(failed.items[0].activity.stale, true, 'failed 也是终态');
  } finally { h.cleanup(); }
});

test('I8 判据8 summarizeActivity：tool / text / none 三格 + 120 字上限 + partOf 夹具钉住折叠链', async () => {
  // 三格（纯函数，不碰盘）：**不给的字段不写**
  assert.deepEqual(summarizeActivity([]), { turns: 0, kind: 'none' });
  assert.deepEqual(
    summarizeActivity([{ role: 'assistant', text: '', toolCalls: [{ name: 'shell', argsSummary: 'command=npm test' }] }]),
    { turns: 1, kind: 'tool', tool: 'shell', args: 'command=npm test' },
  );
  assert.deepEqual(summarizeActivity([{ role: 'user', text: '任务' }, { role: 'assistant', text: '正在整理结论…' }]),
    { turns: 2, kind: 'text', text: '正在整理结论…' });
  // 一轮多工具 ⇒ 取**最后一个带 argsSummary 的**（那才是「刚在做的那一步」）；user 消息不算动作
  assert.deepEqual(
    summarizeActivity([
      { role: 'user', text: '任务' },
      { role: 'assistant', text: '先看', toolCalls: [{ name: 'a', argsSummary: 'x' }, { name: 'b' }] },
    ]),
    { turns: 2, kind: 'tool', tool: 'a', args: 'x' },
  );
  // 截断口径（与 `clipSnippet` 的注释逐字同尺）：**正文** 120 码点 + 末位 `…` ⇒ **总长最多 121**；
  // 按码点数（emoji 不会被切半）。没超限的一侧也必须照原样出（不多不少）。
  const short = summarizeActivity([{ role: 'assistant', text: '短句' }]);
  assert.equal(short.text, '短句', '没超限不许被动过');
  const long = summarizeActivity([{ role: 'assistant', text: '汉'.repeat(200) }]);
  assert.equal(Array.from(long.text).length, ACTIVITY_SNIPPET_MAX_CHARS + 1, '总长 = 120 正文 + 1 省略号');
  assert.ok(long.text.endsWith('…'));
  const emoji = summarizeActivity([{ role: 'assistant', text: '😀'.repeat(200) }]);
  assert.equal(Array.from(emoji.text).length, ACTIVITY_SNIPPET_MAX_CHARS + 1, '120 个 emoji + 省略号');
  assert.ok(!/[\uD800-\uDBFF]$/.test(emoji.text), '末位是落单高位代理 = 代理对被切半 = 乱码');

  // 端点那一格：**partOf 分片链夹具** ⇒ 必须走 foldLedgerRecords → projectTranscriptForDisplay
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'running' })]],
    transcripts: { [CHILD_1]: partOfActivityLedger(CHILD_1) },
  });
  try {
    const res = await callList(h, { activity: true });
    assert.deepEqual(res.items[0].activity, {
      at: res.items[0].activity.at,
      turns: 2,                        // 折叠后的**逻辑消息**数（1 seed + 1 assistant），不是原始行数
      kind: 'tool',
      tool: 'shell',                   // 最后一个带 argsSummary 的调用
      args: 'command=npm test',        // 来自折叠后的 argsSummary，不是原始 input 行
      stale: false,
    });
    // 「与抽屉同源」不是嘴上说的：turns 必须等于抽屉的 totalTurns
    const drawer = await callTranscript(h, CHILD_1);
    assert.equal(res.items[0].activity.turns, drawer.totalTurns, 'activity 与抽屉的折叠口径必须同一份');
    assert.deepEqual(drawer.messages[1].toolCalls.map((c) => c.resultPreview), ['A 内容', 'B 内容', '2678 tests passed']);
  } finally { h.cleanup(); }

  // `kind:'text'` 那一格走真账本（assistant 只有正文）
  const t = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'queued' })]],
    transcripts: { [CHILD_1]: textOnlyLedger(CHILD_1) },
  });
  try {
    const res = await callList(t, { activity: true });
    assert.deepEqual(res.items[0].activity, {
      at: res.items[0].activity.at, turns: 2, kind: 'text', text: '正在整理结论…', stale: false,
    });
  } finally { t.cleanup(); }

  // 折叠链反证那一格：partOf 链 + 轮行正文副本 ⇒ 答案**只有**走 fold 才对
  const c = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'running' })]],
    transcripts: { [CHILD_1]: toolResultChainLedger(CHILD_1) },
  });
  try {
    const res = await callList(c, { activity: true });
    assert.deepEqual(res.items[0].activity, {
      at: res.items[0].activity.at, turns: 2, kind: 'tool_result', text: '尾部：2678 tests passed', stale: false,
    });
    assert.equal(res.items[0].activity.turns, (await callTranscript(c, CHILD_1)).totalTurns);
    // 纯函数那一侧同形（证明上面那个结果来自折叠后的展示消息，不是原始行）
    assert.deepEqual(
      summarizeActivity([{ role: 'user', text: '跑测试' }, {
        role: 'assistant', text: '',
        toolCalls: [{ name: 'shell', resultPreview: '编译中' }, { name: 'shell', resultPreview: '尾部：2678 tests passed' }],
      }]),
      { turns: 2, kind: 'tool_result', text: '尾部：2678 tests passed' },
    );
  } finally { c.cleanup(); }

  // `kind:'none'` 那一格：账本在但空的（子刚起、还没落正文）
  const e = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'queued' })]],
    transcripts: { [CHILD_1]: [] },
  });
  try {
    const res = await callList(e, { activity: true });
    assert.equal(res.items[0].activity.kind, 'none');
    assert.equal(res.items[0].activity.turns, 0);
    assert.ok(!('tool' in res.items[0].activity) && !('text' in res.items[0].activity));
  } finally { e.cleanup(); }
});

test('I9 判据1 端点面：query `activity` **只认字符串 1**（0/true/yes/空/缺席 ⇒ 与不带逐字相同）', async () => {
  const h = await startHttp();
  try {
    await seedFiles(h.userSpaceRoot, 'alice', {
      roster: { [CHILD_1]: rosterRecord({ childRunId: CHILD_1, state: 'running' }) },
      transcripts: { [CHILD_1]: partOfActivityLedger(CHILD_1) },
    });
    const base = await (await h.get(`/api/sessions/${SESSION_A}/delegates?runId=${PARENT_RUN}`, h.cookie)).json();
    assert.ok(!('activity' in base.items[0]), JSON.stringify(base.items[0]));
    for (const q of ['', '&activity=0', '&activity=true', '&activity=yes', '&activity=']) {
      const res = await h.get(`/api/sessions/${SESSION_A}/delegates?runId=${PARENT_RUN}${q}`, h.cookie);
      assert.equal(res.status, 200, q);
      assert.deepEqual(await res.json(), base, `activity=${JSON.stringify(q)} 被当成了开启`);
    }
    const on = await h.get(`/api/sessions/${SESSION_A}/delegates?runId=${PARENT_RUN}&activity=1`, h.cookie);
    assert.equal(on.status, 200);
    const onBody = await on.json();
    assert.equal(onBody.items[0].activity.kind, 'tool');
    assert.equal(onBody.items[0].activity.stale, false);
  } finally { await h.close(); }
});

test('I10 判据5/6 端点面：activity=1 的越权仍是 404 不泄露存在性；runId 必填不变', async () => {
  const h = await startHttp();
  try {
    await seedFiles(h.userSpaceRoot, 'alice', {
      roster: { [CHILD_1]: rosterRecord({ childRunId: CHILD_1, state: 'running' }) },
      transcripts: { [CHILD_1]: partOfActivityLedger(CHILD_1) },
    });
    const cross = await h.get(`/api/sessions/${SESSION_B}/delegates?runId=${PARENT_RUN}&activity=1`, h.cookie);
    const missing = await h.get(`/api/sessions/${MISSING_SESSION}/delegates?runId=${PARENT_RUN}&activity=1`, h.cookie);
    assert.equal(cross.status, 404);
    assert.deepEqual(await cross.json(), await missing.json(), '越权与不存在的响应体必须逐字相同');

    const badShape = await h.get(`/api/sessions/${SESSION_A}/delegates?runId=../../etc&activity=1`, h.cookie);
    assert.equal(badShape.status, 400);
    assert.deepEqual((await badShape.json()).error.details, { field: 'runId' });

    const noRun = await h.get(`/api/sessions/${SESSION_A}/delegates?activity=1`, h.cookie);
    assert.equal(noRun.status, 400);
    assert.deepEqual((await noRun.json()).error.details, { field: 'runId' });
  } finally { await h.close(); }
});

test('I11 activity 的读面只有 .jsonl 的 stat + 有界读（无上限 readFile 出局；不写盘）', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'running' })]],
    transcripts: { [CHILD_1]: partOfActivityLedger(CHILD_1) },
  });
  try {
    await callList(h, { activity: true });
    const ops = [...new Set(h.fsSpy.calls.filter(([ , p]) => p.endsWith('.jsonl')).map(([op]) => op))].sort();
    assert.deepEqual(ops, ['existsSync', 'readBounded', 'stat'],
      `activity 只许在 .jsonl 上加 stat + **有界**读（existsSync 是 hasTranscript 的既有动作）：${JSON.stringify(ops)}`);
    // #593 必修 B：内容读必须是**有界**的那一种，不许退化成无上限 readFile
    assert.ok(!ops.includes('readFile'), 'activity 用了无上限 readFile ⇒ 8MiB 闸只是建议');
  } finally { h.cleanup(); }
});

// ---------------------------------------------------------------------------
// J 组：独立验收（copilot 只读）BLOCK 的两条必修
// ---------------------------------------------------------------------------

test('J1 必修A query runId 不再被双重解码：%25 / 坏转义 ⇒ 400 validation_failed，不是 500', async () => {
  const h = await startHttp();
  try {
    await seedFiles(h.userSpaceRoot, 'alice', {
      roster: { [CHILD_1]: rosterRecord({ childRunId: CHILD_1, state: 'running' }) },
      transcripts: { [CHILD_1]: partOfActivityLedger(CHILD_1) },
    });
    // `%25` → URLSearchParams 已解出 '%' → 旧实现再 decodeURIComponent('%') 抛 URIError → 兜底 500 internal
    for (const raw of ['%25', '%E0%A4%A', '%', '%zz', '%2']) {
      const res = await h.get(`/api/sessions/${SESSION_A}/delegates?runId=${raw}`, h.cookie);
      const body = await res.json();
      assert.equal(res.status, 400, `runId=${raw} 期望 400，实际 ${res.status}：${JSON.stringify(body)}`);
      assert.equal(body.error.code, 'validation_failed', raw);
      assert.deepEqual(body.error.details, { field: 'runId' }, raw);
      assert.notEqual(res.status, 500, `双重解码又回来了：runId=${raw}`);
    }
    // activity=1 那条路同样不能漏（它是本单新增的入口）
    const act = await h.get(`/api/sessions/${SESSION_A}/delegates?runId=%25&activity=1`, h.cookie);
    assert.equal(act.status, 400);
    assert.deepEqual((await act.json()).error.details, { field: 'runId' });

    // 反向对照①：大写 uuid 仍工作（小写归一化没丢——名册目录名是引擎写的小写值）
    const upper = await h.get(
      `/api/sessions/${SESSION_A}/delegates?runId=${PARENT_RUN.toUpperCase()}`, h.cookie);
    const upperBody = await upper.json();
    assert.equal(upper.status, 200, JSON.stringify(upperBody));
    assert.equal(upperBody.items[0].childRunId, CHILD_1);
    // 反向对照②：`%2e%2e%2f` 这类**能解**的编码仍落到 delegation.js 的形状 400（不是被放行成路径片段）
    const enc = await h.get(`/api/sessions/${SESSION_A}/delegates?runId=%2e%2e%2fetc`, h.cookie);
    assert.equal(enc.status, 400);
    assert.deepEqual((await enc.json()).error.details, { field: 'runId' });
  } finally { await h.close(); }
});

test('J2 必修B stat 后账本又涨过上限 ⇒ 有界读兜住并降级（不解析半本、不 500）', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'running' })]],
    transcripts: { [CHILD_1]: partOfActivityLedger(CHILD_1) },
  });
  try {
    // 桩：stat 说「很小、没超限」（真实竞态里的那一瞬间），readBounded 说「读的时候已经超限了」
    h.fsSpy.stat = (p) => {
      h.fsSpy.calls.push(['stat', p]);
      return Promise.resolve({ size: 1024, mtimeMs: 1_794_198_479_703.4 });
    };
    h.fsSpy.readBounded = (p, maxBytes) => {
      h.fsSpy.calls.push(['readBounded', p, maxBytes]);
      return Promise.resolve({ text: '', tooLarge: true });
    };
    clearActivityCache();
    const res = await callList(h, { activity: true }); // 不许抛
    assert.deepEqual(res.items[0].activity, {
      at: 1_794_198_479_703, kind: 'none', turns: null, stale: false,
    }, '竞态命中时必须走与「超限」同一支降级');
    assert.ok(Number.isInteger(res.items[0].activity.at), 'at 要落回整数 epoch ms');
    // 上限真的传给了读侧（而不是只在 stat 上判一次就无上限 readFile）
    const bounded = h.fsSpy.calls.filter(([op]) => op === 'readBounded');
    assert.equal(bounded.length, 1);
    assert.equal(bounded[0][2], DELEGATE_TRANSCRIPT_MAX_BYTES, 'product 代码要把上限交给有界读');
    assert.equal(ledgerReads(h.fsSpy.calls).length, 1, '超限降级不该再补一次无上限 readFile');
  } finally { h.cleanup(); }

  // 真实现那一侧：无论文件多大，**一次 read 最多要 maxBytes+1 字节**
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'station-bounded-'));
  try {
    const big = path.join(dir, 'big.jsonl');
    await fsp.writeFile(big, 'x'.repeat(1000));
    const small = await nodeFs.readBounded(big, 4096);
    assert.equal(small.tooLarge, false);
    assert.equal(small.text.length, 1000, '没超限要拿到全文');
    const over = await nodeFs.readBounded(big, 10);
    assert.equal(over.tooLarge, true, '超过上限必须判 tooLarge 而不是返回截断半本');
    assert.equal(over.text, '', '半本正文不许外流（调用方要的是降级，不是残缺数据）');
    // 稀疏大文件：真读一次，验证它不会把 9MiB 拉进内存（读满 maxBytes+1 就停）
    const huge = path.join(dir, 'huge.jsonl');
    await fsp.writeFile(huge, 'y'.repeat(64));
    await fsp.truncate(huge, DELEGATE_TRANSCRIPT_MAX_BYTES + 1024);
    const hugeRead = await nodeFs.readBounded(huge, DELEGATE_TRANSCRIPT_MAX_BYTES);
    assert.equal(hugeRead.tooLarge, true);
    // 文件不存在 ⇒ 抛 ENOENT（product 代码把它折成同一支降级，见 J3）
    await assert.rejects(() => nodeFs.readBounded(path.join(dir, 'nope.jsonl'), 10),
      (err) => err.code === 'ENOENT');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('J3 必修B 读中途 ENOENT ⇒ 同一支降级（stat 与 read 之间被 TTL 扫掉）', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'running' })]],
    transcripts: { [CHILD_1]: partOfActivityLedger(CHILD_1) },
  });
  try {
    h.fsSpy.readBounded = (p, maxBytes) => {
      h.fsSpy.calls.push(['readBounded', p, maxBytes]);
      return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    };
    const res = await callList(h, { activity: true });
    assert.deepEqual(res.items[0].activity, {
      at: res.items[0].activity.at, kind: 'none', turns: null, stale: false,
    });
  } finally { h.cleanup(); }
});

test('J4 顺手1 缓存键真的按 size 变：size 变了 ⇒ 换键 ⇒ 重新读（不是拿旧摘要）', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1, state: 'running' })]],
    transcripts: { [CHILD_1]: textOnlyLedger(CHILD_1) },
  });
  try {
    // `at` = `Math.floor(stat.mtimeMs)`，而「两次写落在不同毫秒」**不是**机器能保证的事：
    // GitHub runner 上追加就发生在同一毫秒里，`notEqual(第二次 at, 第一次 at)` 于是假红
    // （CI 实测 `notStrictEqual expected: 1794846022708 actual: 1794846022708`，两个数相同）。
    // ⇒ 写盘证据一律 `utimes` 钉成**固定值**（与真实时钟无关），断言「at == 钉进去的那个值」；
    //   键按 size 变那一元则单独验：第三段把 mtime **钉回同一个值**，只剩 size 一元在动。
    const LEDGER = path.join(h.root, 'transcripts', `${CHILD_1}.jsonl`);
    const M_FIRST_S = 1_700_000_000; // 2023-11-14T22:13:20Z
    const M_SECOND_S = 1_800_000_000; // 2027-01-15T08:00:00Z
    const setMtime = (epochSec) => fsp.utimes(LEDGER, epochSec, epochSec);

    await setMtime(M_FIRST_S);
    const first = await callList(h, { activity: true });
    assert.equal(first.items[0].activity.kind, 'text');
    assert.equal(first.items[0].activity.at, M_FIRST_S * 1000, 'at 是写盘证据：要等于 stat 到的那个 mtime（钉进去的固定值）');
    const reads = ledgerReads(h.fsSpy.calls).length;

    // 追加一行 ⇒ size 与 mtime 都变 ⇒ 必须换键重读，摘要跟着变
    await fsp.appendFile(LEDGER,
      `${JSON.stringify({
        round: 2, kind: 'message', seq: 0, dedupKey: `${CHILD_1}:msg:2:0`, roundKey: `${CHILD_1}:round:2`,
        ts: '2026-11-16T10:00:09.000Z',
        messages: [{ role: 'assistant', content: [
          { type: 'text', text: '跑测试' },
          { type: 'tool_use', id: 'z1', name: 'shell', input: { command: 'npm run lint' } },
        ] }],
      })}\n`);
    await setMtime(M_SECOND_S);
    const second = await callList(h, { activity: true });
    assert.equal(ledgerReads(h.fsSpy.calls).length, reads + 1, 'size 变了却没重读 ⇒ 缓存键没带上 size');
    assert.equal(second.items[0].activity.kind, 'tool', '摘要要跟着新账本走，不能吃缓存');
    assert.equal(second.items[0].activity.args, 'command=npm run lint');
    assert.equal(second.items[0].activity.at, M_SECOND_S * 1000, 'at 必须是这次写盘的 mtime（不是上一次的）');

    // 同一份内容再拉一次 ⇒ 命中缓存，零新增读（键里那两元都稳定）
    const stableReads = ledgerReads(h.fsSpy.calls).length;
    await callList(h, { activity: true });
    assert.equal(ledgerReads(h.fsSpy.calls).length, stableReads);

    // 键里 **size 那一元单独验**：mtime 钉回上一次那个固定值（真实时钟不参与），只剩 size 在动
    // ⇒ 「缓存键没带 size」必然命中旧键（变异必红），不再靠「两次写碰巧差一毫秒」兜底。
    await fsp.appendFile(LEDGER,
      `${JSON.stringify({
        round: 3, kind: 'message', seq: 0, dedupKey: `${CHILD_1}:msg:3:0`, roundKey: `${CHILD_1}:round:3`,
        ts: '2026-11-16T10:00:10.000Z',
        messages: [{ role: 'assistant', content: [
          { type: 'tool_use', id: 'z2', name: 'shell', input: { command: 'git status' } },
        ] }],
      })}\n`);
    await setMtime(M_SECOND_S);
    const third = await callList(h, { activity: true });
    assert.equal(ledgerReads(h.fsSpy.calls).length, stableReads + 1,
      'mtime 没变而 size 变了 ⇒ 照样要换键重读（键里那元 size 才是本用例的正身）');
    assert.equal(third.items[0].activity.at, M_SECOND_S * 1000, 'mtime 钉着不动 ⇒ 写盘证据 at 也钉着不动');
    assert.equal(third.items[0].activity.args, 'command=git status', '摘要要跟着 size 变化走（拿旧键命中就还是 round:2 那条）');
  } finally { h.cleanup(); }
});

// ---------------------------------------------------------------------------
// N 组（issue #1213 切片 4）：子 run 名册的**页码式**分页（§1.3）
//   `GET /api/sessions/:id/delegates?runId=…[&activity=1][&page=&page_size=]`
//   → `{ items, skipped, pagination: { page, page_size, total, total_pages } }`
//   判据：逐页并集 = 全部子 run、无重复无遗漏；四字段元数据；越界页短路；既有筛选参数保留。
// ---------------------------------------------------------------------------

/** n 个子 run id（`sub-<uuid>` 形状，升序 createdAt 用序号当偏移）。 */
function childIds(count) {
  return Array.from({ length: count }, (_, i) => `sub-00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
}

test('N1 逐页并集：15 个子 run 按 page_size=10 分两页，无重复无遗漏、按 createdAt 升序', async () => {
  const ids = childIds(15);
  const h = await makeHarness({
    roster: ids.map((id, i) => [id, rosterRecord({ childRunId: id, createdAt: 1_700_000_000_000 + i })]),
  });
  try {
    const p1 = await callList(h);
    assert.deepEqual(p1.pagination, { page: 1, page_size: 10, total: 15, total_pages: 2 });
    assert.equal(p1.items.length, 10, '默认每页 10 条');
    assert.equal(p1.skipped, 0);

    const p2 = await callList(h, { page: 2 });
    assert.deepEqual(p2.pagination, { page: 2, page_size: 10, total: 15, total_pages: 2 });
    assert.equal(p2.items.length, 5, '末页只剩 5 条');

    const union = [...p1.items, ...p2.items].map((item) => item.childRunId);
    assert.deepEqual(union, ids, '两页并集 = 全部子 run，且保持 createdAt 升序');
    assert.equal(new Set(union).size, union.length, '两页之间无重复');
  } finally { h.cleanup(); }
});

test('N2 pagination 四字段：page / page_size 回显生效值（非法回落、page_size 超上限夹到 100）', async () => {
  const ids = childIds(3);
  const h = await makeHarness({
    roster: ids.map((id, i) => [id, rosterRecord({ childRunId: id, createdAt: 1_700_000_000_000 + i })]),
  });
  try {
    const bad = await callList(h, { page: 'abc', pageSize: '-1' });
    assert.deepEqual(bad.pagination, { page: 1, page_size: 10, total: 3, total_pages: 1 },
      '非法 page / page_size ⇒ 回落 1 / 10');
    assert.equal(bad.items.length, 3);

    const huge = await callList(h, { page: 1, pageSize: 999 });
    assert.equal(huge.pagination.page_size, 100, 'page_size 超上限夹到 100');
    assert.equal(huge.pagination.total, 3);
    assert.equal(huge.pagination.total_pages, 1);
  } finally { h.cleanup(); }
});

test('N3 越界页（含极大 page）短路：空 items + 真实元数据，且不读任何账本、不调 activity', async () => {
  const ids = childIds(5);
  const h = await makeHarness({
    roster: ids.map((id, i) => [
      id, rosterRecord({ childRunId: id, state: 'running', createdAt: 1_700_000_000_000 + i }),
    ]),
    transcripts: Object.fromEntries(ids.map((id) => [id, engineLedgerLines(id)])),
  });
  try {
    const out = await callList(h, { activity: true, page: 99, pageSize: 2 });
    assert.deepEqual(out.items, [], '越界页没有行');
    assert.deepEqual(out.pagination, { page: 99, page_size: 2, total: 5, total_pages: 3 },
      '越界页照回真实元数据（page 原样回显，不是 404 也不是夹回来）');
    assert.deepEqual(ledgerReads(h.fsSpy.calls), [], '越界页一个账本都不许读');

    const extreme = await callList(h, { activity: true, page: 999999999, pageSize: 10 });
    assert.deepEqual(extreme.items, [], '极大 page 同样短路（不炸 500）');
    assert.deepEqual(extreme.pagination, { page: 999999999, page_size: 10, total: 5, total_pages: 1 });
  } finally { h.cleanup(); }
});

test('N4 activity=1 只为本页那几条读账本（成本口径：越界页 0 读，本页只读本页的）', async () => {
  const ids = childIds(5);
  const h = await makeHarness({
    roster: ids.map((id, i) => [
      id, rosterRecord({ childRunId: id, state: 'running', createdAt: 1_700_000_000_000 + i }),
    ]),
    transcripts: Object.fromEntries(ids.map((id) => [id, engineLedgerLines(id)])),
  });
  try {
    const page2 = await callList(h, { activity: true, page: 2, pageSize: 2 });
    assert.deepEqual(page2.pagination, { page: 2, page_size: 2, total: 5, total_pages: 3 });
    assert.equal(page2.items.length, 2);
    for (const item of page2.items) assert.ok(item.activity, '本页每条都带 activity');
    const reads = ledgerReads(h.fsSpy.calls);
    assert.ok(reads.length > 0, '本页确实读了账本');
    const readIds = new Set(reads.map(([, p]) => String(p).split('/').pop()));
    assert.deepEqual([...readIds].sort(), [`${ids[2]}.jsonl`, `${ids[3]}.jsonl`].sort(),
      '只读本页那两条的账本，第 1 页与第 3 页的一条都不碰');
  } finally { h.cleanup(); }
});

test('N5 HTTP：保留 runId / activity 既有参数，再叠 page / page_size', async () => {
  const h = await startHttp();
  try {
    const roster = {
      [CHILD_1]: rosterRecord({ childRunId: CHILD_1, createdAt: 1_700_000_000_000 }),
      [CHILD_2]: rosterRecord({ childRunId: CHILD_2, state: 'running', createdAt: 1_700_000_001_000 }),
      [CHILD_NOT_ROSTERED]: rosterRecord({ childRunId: CHILD_NOT_ROSTERED, createdAt: 1_700_000_002_000 }),
    };
    await seedFiles(h.userSpaceRoot, 'alice', {
      roster,
      transcripts: { [CHILD_1]: engineLedgerLines(CHILD_1) },
    });
    const res = await h.get(
      `/api/sessions/${SESSION_A}/delegates?runId=${PARENT_RUN}&activity=1&page=2&page_size=2`, h.cookie,
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.pagination, { page: 2, page_size: 2, total: 3, total_pages: 2 });
    assert.deepEqual(body.items.map((i) => i.childRunId), [CHILD_NOT_ROSTERED],
      '第 2 页只剩 createdAt 最大的那一条');
    assert.ok(body.items[0].activity, 'activity=1 仍然生效（既有参数没被分页吃掉）');
    assert.equal(Object.keys(body).sort().join(','), 'items,live_count,pagination,skipped,stale_count');
  } finally { await h.close(); }
});

test('N6 live_count 是全名册聚合：第 1 页全终态、活态子在第 2 页 ⇒ 仍报 > 0（含越界页）', async () => {
  const ids = childIds(5);
  const h = await makeHarness({
    roster: ids.map((id, i) => [
      id, rosterRecord({
        childRunId: id,
        state: i === 4 ? 'running' : 'completed',
        createdAt: 1_700_000_000_000 + i,
      }),
    ]),
  });
  try {
    const p1 = await callList(h, { page: 1, pageSize: 2 });
    assert.equal(p1.items.length, 2);
    assert.ok(p1.items.every((item) => item.state === 'completed'), '第 1 页全是终态（本用例的正身）');
    assert.equal(p1.live_count, 1,
      '活态子在第 2 页，聚合照样数得到（只数当前页 ⇒ 0 ⇒ 前端徒标不出现、面板自动收起，入口不可达）');

    const p2 = await callList(h, { page: 2, pageSize: 2 });
    assert.equal(p2.live_count, 1, '翻到有活态的那一页：同一个数');

    const last = await callList(h, { page: 3, pageSize: 2 });
    assert.equal(last.live_count, 1, '末页（无活态）也不变：它不是本页的聚合');

    // 越界页短路路径也要回这个字段（它不是本页聚合，短路不该把它一并吃掉）
    const out = await callList(h, { page: 99, pageSize: 2 });
    assert.deepEqual(out.items, []);
    assert.equal(out.live_count, 1, '越界页短路也必须回 live_count');

    // activity=1 与不带：同一个数（聚合不依赖账本读）
    const withAct = await callList(h, { page: 1, pageSize: 2, activity: true });
    assert.equal(withAct.live_count, 1);
  } finally { h.cleanup(); }
});

test('N7 live_count 排除 stale：父 run 终态 + 名册仍写 running ⇒ 0（与前端 liveCount 同尺）', async () => {
  const ids = childIds(3);
  const h = await makeHarness({
    roster: ids.map((id, i) => [
      id, rosterRecord({ childRunId: id, state: 'running', createdAt: 1_700_000_000_000 + i }),
    ]),
  });
  try {
    const live = await callList(h, { pageSize: 1 });
    assert.equal(live.live_count, 3, '父 run 还在跑 ⇒ 三条都算活（分母是全名册，不是本页）');

    h.pool.runs.find((r) => r.id === PARENT_RUN).status = 'finished';
    const finished = await callList(h, { pageSize: 1 });
    assert.equal(finished.live_count, 0,
      '父 run 终态 ⇒ 名册里那些 running 全是 stale（状态未知）⇒ 不算在跑');

    h.pool.runs.find((r) => r.id === PARENT_RUN).status = 'failed';
    const failed = await callList(h, { pageSize: 1 });
    assert.equal(failed.live_count, 0, 'failed 也是终态');

    // 与逐条 activity.stale 对齐（同一个尺规的两面）
    const withAct = await callList(h, { pageSize: 3, activity: true });
    assert.ok(withAct.items.every((item) => item.activity.stale === true));
    assert.equal(withAct.live_count, 0);
  } finally { h.cleanup(); }
});

test('#1302 F1 stale_count：父终态时名册里仍写着活态的条数（additive，不动 live_count）', async () => {
  const ids = childIds(3);
  const h = await makeHarness({
    roster: ids.map((id, i) => [
      id, rosterRecord({ childRunId: id, state: 'running', createdAt: 1_700_000_000_000 + i }),
    ]),
  });
  try {
    // ① 父还在跑 ⇒ 「状态未知」这件事还没发生，一律 0（不是「活态的补集」）
    const live = await callList(h, { pageSize: 1 });
    assert.equal(live.live_count, 3, '既有语义：父非终态 ⇒ 三条都算活');
    assert.equal(live.stale_count, 0, 'F1：父非终态 ⇒ stale_count 恒 0');

    // ② 父终态 ⇒ `live_count` 照旧 0（既有契约，被很多测试在读），新键把那三条数出来
    h.pool.runs.find((r) => r.id === PARENT_RUN).status = 'finished';
    const terminal = await callList(h, { pageSize: 1 });
    assert.equal(terminal.live_count, 0, 'live_count 的既有语义不许被这次改动带跑');
    assert.equal(terminal.stale_count, 3,
      'F1 判据：三条仍写着 running 的行都要数得到（前端徽标/面板只认这个数才不会被 live_count=0 收掉）');

    // ③ 只数活态：同一父终态下，已终态的行不算孤儿
    const mixed = await makeHarness({
      roster: [
        [ids[0], rosterRecord({ childRunId: ids[0], state: 'completed', createdAt: 1_700_000_000_000 })],
        [ids[1], rosterRecord({ childRunId: ids[1], state: 'failed', createdAt: 1_700_000_000_001 })],
        [ids[2], rosterRecord({ childRunId: ids[2], state: 'running', createdAt: 1_700_000_000_002 })],
      ],
    });
    try {
      mixed.pool.runs.find((r) => r.id === PARENT_RUN).status = 'finished';
      const one = await callList(mixed, { pageSize: 3 });
      assert.equal(one.live_count, 0);
      assert.equal(one.stale_count, 1, 'completed/failed 不是「停在跑」，一条都不能多数');
    } finally { mixed.cleanup(); }

    // ④ 越界页短路也要回这个键（它不是本页聚合，短路不许吃掉入口判据）
    const out = await callList(h, { page: 99, pageSize: 1 });
    assert.deepEqual(out.items, []);
    assert.equal(out.stale_count, 3, '越界页照回全名册口径');

    // ⑤ 与逐条 `activity.stale` 同源：同一个尺规的两面，数字必须等于打了 stale 标记的条数
    clearActivityCache();
    const withAct = await callList(h, { pageSize: 3, activity: true });
    assert.equal(withAct.stale_count, withAct.items.filter((i) => i.activity.stale === true).length,
      '聚合与逐条 stale 必须同尺，否则徽标说 3 而行说 1');
  } finally { h.cleanup(); }
});

test('N8 稳定全序：相同 / 缺失 createdAt 时跨页并集仍 = 全量，不重不漏（§1.3）', async () => {
  const ids = childIds(7);
  // 前 4 条 createdAt 完全相同（同一毫秒派出去），后 3 条**没有** createdAt（旧/脏记录）
  const h = await makeHarness({
    // ⚠ readdir 顺序**故意倒序**：夹具若按 childRunId 升序摆，去掉 tiebreak 的变异也会假绿
    //（退回 readdir 顺序恰好与期望相同）——倒序后只有显式按 childRunId 兜底才能得到稳定全序。
    roster: [...ids].reverse().map((id) => [
      id,
      rosterRecord({
        childRunId: id,
        createdAt: 1_700_000_000_000,
        extra: Number(id.split('-').pop()) >= 5 ? { createdAt: undefined } : {},
      }),
    ]),
  });
  // ⚠ 本机文件系统 readdir 恰好按名字升序回（实测 tmpfs/ext4 都这样），夹具不造反序的话
  // 「只比时间、平局退回 readdir」的变异也会假绿 ⇒ 这里显式把 readdir 包成**倒序**。
  const rawReaddir = h.fsSpy.readdir;
  h.fsSpy.readdir = async (p) => (await rawReaddir(p)).reverse();
  try {
    const seen = [];
    for (let page = 1; page <= 4; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await callList(h, { page, pageSize: 2 });
      seen.push(...res.items.map((item) => item.childRunId));
    }
    assert.deepEqual([...seen].sort(), [...ids].sort(), '逐页并集 = 全量（漏一条 ⇒ 红）');
    assert.equal(new Set(seen).size, seen.length, '页与页之间不重复（重复 ⇒ 红）');

    // 次序可重现：同值按 childRunId 升序，缺失 createdAt 的排最后
    const head = await callList(h, { page: 1, pageSize: 4 });
    assert.deepEqual(head.items.map((item) => item.childRunId), ids.slice(0, 4),
      'createdAt 相同 ⇒ 按 childRunId 升序（只比时间就退回 readdir 顺序）');
    const tail = await callList(h, { page: 2, pageSize: 4 });
    assert.deepEqual(tail.items.map((item) => item.childRunId), ids.slice(4),
      '缺失 createdAt ⇒ 排在末尾，同值仍按 childRunId 升序');

    // 反复拉同一页，顺序一字不差（全序才可重复分页）
    const again = await callList(h, { page: 2, pageSize: 4 });
    assert.deepEqual(again.items.map((item) => item.childRunId), ids.slice(4));
  } finally { h.cleanup(); }
});

test('N9 活态集合单源：后端与 portal/shared/delegate-states.js 是同一份（前端也是从那里再导出）', async () => {
  const shared = await import('../shared/delegate-states.js');
  assert.strictEqual(LIVE_ROSTER_STATES, shared.DELEGATE_LIVE_STATES,
    '活态集合必须是同一份对象（两边各写一遍字面量 ⇒ 聚合与徒标会漂）');
  assert.strictEqual(ROSTER_STATES, shared.DELEGATE_ROSTER_STATES);
  assert.deepEqual([...shared.DELEGATE_LIVE_STATES], ['queued', 'running']);

  const src = await fsp.readFile(new URL('../frontend/src/lib/delegate.ts', import.meta.url), 'utf8');
  assert.ok(src.includes("from '@shared/delegate-states'"), '前端必须从共享模块导入');
  assert.ok(!src.includes("'queued'"), '前端不许再自己列一份 7 值字面量（枚举里的首项都不许出现）');
});

// ---------------------------------------------------------------------------
// K 组（issue #1288）：名册与账本读出**子会话 id**（数据源 = 迁移 0070 的 `chat_sessions.parent_run_id`）
//   三条判据：① 有会话行给 uuid、legacy 子给 null；② 映射按父 run 收（别的父不算）；
//   ③ 账本端点必须现查 DB 坐实——「剥 `sub-` 前缀就回 uuid」会把别人家的会话报成自己的。
// ---------------------------------------------------------------------------
const CHILD_1_SESSION = CHILD_1.slice('sub-'.length); // 会话主键 = 子 run id 去前缀（设计 §3）

test('K1 名册条目带 sessionId：有会话行的给 uuid，legacy 子给 null（不是缺键、不是编造）', async () => {
  const h = await makeHarness({
    roster: [
      [CHILD_1, rosterRecord({ childRunId: CHILD_1, createdAt: 1_000 })],
      [CHILD_2, rosterRecord({ childRunId: CHILD_2, createdAt: 2_000 })],
    ],
    subagentSessions: [{ id: CHILD_1_SESSION, parent_run_id: PARENT_RUN }],
  });
  try {
    const res = await callList(h);
    assert.equal(res.items[0].sessionId, CHILD_1_SESSION, '有会话行 ⇒ 给会话 uuid');
    assert.equal(res.items[1].sessionId, null, '本单之前出生的子 ⇒ null（账本仍是文件，条目照旧在）');
  } finally { h.cleanup(); }
});

test('K2 子会话映射按父 run 收：挂在另一个父 run 上的同 id 会话不得冒充本父的子', async () => {
  const h = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]],
    subagentSessions: [{ id: CHILD_1_SESSION, parent_run_id: PARENT_RUN_B }],
  });
  try {
    const res = await callList(h);
    assert.equal(res.items[0].sessionId, null, '谓词漏掉 parent_run_id 就假绿成「有会话」');
  } finally { h.cleanup(); }
});

test('K3 账本端点带 sessionId：现查 DB 坐实（有 ⇒ uuid；挂别的父 ⇒ null）', async () => {
  const mine = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]],
    transcripts: { [CHILD_1]: engineLedgerLines(CHILD_1) },
    subagentSessions: [{ id: CHILD_1_SESSION, parent_run_id: PARENT_RUN }],
  });
  try {
    assert.equal((await callTranscript(mine, CHILD_1)).sessionId, CHILD_1_SESSION);
  } finally { mine.cleanup(); }

  const other = await makeHarness({
    roster: [[CHILD_1, rosterRecord({ childRunId: CHILD_1 })]],
    transcripts: { [CHILD_1]: engineLedgerLines(CHILD_1) },
    subagentSessions: [{ id: CHILD_1_SESSION, parent_run_id: PARENT_RUN_B }],
  });
  try {
    const res = await callTranscript(other, CHILD_1);
    assert.equal(res.sessionId, null, '只剥前缀不查归属 ⇒ 会把别人家的会话报成这个父的子');
  } finally { other.cleanup(); }
});
