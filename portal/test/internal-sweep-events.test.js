// 单测（PR #1381 评审 S3）：心跳上行 `sweep_events` 落 audit_log 的 `details.fde` 取值路径。
//
// 评审发现的形状错：旧实现读 `user?.fde_name`，但心跳的 `user` 对象（authenticateContainer 投影）
// **没有** fde_name——它在 `container` 上（`SELECT c.fde_name ... FROM containers`）。⇒ 审计里
// `fde` 恒 null，读面（管理员按工位筛执法留痕）拿不到任何信息。这里用假 pool 直接钉：
//   ① warn/killed 事件各落一条审计，动作名与 actor=NULL 的形状；
//   ② `details.fde` 取 **container.fde_name**（user 上刻意放一个不同的 fde_name 值来证伪旧读法）；
//   ③ container 无 fde_name ⇒ null；`container.fde_name` 是抛的 getter ⇒ 只警告不 500（留痕层红线）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { heartbeat, claimRun } from '../src/internal.js';
import { seedClaimable } from './fake-internal-pool.js';

const QUIET = { log() {}, warn(m) { warns.push(m); }, error() {} };
let warns = [];

async function seed({ containerFdeName = 'alice' } = {}) {
  const { pool, userId, containerId, runId } = seedClaimable();
  // ⚠ `containerFdeName: undefined` 会踩解构默认值 ⇒ 用显式哨兵表示「不带该字段」。
  const container = containerFdeName === '∅'
    ? { id: containerId, user_id: userId }
    : { id: containerId, user_id: userId, fde_name: containerFdeName };
  // user 投影里放一个**不同**的 fde_name：若实现回退到读 user，断言会指出来源错。
  const user = { id: userId, login: 'alice', fde_name: 'FROM-USER-PROJECTION' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const runs = [{ run_id: runId, status: 'running', worker_pid: 1, claim_token: ticket.claim_token }];
  return { pool, userId, containerId, runId, container, user, runs };
}

function sweepAudit(pool) {
  return pool.auditLog
    .map((p) => ({ actor_id: p[0], action: p[1], target: p[2], details: JSON.parse(p[3]) }))
    .filter((a) => a.action.startsWith('internal.port_sweep_'));
}

test('S3 sweep 事件落审计：warn/killed 分动作，details.fde 取 container.fde_name（不是恒 null 的 user?.fde_name）', async () => {
  warns = [];
  const { pool, userId, container, user, runs } = await seed();
  await heartbeat(pool, {
    container, user, log: QUIET,
    body: {
      agent_version: '0.1', runs,
      sweep_events: [
        { event: 'warn', port: 22005, pid: 4242, listen_addr: '0.0.0.0', cwd: '~/x', cmd: 'node s.js', reason: 'unclaimed_port:warn_only', at: '2026-01-01T00:00:00Z' },
        { event: 'killed', port: 22006, pid: 99, reason: 'unclaimed_port', signals: ['SIGTERM', 'SIGKILL'], at: '2026-01-01T00:01:00Z' },
        { event: 'bogus', port: 22007 },  // 消毒面：非法事件不落账
      ],
    },
  });
  const rows = sweepAudit(pool);
  assert.deepEqual(rows.map((r) => [r.action, r.details.port]), [
    ['internal.port_sweep_warned', 22005],
    ['internal.port_sweep_killed', 22006],
  ]);
  assert.equal(rows[0].actor_id, null, '系统动作（照 container.orphan_removed 同族）');
  assert.equal(rows[0].target, `fde:${userId}:22005`);
  assert.equal(rows[0].details.fde, 'alice', 'fde 取 container.fde_name——旧实现读 user 会写成 FROM-USER-PROJECTION/恒 null');
  assert.equal(rows[1].details.fde, 'alice');
  assert.deepEqual(rows[1].details.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(rows[0].details.reason, 'unclaimed_port:warn_only');
  assert.deepEqual(warns, [], '正常路径零警告');
});

test('S3b container 无 fde_name ⇒ details.fde=null；fde_name 是抛的 getter ⇒ 该条落账失败只警告，心跳不受影响', async () => {
  warns = [];
  const { pool, container, user, runs } = await seed({ containerFdeName: '∅' });
  assert.ok(!('fde_name' in container));
  const ev = { event: 'warn', port: 22005, pid: 1, reason: 'claims_missing' };
  await heartbeat(pool, { container, user, log: QUIET, body: { agent_version: '0.1', runs, sweep_events: [ev] } });
  const rows = sweepAudit(pool);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].details.fde, null, 'container 没带 fde_name ⇒ null（而不是取到 user 上的假值）');

  // 抛的 getter（internal.js 既有注释记载的注入形态）：访问必须留在 try 内 ⇒ 只警告、心跳 200 语义。
  warns = [];
  const s2 = await seed();
  Object.defineProperty(s2.container, 'fde_name', { get() { throw new Error('exploding getter'); }, enumerable: true });
  const hb = await heartbeat(s2.pool, {
    container: s2.container, user: s2.user, log: QUIET,
    body: { agent_version: '0.1', runs: s2.runs, sweep_events: [{ event: 'warn', port: 22009, pid: 2, reason: 'x' }] },
  });
  assert.equal(hb.runs[0].lease, 'renewed', '留痕层失败不得牵连租约');
  assert.ok(warns.some((m) => /sweep/.test(m)), '失败留可见警告');
});

test('S3c sweep_events 缺失/非数组 ⇒ 零审计写入（与「上报了但都非法」同形：best-effort 面不炸心跳）', async () => {
  warns = [];
  const { pool, container, user, runs } = await seed();
  await heartbeat(pool, { container, user, log: QUIET, body: { agent_version: '0.1', runs } });
  await heartbeat(pool, { container, user, log: QUIET, body: { agent_version: '0.1', runs, sweep_events: 'nope' } });
  assert.deepEqual(sweepAudit(pool), []);
});
