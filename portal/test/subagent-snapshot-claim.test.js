// T12：认领（tryClaim）时刻写子 run 快照宿主行的判据，用 fake pool 驱动。
// 每条关键断言都对应一处实现；撤掉实现必红（变异验证见文末）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { claimRun } from '../src/internal.js';
import { subagentSnapshotDedupKey } from '../src/subagent-snapshot.js';
import { FakeInternalPool } from './fake-internal-pool.js';
import { hashToken } from '../src/auth.js';

const NOW = Date.parse('2026-01-01T00:05:00.000Z');
const TOKEN = 'tok_t12';

/**
 * 造一套可认领现场 + 可选活跃子 run。
 * @param {{ children?: number, triggerKind?: string, attempts?: number, rounds?: object[],
 *           childStatus?: string }} opts
 */
function seedWithChildren({
  children = 2, triggerKind = 'user_send', attempts = 0, rounds = [],
  childStatus = 'running',
} = {}) {
  const userId = 'u1';
  const containerId = 'c1';
  const runId = 'run1';
  const sessionId = 's1';
  const sessions = [{ id: sessionId, user_id: userId, project_id: 'p1', cwd: '~/projects/proj1', last_seq: 0 }];
  const runs = [{ id: runId, session_id: sessionId, status: 'queued', trigger_kind: triggerKind }];
  const childStarted = [
    new Date(Date.parse('2026-01-01T00:00:00.000Z')),
    new Date(Date.parse('2026-01-01T00:04:20.000Z')),
  ];
  for (let i = 0; i < children; i += 1) {
    const cid = `cs${i + 1}`;
    sessions.push({ id: cid, user_id: userId, parent_session_id: sessionId, kind: 'subagent' });
    runs.push({
      id: `cr${i + 1}`, session_id: cid, status: childStatus,
      started_at: childStarted[i] ?? childStarted[0],
    });
  }
  const pool = new FakeInternalPool({
    users: [{ id: userId, login: 'alice', status: 'active' }],
    containers: [{ id: containerId, user_id: userId, status: 'running', fde_name: 'alice', container_name: 'fde-alice' }],
    // #1345：容器令牌真值 = api_tokens(kind='container')。
    apiTokens: [{ id: 'at-snap', user_id: userId, container_id: containerId, token_hash: hashToken(TOKEN), kind: 'container', revoked_at: null }],
    projects: [{ id: 'p1', name: 'proj1', root_path: '~/projects/proj1' }],
    sessions,
    runs,
    queue: [{ id: 'q1', run_id: runId, container_id: containerId, status: 'pending', attempts, max_attempts: 3, created_at: 1 }],
    messages: [{ id: 'm1', run_id: runId, session_id: sessionId, role: 'user', content: 'hello', seq: 1, attachments: [] }],
    rounds,
  });
  return { pool, userId, containerId, runId, sessionId };
}

const ctx = (env) => ({
  container: { id: env.containerId, user_id: env.userId },
  user: { id: env.userId, login: 'alice' },
});

test('2 个活子 ⇒ claim 后恰多 1 行；dedup_key/round/meta.source/文本都对', async () => {
  // 既有 MAX(round)=5 ⇒ 快照行复用 round=5（不 +1）。
  const { pool, sessionId, runId } = seedWithChildren({
    children: 2,
    rounds: [{ transcript_key: 's1', dedup_key: 's1:engine:round:5', run_id: null, round: 5, record: { round: 5 }, folded: false, messages: [] }],
  });
  const before = pool.rounds.length;
  const ticket = await claimRun(pool, { ...ctx({ containerId: 'c1', userId: 'u1' }), capacity: 1, holdMs: 10, now: NOW });
  assert.ok(ticket, 'claim 返回 ticket');
  const dedupKey = subagentSnapshotDedupKey(sessionId, runId);
  assert.equal(pool.rounds.length, before + 1, '恰多 1 行');
  const row = pool.rounds.find((x) => x.dedup_key === dedupKey);
  assert.ok(row, '快照行落在 :host:subagent-snapshot: 命名空间');
  assert.equal(row.transcript_key, sessionId);
  assert.equal(row.run_id, null, '宿主行 run_id=NULL');
  assert.equal(row.round, 5, '复用既有 MAX(round)，不 +1');
  assert.equal(row.record.messages[0].role, 'user');
  assert.equal(row.record.messages[0].meta.source, 'subagent-snapshot');
  const text = row.record.messages[0].content[0].text;
  assert.match(text, /sub-cs1/, '快照列的是模型面 delegate runId（sub-<childSessionId>），不是 runs.id');
  assert.match(text, /sub-cs2/);
  assert.ok(!/\bcr1\b/.test(text), '不得输出 runs.id（delegate 工具不认它）');
  assert.match(text, /2 个在跑的子 run/);
  assert.match(text, /已运行 5m 0s/);
  assert.match(text, /已运行 40s/);
  assert.match(text, /delegate list/);
});

test('快照查询走 parent_session_id，绝不走 parent_run_id', async () => {
  const { pool } = seedWithChildren({ children: 2 });
  await claimRun(pool, { ...ctx({ containerId: 'c1', userId: 'u1' }), capacity: 1, holdMs: 10, now: NOW });
  const sqlText = pool.sqlLog.map((e) => e.sql).join('\n');
  assert.match(sqlText, /parent_session_id/, '按 parent_session_id 查活跃子');
  assert.ok(!/parent_run_id/.test(sqlText), '绝不按 parent_run_id 查（父子关系在子会话上）');
  // 模型面 runId 必须是 `sub-<childSessionId>`（与 delegate list 同字面值），不是 runs.id
  assert.match(sqlText, /'sub-' \|\| r\.session_id::text AS child_run_id/, 'SQL 必须把 child_run_id 拼成 sub-<session_id>');
});

test('0 个活子 ⇒ 不写行（零噪声）', async () => {
  const { pool } = seedWithChildren({ children: 0 });
  await claimRun(pool, { ...ctx({ containerId: 'c1', userId: 'u1' }), capacity: 1, holdMs: 10, now: NOW });
  assert.equal(pool.rounds.length, 0, '空账本 + 无子 ⇒ 一行都不写');
});

test('attempts:2（重领）⇒ 不写行；既有异 payload 行也不被重写', async () => {
  // 场景 A：空账本重领 ⇒ 一行都不写（直接钉住 attempts===1 门：去掉门就会写 ⇒ 红）。
  const envA = seedWithChildren({ children: 2, attempts: 1 });
  await claimRun(envA.pool, { ...ctx(envA), capacity: 1, holdMs: 10, now: NOW });
  assert.equal(envA.pool.rounds.length, 0, '重领（attempts!==1）不写快照行');

  // 场景 B：已有异 payload 快照行，重领不得覆盖（真库上 `appendHostNoticeTurn` 先 `loadByDedupKey`
  // 命中即 `written:false` 不重写，不会撞 `dedup_payload_conflict`；`attempts===1` 门让重领连这次
  // 前查都省掉，并把「重领不重写」钉在写入口之前）。
  const envB = seedWithChildren({ children: 2, attempts: 1 });
  const dedupKey = subagentSnapshotDedupKey(envB.sessionId, envB.runId);
  envB.pool.rounds.push({
    transcript_key: envB.sessionId, dedup_key: dedupKey, run_id: null, round: 3,
    record: { round: 3, dedupKey, roundKey: dedupKey, ts: '2025-01-01T00:00:00.000Z', messages: [{ role: 'user', meta: { source: 'subagent-snapshot' }, content: [{ type: 'text', text: 'ORIGINAL' }] }] },
    folded: false, messages: [],
  });
  await claimRun(envB.pool, { ...ctx(envB), capacity: 1, holdMs: 10, now: NOW });
  const row = envB.pool.rounds.find((x) => x.dedup_key === dedupKey);
  assert.equal(row.record.messages[0].content[0].text, 'ORIGINAL', '既有快照行原样保留（重领不重写）');
  assert.equal(envB.pool.rounds.filter((x) => x.dedup_key === dedupKey).length, 1, '没有第二笔快照行');
});

test("trigger_kind='synthetic' ⇒ 不写行", async () => {
  const { pool, sessionId, runId } = seedWithChildren({ children: 2, triggerKind: 'synthetic' });
  await claimRun(pool, { ...ctx({ containerId: 'c1', userId: 'u1' }), capacity: 1, holdMs: 10, now: NOW });
  assert.equal(pool.rounds.find((x) => x.dedup_key === subagentSnapshotDedupKey(sessionId, runId)), undefined);
});

test("trigger_kind='subagent' ⇒ 不写行（子自身不叠快照）", async () => {
  const { pool, sessionId, runId } = seedWithChildren({ children: 2, triggerKind: 'subagent' });
  await claimRun(pool, { ...ctx({ containerId: 'c1', userId: 'u1' }), capacity: 1, holdMs: 10, now: NOW });
  assert.equal(pool.rounds.find((x) => x.dedup_key === subagentSnapshotDedupKey(sessionId, runId)), undefined);
});

test('appendRound 抛错 ⇒ claim 仍返回 ticket，且留 warn（绝不阻断认领）', async () => {
  const { pool, sessionId, runId } = seedWithChildren({ children: 2 });
  const origQuery = pool.query.bind(pool);
  pool.query = async (sql, params) => {
    if (typeof sql === 'string' && sql.includes('INSERT INTO transcript_rounds')) {
      throw new Error('boom: simulated appendRound failure');
    }
    return origQuery(sql, params);
  };
  const warns = [];
  const log = { warn: (m) => warns.push(String(m)) };
  const ticket = await claimRun(pool, { ...ctx({ containerId: 'c1', userId: 'u1' }), capacity: 1, holdMs: 10, now: NOW, log });
  assert.ok(ticket, 'appendRound 失败仍返回 ticket');
  assert.equal(pool.rounds.find((x) => x.dedup_key === subagentSnapshotDedupKey(sessionId, runId)), undefined, '没写成功');
  assert.ok(warns.some((w) => /subagent snapshot/i.test(w)), '留 warn 痕迹');
});

test('appendHostNoticeTurn 幂等：同 (key, dedupKey) 第二次 written:false、不增行、不抛冲突', async () => {
  const { appendHostNoticeTurn } = await import('../src/transcript-store.js');
  const env = seedWithChildren({ children: 1, attempts: 1 });
  const key = env.sessionId;
  const dedupKey = subagentSnapshotDedupKey(key, env.runId);
  const first = await appendHostNoticeTurn(env.pool, { key, dedupKey, source: 'subagent-snapshot', text: 'FIRST' });
  assert.equal(first.written, true);
  assert.equal(env.pool.rounds.length, 1);
  // 同键异 payload（模拟重领后重算的文本不同）：loadByDedupKey 先命中 ⇒ 不重写、不抛 dedup_payload_conflict。
  const second = await appendHostNoticeTurn(env.pool, { key, dedupKey, source: 'subagent-snapshot', text: 'SECOND-DIFFERENT' });
  assert.equal(second.written, false, '第二次不写');
  assert.equal(second.round, first.round, '回带既有 round');
  assert.equal(env.pool.rounds.length, 1, '行数不增');
  const text = env.pool.rounds[0].record.messages[0].content[0].text;
  assert.equal(text, 'FIRST', '既有行正文不被覆盖');
});
