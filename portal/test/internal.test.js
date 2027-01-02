// 单测：internal.js 纯逻辑 + token 鉴权 + 状态机（fake pool）+ SSE hub + seq/事件幂等。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  InternalError,
  canonicalJson,
  canonicalHash,
  isValidClientEventId,
  validateTransition,
  assembleTicket,
  validateEventPayload,
  authenticateContainer,
  claimRun,
  releaseUndeliveredClaim,
  setRunState,
  postEvents,
  releaseRun,
  heartbeat,
  reapExpiredRuns,
  settlePrecheckOutcome,
  putRound,
  putSessionRound,
  recallTranscript,
  registerSseClient,
  unregisterSseClient,
  broadcastStopRequest,
  broadcastRevoke,
  notifyRunEnqueued,
  hubStats,
  writeSseEvent,
  registerSessionClient,
  unregisterSessionClient,
  sessionClientGoLive,
  notifySessionEvents,
  SESSION_CLIENT_BUFFER_MAX,
} from '../src/internal.js';
import fs from 'node:fs';
import { FakeInternalPool, seedClaimable } from './fake-internal-pool.js';
import { PROJECTS_RO_DEST } from '../shared/jail-mounts.js';

test('validateTransition：合法/非法转换（portal.md §9.6）', () => {
  assert.equal(validateTransition('queued', 'running'), true);
  assert.equal(validateTransition('running', 'running'), true);
  assert.equal(validateTransition('running', 'finished'), true);
  assert.equal(validateTransition('running', 'failed'), true);
  assert.equal(validateTransition('cancelling', 'finished'), true);
  assert.equal(validateTransition('cancelling', 'failed'), true);
  // 非法：回退 / 停止后回 running / 终态回退
  assert.equal(validateTransition('running', 'queued'), false);
  // #277-A：`queued → finished|failed` 转为**合法**（未开始就被 stopSession 直接终态；worker 侧走 U2 仍受租约门禁）
  assert.equal(validateTransition('queued', 'finished'), true);
  assert.equal(validateTransition('queued', 'failed'), true);
  assert.equal(validateTransition('queued', 'cancelling'), false, 'queued 不得进 cancelling：无 worker 会报它的终态（#277 根因）');
  assert.equal(validateTransition('cancelling', 'running'), false);
  assert.equal(validateTransition('finished', 'running'), false);
  assert.equal(validateTransition('failed', 'running'), false);
});

test('assembleTicket：resume = attempt > 1（方案 B re-claim）', () => {
  const t1 = assembleTicket({
    queueId: 'q1', claimToken: 'ct1', leaseUntil: new Date('2026-09-12T00:01:30Z'),
    run: { id: 'run1', session_id: 's1', model: 'm' }, project: { name: 'p', root_path: '~/p' },
    message: { id: 'm1', content: 'hi', attachments: [] }, attempts: 1,
  });
  assert.equal(t1.run.attempt, 1);
  assert.equal(t1.run.resume, false);
  assert.equal(t1.lease_expires_at, '2026-09-12T00:01:30.000Z');
  assert.equal(t1.run.task, 'hi');

  const t2 = assembleTicket({
    queueId: 'q1', claimToken: 'ct2', leaseUntil: new Date('2026-09-12T00:03:00Z'),
    run: { id: 'run1', session_id: 's1', model: 'm' }, project: { name: 'p', root_path: '~/p' },
    message: null, attempts: 2,
  });
  assert.equal(t2.run.resume, true);
  assert.equal(t2.run.task, '');
});

test('assembleTicket：P5 cwd 权威下行 + project 快照兼容旧 agentd（双列过渡）', () => {
  const t = assembleTicket({
    queueId: 'q1', claimToken: 'ct1', leaseUntil: new Date('2026-09-12T00:01:30Z'),
    run: { id: 'run1', session_id: 's1', model: 'm', cwd: '~/projects/demo_app' },
    project: { name: 'demo_app', root_path: '~/projects/demo_app' },
    message: { id: 'm1', content: 'hi', attachments: [] }, attempts: 1,
  });
  assert.equal(t.run.cwd, '~/projects/demo_app');
  // project 快照保留（部署序 portal 先上、FDE 镜像后上：旧 agentd 只读 run.project）。
  assert.equal(t.run.project.name, 'demo_app');
  assert.equal(t.run.project.root_path, '~/projects/demo_app');

  // cwd 缺失（旧 DB 行未回填的极端态）→ 下行 null，agentd 侧回退 project.name。
  const legacy = assembleTicket({
    queueId: 'q1', claimToken: 'ct1', leaseUntil: new Date(),
    run: { id: 'run1', session_id: 's1', model: 'm' },
    project: { name: 'p', root_path: '~/projects/p' },
    message: null, attempts: 1,
  });
  assert.equal(legacy.run.cwd, null);
});

test('assembleTicket：git identity 优先用户邮箱、缺失时回退，身份不可得时不注入', () => {
  const base = {
    queueId: 'q1', claimToken: 'ct1', leaseUntil: new Date(),
    run: { id: 'run1', session_id: 's1', model: 'm' },
    project: { name: 'p', root_path: '~/p' }, message: null, attempts: 1,
  };
  const storedEmail = assembleTicket({
    ...base,
    gitIdentity: { login: 'alice', display_name: 'Alice Demo', email: 'alice@corp.example' },
    baseDomain: 'station.example',
  });
  assert.deepEqual(storedEmail.run.git_identity, { name: 'Alice Demo', email: 'alice@corp.example' });

  const fallbackEmail = assembleTicket({
    ...base,
    gitIdentity: { login: 'alice', display_name: null, email: null },
    baseDomain: 'station.example',
  });
  assert.deepEqual(fallbackEmail.run.git_identity, { name: 'alice', email: 'alice@station.example' });

  const noIdentity = assembleTicket({
    ...base,
    gitIdentity: { login: null, display_name: null, email: null },
    baseDomain: 'station.example',
  });
  assert.equal(Object.hasOwn(noIdentity.run, 'git_identity'), false);
});

test('assembleTicket：#1031 账号语言设定下行——locale 命在白名单才写进 run，没设过 ⇒ 整个键不出现', () => {
  const base = {
    queueId: 'q1', claimToken: 'ct1', leaseUntil: new Date(),
    run: { id: 'run1', session_id: 's1', model: 'm' },
    project: { name: 'p', root_path: '~/p' }, message: null, attempts: 1,
    baseDomain: 'station.example',
  };
  // 设过且合法 ⇒ run.locale 原样下行（'en' 走严格白名单）。
  const en = assembleTicket({ ...base, gitIdentity: { login: 'bob', display_name: null, email: null, locale: 'en' } });
  assert.equal(en.run.locale, 'en');
  // 'zh-CN' 也认。
  const zh = assembleTicket({ ...base, gitIdentity: { login: 'bob', locale: 'zh-CN' } });
  assert.equal(zh.run.locale, 'zh-CN');
  // 没设过（locale = null，用户从没设过）⇒ **整个键不出现**（既有 ticket 形状逐字节不变）。
  const none = assembleTicket({ ...base, gitIdentity: { login: 'bob', locale: null } });
  assert.equal(Object.hasOwn(none.run, 'locale'), false);
  // 脏值（normalizeLocale 收成 null）⇒ 同样不出现。
  const dirty = assembleTicket({ ...base, gitIdentity: { login: 'bob', locale: 'fr' } });
  assert.equal(Object.hasOwn(dirty.run, 'locale'), false);
  // gitIdentity 整个缺失 ⇒ 不出现，且不抛。
  const noGit = assembleTicket({ ...base, gitIdentity: null });
  assert.equal(Object.hasOwn(noGit.run, 'locale'), false);
});

test('assembleTicket：#1237 角色名/描述进 ticket——有值才写键，空串/缺失 ⇒ 键不出现', () => {
  const base = {
    queueId: 'q1', claimToken: 'ct1', leaseUntil: new Date(),
    run: { id: 'run1', session_id: 's1', model: 'm' },
    project: { name: 'p', root_path: '~/p' }, message: null, attempts: 1,
    baseDomain: 'station.example',
  };
  const both = assembleTicket({
    ...base, gitIdentity: { login: 'bob' }, roleName: 'fde', roleDescription: '全栈交付工程师',
  });
  assert.equal(both.run.role_name, 'fde');
  assert.equal(both.run.role_description, '全栈交付工程师');
  // 只有名字、没有描述（或描述是空串）⇒ role_description 键不出现（旧 ticket 形状兼容）。
  const nameOnly = assembleTicket({ ...base, gitIdentity: { login: 'bob' }, roleName: 'fde' });
  assert.equal(nameOnly.run.role_name, 'fde');
  assert.equal(Object.hasOwn(nameOnly.run, 'role_description'), false);
  const emptyDesc = assembleTicket({
    ...base, gitIdentity: { login: 'bob' }, roleName: 'fde', roleDescription: '   ',
  });
  assert.equal(Object.hasOwn(emptyDesc.run, 'role_description'), false);
  // 两个都没传（无角色 / 旧调用点）⇒ 两个键都不出现。
  const none = assembleTicket({ ...base, gitIdentity: { login: 'bob' } });
  assert.equal(Object.hasOwn(none.run, 'role_name'), false);
  assert.equal(Object.hasOwn(none.run, 'role_description'), false);
});

test('P3 PR③：assembleTicket 不再携带 history（文本注入链路已退役），task/cwd/project 下行不变', () => {
  const t = assembleTicket({
    queueId: 'q1', claimToken: 'ct1', leaseUntil: new Date('2026-09-12T00:01:30Z'),
    run: { id: 'run1', session_id: 's1', model: 'm', cwd: '~/projects/proj1' },
    project: { name: 'proj1', root_path: '~/projects/proj1' },
    message: { id: 'm1', content: 'hi', attachments: [] }, attempts: 1,
  });
  assert.equal(Object.hasOwn(t.run, 'history'), false, 'run.history 字段已删');
  assert.equal(t.run.task, 'hi', 'task 保留：空本子（引擎 round 0 种子）与 notes/标题仍需要它');
  assert.equal(t.run.cwd, '~/projects/proj1', 'P5：ticket 下行会话绑定 cwd（权威）');
  assert.equal(t.run.project.name, 'proj1', 'project 快照兼容旧 agentd');
});

test('P3 PR③：claimRun 不再取历史（ticket 无 history、无历史扫描、也不会因历史取数 warn）', async () => {
  const { pool, userId, containerId, runId, sessionId } = seedClaimable();
  pool.messages.push(
    { id: 'm0', run_id: 'run0', session_id: sessionId, role: 'assistant', content: 'prev answer', seq: 0, attachments: [] },
    { id: 'm2', run_id: runId, session_id: sessionId, role: 'assistant', content: 'last answer', seq: 2, attachments: [] },
  );
  const seen = [];
  const orig = pool.query.bind(pool);
  pool.query = (sql, params) => {
    seen.push(sql);
    return orig(sql, params);
  };
  const warns = [];
  const ticket = await claimRun(pool, {
    container: { id: containerId, user_id: userId }, user: { id: userId, login: 'alice' },
    capacity: 1, holdMs: 10, log: { warn: (m) => warns.push(String(m)) },
  });
  assert.ok(ticket);
  assert.equal(ticket.run.id, 'run1');
  assert.equal(ticket.run.task, 'hello', '本轮 task 不受影响');
  assert.equal(Object.hasOwn(ticket.run, 'history'), false);
  assert.ok(!seen.some((sql) => sql.includes("role IN ('user', 'assistant')")),
    '历史下行的锚点扫描 SQL 不再发出（会话上下文唯一来源 = transcript resume）');
  // #261214-21 后本行不能写成 `warns.length === 0`：claim 链路新增了一段平台提示词渲染，
  // 而本用例的假 container 没有 `fde_name` ⇒ 会多一条「不注入 agents_md」的 warn。
  // 本条锁的是「历史取数不得回来」，按新形状只筛历史相关的 warn（不是放宽：换成「允许任意 warn」才算放宽）。
  const historyWarns = warns.filter((w) => /histor/i.test(w));
  assert.deepEqual(historyWarns, [], '历史取数已从 claim 链路移除，不应再有相关 warn');
});

test('canonicalJson/canonicalHash：键序无关的稳定规范化', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  assert.equal(canonicalHash({ a: 1, b: 2 }), canonicalHash({ b: 2, a: 1 }));
  assert.notEqual(canonicalHash({ a: 1 }), canonicalHash({ a: 2 }));
});

test('isValidClientEventId：run_id:attempt:计数 格式', () => {
  assert.equal(isValidClientEventId('run1', 'run1:1:0'), true);
  assert.equal(isValidClientEventId('run1', 'run1:2:42'), true);
  assert.equal(isValidClientEventId('run1', 'run2:1:0'), false); // 前缀不匹配
  assert.equal(isValidClientEventId('run1', 'run1:1'), false); // 缺计数
  assert.equal(isValidClientEventId('run1', 'run1:x:0'), false); // attempt 非整数
  assert.equal(isValidClientEventId('run1', 'run1:1:abc'), false);
});

test('validateEventPayload：payload 必须为 JSON 对象', () => {
  assert.equal(validateEventPayload({ text: 'x' }), true);
  assert.equal(validateEventPayload(null), false);
  assert.equal(validateEventPayload([]), false);
  assert.equal(validateEventPayload('str'), false);
});

test('authenticateContainer：token 鉴权三路径（valid/invalid/revoked）', async () => {
  const { pool, userId, containerId, token } = seedClaimable();

  const ok = await authenticateContainer(pool, token);
  assert.equal(ok.container.id, containerId);
  assert.equal(ok.user.id, userId);
  assert.equal(ok.user.display_name, 'Alice');
  assert.equal(ok.user.email, 'alice@example.test');

  await assert.rejects(() => authenticateContainer(pool, 'wrong'), (e) => e instanceof InternalError && e.status === 401 && e.code === 'token_invalid');
  await assert.rejects(() => authenticateContainer(pool, ''), (e) => e.code === 'token_invalid');

  // 吊销
  pool.containers[0].revoked_at = new Date();
  await assert.rejects(() => authenticateContainer(pool, token), (e) => e.code === 'token_revoked');
});

test('claimRun：领到任务返回 ticket（attempt=1/resume=false）；无任务返回 null', async () => {
  const { pool, userId, containerId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };

  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  assert.ok(ticket);
  assert.equal(ticket.run.id, 'run1');
  assert.equal(ticket.run.attempt, 1);
  assert.equal(ticket.run.resume, false);
  assert.ok(ticket.claim_token);

  // 第二次 claim（无 pending）→ null（hold 短）
  const none = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  assert.equal(none, null);
});

test('claimRun：下行 git identity 使用用户 email 或 baseDomain 回退', async () => {
  const { pool, userId, containerId } = seedClaimable();
  const ticket = await claimRun(pool, {
    container: { id: containerId, user_id: userId },
    user: { id: userId, login: 'alice', display_name: 'Alice', email: null },
    capacity: 1,
    holdMs: 10,
    baseDomain: 'station.example',
  });
  assert.deepEqual(ticket.run.git_identity, { name: 'Alice', email: 'alice@station.example' });
});

test('claimRun：capacity/hold_ms 越界 → 400 validation_failed', async () => {
  const { pool, userId, containerId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  await assert.rejects(() => claimRun(pool, { container, user, capacity: 0, holdMs: 10 }), (e) => e.code === 'validation_failed');
  await assert.rejects(() => claimRun(pool, { container, user, capacity: 1, holdMs: 0 }), (e) => e.code === 'validation_failed');
  await assert.rejects(() => claimRun(pool, { container, user, capacity: 1, holdMs: 30001 }), (e) => e.code === 'validation_failed');
});

// ---------------------------------------------------------------------------
// issue #180：孤儿化 claim（客户端断开 → 中断等待 + 释放未送达 claim、还回 attempt）
// ---------------------------------------------------------------------------

async function until(fn, { timeoutMs = 1000, intervalMs = 5 } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('until: condition not met within timeout');
}

test('#180 claimRun：等待期间客户端断开（abort）→ 返回 null，不为死连接领 ticket（attempts 不变/无 claim 占用）', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };

  // 先把行置为「已被别人持有且租约未过期」→ 首次 tryClaim 失败，进入长轮询等待。
  const q = pool.queue[0];
  q.status = 'claimed';
  q.claim_token = 'other-dead-agent';
  q.owner_container_id = 'dead-container';
  q.claimed_at = Date.now();
  q.lease_until = Date.now() + 90000;
  q.attempts = 1;
  pool.runs[0].status = 'running';

  const ac = new AbortController();
  const pending = claimRun(pool, { container, user, capacity: 1, holdMs: 5000, signal: ac.signal });
  await until(() => hubStats().claimWaiters === 1); // 确认已挂起等待

  // 模拟 reaper 把 run 重排队（claim 被回收）→ 本应可领；同时客户端已死 → abort。
  q.status = 'pending';
  q.claim_token = null;
  q.lease_until = null;
  q.claimed_at = null;
  ac.abort();
  notifyRunEnqueued(userId, { run_id: runId, queue_id: q.id }); // 唤醒（此时 waiter 已因 abort 摘除）

  const result = await pending;
  assert.equal(result, null, 'abort 后不得返回 ticket');
  assert.equal(q.attempts, 1, 'attempts 未增加（未为死连接消耗重试预算）');
  assert.equal(q.status, 'pending', '未提交 claim（仍为 pending）');
  assert.equal(q.claim_token, null, '无 claim_token 占用');
  assert.equal(hubStats().claimWaiters, 0, 'claimWaiters 无泄漏');
});

test('#180 claimRun：signal 已 abort 时不再进入等待（不领 ticket）', async () => {
  const { pool, userId, containerId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const q = pool.queue[0];
  q.status = 'claimed';
  q.claim_token = 'other';
  q.lease_until = Date.now() + 90000;
  q.attempts = 1;
  pool.runs[0].status = 'running';

  const ac = new AbortController();
  ac.abort();
  const result = await claimRun(pool, { container, user, capacity: 1, holdMs: 5000, signal: ac.signal });
  assert.equal(result, null);
  assert.equal(q.attempts, 1);
  assert.equal(hubStats().claimWaiters, 0);
});

test('#180 releaseUndeliveredClaim：claimed 行释放 → pending、attempts-1、清 claim_token/lease', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  pool.queue[0].attempts = 1; // claim 后 attempts=2，便于断言 N-1
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  assert.equal(pool.queue[0].attempts, 2);
  assert.equal(pool.queue[0].status, 'claimed');

  const warns = [];
  const res = await releaseUndeliveredClaim(pool, { runId, claimToken: ticket.claim_token, log: { warn: (m) => warns.push(String(m)) } });
  assert.equal(res.released, true);
  assert.equal(res.attempts, 1);
  assert.equal(pool.queue[0].status, 'pending');
  assert.equal(pool.queue[0].attempts, 1, 'attempts = N-1（还回未送达的 attempt）');
  assert.equal(pool.queue[0].claim_token, null);
  assert.equal(pool.queue[0].lease_until, null);
  assert.equal(pool.queue[0].claimed_at, null);
  assert.equal(pool.queue[0].owner_container_id, null);
  assert.equal(warns.length, 1, '记 warn 日志');
  assert.ok(warns[0].includes(runId));

  // 还回后该行仍可被重新认领（attempts=1 < max_attempts=3）。
  const reclaim = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  assert.ok(reclaim, '释放后可被重新认领');
  assert.equal(reclaim.run.attempt, 2);
});

test('#180 releaseUndeliveredClaim：claim_token 不匹配 / 非 claimed → no-op（不改 attempts）', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const before = pool.queue[0].attempts;

  // token 不匹配 → no-op
  const wrong = await releaseUndeliveredClaim(pool, { runId, claimToken: 'wrong-token', log: { warn: () => {} } });
  assert.equal(wrong.released, false);
  assert.equal(pool.queue[0].attempts, before, 'token 不匹配不改 attempts');
  assert.equal(pool.queue[0].status, 'claimed', 'token 不匹配不改状态');

  // 行已非 claimed（如已被收敛为 done）→ 即便 token 匹配也 no-op
  pool.queue[0].status = 'done';
  const notClaimed = await releaseUndeliveredClaim(pool, { runId, claimToken: ticket.claim_token, log: { warn: () => {} } });
  assert.equal(notClaimed.released, false);
  assert.equal(pool.queue[0].attempts, before, '非 claimed 不改 attempts');
  assert.equal(pool.queue[0].status, 'done');
});

test('setRunState：queued→running 写 started_at；非法转换 409 invalid_transition', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;

  const r1 = await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });
  assert.equal(r1.state, 'running');
  assert.equal(pool.runs[0].status, 'running');

  // 非法：running → queued
  await assert.rejects(
    () => setRunState(pool, { container, user, runId, claimToken, body: { state: 'queued' } }),
    (e) => e.code === 'validation_failed' || e.code === 'invalid_transition',
  );
});

test('#220 setRunState：cancelling + state=running → 幂等 ack（不回 running、不碰队列行、不前移 started_at）', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;

  // 正常跑起来：queued → running（写 started_at）。
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });
  const startedAt = pool.runs[0].started_at;
  assert.ok(startedAt, '前置：queued→running 已写 started_at');

  // 用户 stop：runs.status → cancelling；本用例故意连带清空队列行租约，覆盖「写入晚于租约清理」分支（#220）。
  pool.runs[0].status = 'cancelling';
  pool.runs[0].cancel_requested_at = Date.now();
  Object.assign(pool.queue[0], { status: 'cancelled', claim_token: null, owner_container_id: null, lease_until: null, claimed_at: null });
  const queueBefore = structuredClone(pool.queue[0]);
  const eventsBefore = pool.events.length;

  // 停止信号尚未抵达 worker：引擎这次正常的 markRunState('running') 不得 409。
  const ack = await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });
  assert.equal(ack.state, 'cancelling', 'ack 不得伪造成 running');
  assert.equal(ack.idempotent, true);
  assert.equal(pool.runs[0].status, 'cancelling', '§9.6/A2：cancelling 不得被改回 running');
  assert.equal(pool.runs[0].started_at, startedAt, 'started_at 不得再次前移');
  assert.deepEqual(pool.queue[0], queueBefore, 'ack 零写入：run_queue 行未被改动');

  // 重放（响应丢失后引擎重试）同样 2xx、同样零副作用。
  const replay = await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });
  assert.deepEqual(replay, { state: 'cancelling', idempotent: true });
  assert.equal(pool.runs[0].status, 'cancelling');
  assert.deepEqual(pool.queue[0], queueBefore);
  assert.equal(pool.events.length, eventsBefore, 'ack 不得合成任何 run_events');
});

test('#220 cancelling + running 的 ack 不因租约已清空而失败（直接构造 claim_token=NULL）', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });

  // 不经过 finishRun，直接摆出「runs 已 cancelling + 队列行租约已清（token NULL、lease 仍在）」：
  // assertClaimToken 会因 claim_token !== 传入 token 报 409 lease_lost，所以旧代码下这里必红。
  pool.runs[0].status = 'cancelling';
  pool.runs[0].cancel_requested_at = Date.now();
  pool.queue[0].claim_token = null;
  pool.queue[0].lease_until = Date.now() + 90000;

  for (const token of [ticket.claim_token, null, 'forged-token']) {
    const ack = await setRunState(pool, { container, user, runId, claimToken: token, body: { state: 'running' } });
    assert.equal(ack.state, 'cancelling', `claimToken=${String(token)}：不得拿 lease_lost/invalid_transition 顶掉 ack`);
  }
  assert.equal(pool.runs[0].status, 'cancelling');
  assert.equal(pool.queue[0].claim_token, null, 'ack 不得回填 claim_token');
});

test('#220 回归护栏：queued 仍按原语义（租约失效 → 409 lease_lost）、终态后不同载荷仍 409 run_terminal', async () => {
  const containerOf = (s) => ({ id: s.containerId, user_id: s.userId });
  const user = { id: 'u1', login: 'alice' };

  // ① queued + 有效租约 → 仍真实转 running（新分支不得漏到 queued）。
  const a = seedClaimable({ runId: 'run-q1' });
  const ta = await claimRun(a.pool, { container: containerOf(a), user, capacity: 1, holdMs: 10 });
  const ok = await setRunState(a.pool, { container: containerOf(a), user, runId: a.runId, claimToken: ta.claim_token, body: { state: 'running' } });
  assert.deepEqual(ok, { state: 'running' });
  assert.equal(a.pool.runs[0].status, 'running');

  // ② queued + 租约已清（claim_token NULL）→ 仍 409 lease_lost（不得被新分支兼平）。
  const b = seedClaimable({ runId: 'run-q2' });
  const tb = await claimRun(b.pool, { container: containerOf(b), user, capacity: 1, holdMs: 10 });
  b.pool.queue[0].claim_token = null;
  await assert.rejects(
    () => setRunState(b.pool, { container: containerOf(b), user, runId: b.runId, claimToken: tb.claim_token, body: { state: 'running' } }),
    (e) => e instanceof InternalError && e.status === 409 && e.code === 'lease_lost',
  );
  assert.equal(b.pool.runs[0].status, 'queued', 'queued 语义不变：未授权写入不得改状态');

  // ③ 终态之后的 running 写入：仍 409 run_terminal（新分支在终态判定之后，不得抢跑）。
  const c = seedClaimable({ runId: 'run-t1' });
  const tc = await claimRun(c.pool, { container: containerOf(c), user, capacity: 1, holdMs: 10 });
  await setRunState(c.pool, { container: containerOf(c), user, runId: c.runId, claimToken: tc.claim_token, body: { state: 'running' } });
  await setRunState(c.pool, {
    container: containerOf(c), user, runId: c.runId, claimToken: tc.claim_token,
    body: { state: 'finished', termination: { reason: 'end_turn' }, usage: { input_tokens: 2, output_tokens: 1 }, rounds: 1, final_text: 'ok' },
  });
  await assert.rejects(
    () => setRunState(c.pool, { container: containerOf(c), user, runId: c.runId, claimToken: tc.claim_token, body: { state: 'running' } }),
    (e) => e instanceof InternalError && e.status === 409 && e.code === 'run_terminal',
  );
  // 终态后不同载荷重放仍 409 run_terminal（幂等重放护栏不动）。
  await assert.rejects(
    () => setRunState(c.pool, {
      container: containerOf(c), user, runId: c.runId, claimToken: tc.claim_token,
      body: { state: 'finished', termination: { reason: 'aborted' }, usage: { input_tokens: 9, output_tokens: 9 }, rounds: 7, final_text: 'other' },
    }),
    (e) => e instanceof InternalError && e.status === 409 && e.code === 'run_terminal',
  );
  assert.equal(c.pool.runs[0].status, 'finished');
});

test('setRunState：终态收敛（finished）合成 run_end + usage_ledger + assistant 回写', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });

  const res = await setRunState(pool, {
    container, user, runId, claimToken,
    body: { state: 'finished', termination: { reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 3 }, rounds: 1, final_text: 'done' },
  });
  assert.equal(res.state, 'finished');
  assert.equal(pool.runs[0].status, 'finished');
  assert.ok(pool.events.some((e) => e.type === 'run_end' && e.client_event_id === 'run1:final:run_end'));
  assert.equal(pool.usage.length, 1);
  // P3 PR②b B2（写入点②）：assistant 锚点仍按「有终态文本才建行」产生，但 **不再写正文**。
  const assistant = pool.messages.find((m) => m.role === 'assistant');
  assert.ok(assistant, 'final_text 非空→仍必须产生 assistant 锚点行');
  assert.equal(assistant.content, '', 'P3 PR②b B2：assistant 锚点 content 恒为空串（正文已迁 transcript）');
  assert.equal(assistant.run_id, runId);
});

test('postEvents：seq 单调；重复 client_event_id 幂等不第二行（issue #502 D-8 后：**允许跳号**）', async () => {
  // 本用例在 #502 前叫「seq 单调、无空洞；重复 client_event_id 幂等命中不耗 seq」，改了两处，各自理由：
  //   ① 事件类型从 `assistant_delta` 换成 `round_start`：D-1 之后碎片**不落库**，本用例要测的
  //      「seq 分配与幂等」只在 durable 档发生 ⇒ 拿碎片测它已经测不到东西（不是删断言）。
  //   ② 断言从「无空洞」改成「跳号合法」：D-8 删掉了逐事件 `SELECT 1` 预查，重投因此白耗一个 seq。
  //      这是**有意的语义变更**（docs/api/portal.md §7.3 同步改写），不是回归。
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });

  const ev = (n) => ({ client_event_id: `run1:1:${n}`, type: 'round_start', ts: null, payload: { round: n + 1 } });
  const r1 = await postEvents(pool, { container, user, runId, claimToken, body: { batch_id: 'b1', events: [ev(0), ev(1), ev(2)] } });
  assert.deepEqual([r1.stored, r1.seq_first, r1.seq_last], [3, 1, 3]);

  // 重复批次：全幂等命中，不产生第二行（但**会**白耗 seq ⇒ 下面的跳号断言）
  const r2 = await postEvents(pool, { container, user, runId, claimToken, body: { batch_id: 'b1', events: [ev(0), ev(1), ev(2)] } });
  assert.deepEqual([r2.stored, r2.seq_first, r2.seq_last], [0, null, null]);

  // 新批次：seq 从 7 继续（3 个号被重投白耗）
  const r3 = await postEvents(pool, { container, user, runId, claimToken, body: { batch_id: 'b2', events: [ev(3)] } });
  assert.equal(r3.stored, 1);
  assert.equal(r3.seq_first, 7, '重投白耗三个 seq ⇒ 第四条落库事件从 7 起（§7.3：跳号合法）');

  const seqs = pool.events.map((e) => e.seq).sort((a, b) => a - b);
  assert.deepEqual(seqs, [1, 2, 3, 7], '库里只有四行，seq 之间允许有空洞');
  assert.equal(pool.sessions[0].last_seq, 7, 'last_seq 仍单调递增 = 已分配的最大号');
});

test('releaseRun：attempts < max → requeue（runs.status 不回跳 A5/B、attempts 不变）；re-claim 后 attempt 递增', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  assert.equal(ticket.run.attempt, 1);
  // 真实崩溃现场：worker 先置 running（agentd 领到后 markRunning），再崩 → release。
  const claimToken = ticket.claim_token;
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });
  assert.equal(pool.runs[0].status, 'running');

  const rel = await releaseRun(pool, { container, user, runId, claimToken, body: { reason: 'worker_crashed' } });
  assert.equal(rel.outcome, 'requeued');
  assert.equal(rel.attempts, 1);
  assert.equal(rel.queue_status, 'pending');
  // A5/B：attempt 级失败不回写 runs.status、不回跳 → 仍为 running（响应反映真实状态）。
  assert.equal(rel.run_status, 'running', 'requeue 不回跳：响应 run_status = 实际 runs.status（running）');
  assert.equal(pool.runs[0].status, 'running', 'A5/B：requeue 后 runs.status 不回跳（保持 running）');
  assert.equal(pool.queue[0].status, 'pending', 'run_queue → pending（可被重领）');
  assert.equal(pool.queue[0].claim_token, claimToken, 'release 保留 claim_token（供幂等重放）');

  // re-claim 同一 run：attempts 递增到 2，resume=true
  const t2 = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  assert.equal(t2.run.id, runId);
  assert.equal(t2.run.attempt, 2);
  assert.equal(t2.run.resume, true);
});

test('#204 B 安全性证据：崩溃后 runs.status=running + run_queue=pending 仍可被 tryClaim 重领（不漏消息）', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });

  // 模拟 worker 崩溃后 agentd 主动 release（requeue）：runs.status 保持 running（不回写），queue 回 pending。
  await releaseRun(pool, { container, user, runId, claimToken, body: { reason: 'worker_crashed' } });
  assert.equal(pool.runs[0].status, 'running');
  assert.equal(pool.queue[0].status, 'pending');

  // 关键：tryClaim 认领过滤为 `r.status IN ('queued','running')` → 停在 running 仍能领到（attempts < max）。
  const ticket2 = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  assert.ok(ticket2, 'B 承重：runs.status=running + run_queue=pending 下 tryClaim 必须能重领，不漏消息');
  assert.equal(ticket2.run.id, runId);
  assert.equal(ticket2.run.attempt, 2);
});

// ---------------------------------------------------------------------------
// issue #1088：claim 时刻把绑定主模型名快照进 runs.model（非 runner 回报真值）。
// ---------------------------------------------------------------------------
test('#1088 claim 写入 runs.model：有 active 绑定 ⇒ == main_model_name（且写进 runs 行）', async () => {
  const bindings = [{ fde_id: 'u1', state: 'active', gateway: 'litellm', api_key: 'sk-bound', main_model_id: 'info-1', main_model_name: 'deepseek-flash', embedding_model_id: null, vision_model_id: null }];
  const { pool, userId, containerId } = seedClaimable({ bindings });
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  assert.equal(ticket.run.model, 'deepseek-flash', 'ticket 回报绑定名');
  assert.equal(pool.runs[0].model, 'deepseek-flash', '#1088：claim 必须把绑定名写进 runs.model');
});

test('#1088 claim 写入 runs.model：无绑定 / 脏绑定（副槽不成对）⇒ NULL（不是空串/undefined）', async () => {
  const a = seedClaimable();
  const c = { id: a.containerId, user_id: a.userId };
  const u = { id: a.userId, login: 'alice' };
  const ta = await claimRun(a.pool, { container: c, user: u, capacity: 1, holdMs: 10 });
  assert.equal(ta.run.model, null, '无绑定 ⇒ ticket model null');
  assert.equal(a.pool.runs[0].model, null, '无绑定 ⇒ runs.model NULL');
  const dirty = [{ fde_id: 'u1', state: 'active', gateway: 'litellm', api_key: 'sk', main_model_id: 'info-2', main_model_name: 'should-not-show', embedding_model_id: 'e1', vision_model_id: null }];
  const b = seedClaimable({ bindings: dirty });
  const tb = await claimRun(b.pool, { container: { id: b.containerId, user_id: b.userId }, user: { id: b.userId, login: 'alice' }, capacity: 1, holdMs: 10 });
  assert.equal(tb.run.model, null, '脏绑定 ⇒ ticket model null');
  assert.equal(b.pool.runs[0].model, null, '脏绑定 ⇒ runs.model NULL（不是空串）');
});

test('#1088 attempt>1 重新 claim ⇒ runs.model 覆盖为最近一次的绑定名', async () => {
  const { pool, userId, containerId } = seedClaimable({
    bindings: [{ fde_id: 'u1', state: 'active', gateway: 'litellm', api_key: 'sk', main_model_id: 'info-a', main_model_name: 'model-A', embedding_model_id: null, vision_model_id: null }],
  });
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  assert.equal(pool.runs[0].model, 'model-A');
  pool.llm.bindings = [{ fde_id: 'u1', state: 'active', gateway: 'litellm', api_key: 'sk', main_model_id: 'info-b', main_model_name: 'model-B', embedding_model_id: null, vision_model_id: null }];
  pool.queue[0].lease_until = Date.now() - 1; // 租约过期 ⇒ 可重领（attempt>1）
  const t2 = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  assert.ok(t2, '租约过期后必须能重领');
  assert.equal(t2.run.attempt, 2);
  assert.equal(pool.runs[0].model, 'model-B', 'attempt>1 重新 claim ⇒ runs.model 覆盖为最新绑定名');
});

// ⚠ 旧用例「putCheckpoint：revision CAS（前进 200 / 旧 revision 409 checkpoint_stale）」已随
//   issue #640 删除：`putCheckpoint` / `getLatestCheckpoint` 两个函数、四个 `/checkpoint*` 端点与
//   快照表（迁移 `0041`）同批退役 ⇒ 没有 CAS 可测了。
//   `checkpoint_stale` 这个 code 也不再由本站任何路径产出（旧档案里的 `checkpoint_failed` 是**另一件事**，
//   它的值域与可重试分类保留，见 runner/lib/termination.js）。
//   端点层面的退役判据在 `portal/test/http-runstate.test.js`（有效认证打过去 ⇒ 404 not_found）。

// ⚠ run-state 快照通道（`saveRunState` / `loadRunState` / `loadRunStateStatus`）与它上面的三个用例（快照与
//   status 分离、legacy `run_state.state` 回退、损坏 status 不回退、F2 单条条件 UPDATE 的租约 fencing）
//   已随 **issue #1347 切片 B** 删除：erix-agent 0.42（上游 #1261 阶段 2-d）把 run-state 四方法移出
//   TranscriptStore 契约面 ⇒ portal 侧七个函数、`/runs/:runId/runstate*` 与 `/transcript/:key/runstate*`
//   六条端点、`chat_sessions.engine_run_state` / `engine_run_state_status` 两列（迁移 `0077` DROP）同批消失。
//   **退役形状**（有效认证 ⇒ 404 not_found，不是 500/405）连同「U2 `PUT /runs/:id/state` 仍活着」的反向
//   自证，一起由 `portal/test/http-runstate.test.js` 钉。U2 `setRunState` 的 markRunning / 终态与 #220
//   cancelling ack **不随本单退役**（那是 runs.status 的唯一权威写入口，agentd 自己发，不经 store 方法）。

test('SSE hub：register/broadcast/run_assigned/stop_request/unregister', async () => {
  const res = { written: [], destroyed: false, writableEnded: false, write(s) { this.written.push(s); } };
  registerSseClient('c1', 'u1', res);
  assert.equal(hubStats().sseClients, 1);

  broadcastStopRequest('u1', { run_id: 'run1', reason: 'stop' });
  assert.ok(res.written.some((s) => s.includes('event: stop_request')));
  assert.ok(res.written.some((s) => s.includes('"run_id":"run1"')));

  // 其它用户不收到
  const res2 = { written: [], write(s) { this.written.push(s); } };
  registerSseClient('c2', 'u2', res2);
  broadcastStopRequest('u1', { run_id: 'run1' });
  assert.equal(res2.written.length, 0);

  notifyRunEnqueued('u2', { run_id: 'runX', queue_id: 'qx' });
  assert.ok(res2.written.some((s) => s.includes('event: run_assigned')));

  unregisterSseClient('c1', res);
  unregisterSseClient('c2', res2);
  assert.equal(hubStats().sseClients, 0);

  // writeSseEvent 对已结束响应静默跳过
  const done = { writableEnded: true, write() { throw new Error('should not write'); } };
  writeSseEvent(done, 'ping', {});
  assert.ok(true);
});

test('F1：租约过期 fencing——heartbeat/state/events 全 lease_lost（不续租不写）', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;

  // 把 lease_until 改到过去（评审实测：过期 lease 仍被续/写）。
  pool.queue[0].lease_until = Date.now() - 1000;

  // heartbeat：过期租约不得续期，返回 run 级 lease_lost。
  const hb = await heartbeat(pool, { container, user, body: { agent_version: '0.1', runs: [{ run_id: runId, status: 'running', worker_pid: 1, claim_token: claimToken }] } });
  assert.equal(hb.runs[0].lease, 'lease_lost');
  assert.equal(hb.runs[0].reason, 'expired');
  assert.ok(pool.queue[0].lease_until < Date.now(), '过期租约未被续期');

  // state running → 409 lease_lost。
  await assert.rejects(
    () => setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } }),
    (e) => e instanceof InternalError && e.status === 409 && e.code === 'lease_lost',
  );

  // events → 409 lease_lost。
  await assert.rejects(
    () => postEvents(pool, { container, user, runId, claimToken, body: { batch_id: 'b', events: [{ client_event_id: 'run1:1:0', type: 'assistant_delta', ts: null, payload: { text: 'x' } }] } }),
    (e) => e instanceof InternalError && e.status === 409 && e.code === 'lease_lost',
  );
});

test('F2：reaper 收敛——过期 claimed 行按矩阵（requeue/耗尽/cancelling）', async () => {
  // ① attempts < max → requeue（attempts 不变）
  const a = seedClaimable({ runId: 'run-a', containerId: 'c1', userId: 'u1' });
  const u = { id: 'u1', login: 'alice' };
  const container = { id: 'c1', user_id: 'u1' };
  const ta = await claimRun(a.pool, { container, user: u, capacity: 1, holdMs: 10 });
  a.pool.runs[0].status = 'running';
  a.pool.queue[0].lease_until = Date.now() - 1000;
  const ra = await reapExpiredRuns(a.pool);
  assert.equal(ra[0].outcome, 'requeued');
  assert.equal(a.pool.queue[0].status, 'pending');
  assert.equal(ra[0].run_status, 'running', '#207/A：响应 run_status = 实际 runs.status（不回写 queued）');
  assert.equal(a.pool.runs[0].status, 'running', '#207/A：reaper requeue 不回跳 runs.status（A5，与 U12 口径一致）');
  assert.equal(a.pool.queue[0].attempts, 1, 'reaper 回 pending 不递增 attempts');

  // ② attempts >= max → done + failed(max_attempts_exceeded) + run_end
  const b = seedClaimable({ runId: 'run-b', containerId: 'c1', userId: 'u1' });
  const tb = await claimRun(b.pool, { container, user: u, capacity: 1, holdMs: 10 });
  b.pool.runs[0].status = 'running';
  b.pool.queue[0].attempts = 3;
  b.pool.queue[0].max_attempts = 3;
  b.pool.queue[0].lease_until = Date.now() - 1000;
  const rb = await reapExpiredRuns(b.pool);
  assert.equal(rb[0].outcome, 'failed_max_attempts');
  assert.equal(b.pool.queue[0].status, 'done');
  assert.equal(b.pool.runs[0].status, 'failed');
  assert.ok(b.pool.events.some((e) => e.type === 'run_end' && e.client_event_id === 'run-b:final:run_end'), '耗尽终态合成 run_end');

  // ③ cancelling → cancelled + finished(aborted) + run_end
  const c = seedClaimable({ runId: 'run-c', containerId: 'c1', userId: 'u1' });
  const tc = await claimRun(c.pool, { container, user: u, capacity: 1, holdMs: 10 });
  c.pool.runs[0].status = 'cancelling';
  c.pool.queue[0].lease_until = Date.now() - 1000;
  const rc = await reapExpiredRuns(c.pool);
  assert.equal(rc[0].outcome, 'cancelled');
  assert.equal(c.pool.queue[0].status, 'cancelled');
  assert.equal(c.pool.runs[0].status, 'finished');
  assert.ok(c.pool.events.some((e) => e.type === 'run_end' && e.client_event_id === 'run-c:final:run_end'), 'cancelling 终态合成 run_end');
});

test('F3：U12 release 终态分支（cancelling / 耗尽）合成 run_end', async () => {
  // cancelling → finished + run_end
  const a = seedClaimable({ runId: 'run-a', containerId: 'c1', userId: 'u1' });
  const container = { id: 'c1', user_id: 'u1' };
  const user = { id: 'u1', login: 'alice' };
  const ta = await claimRun(a.pool, { container, user, capacity: 1, holdMs: 10 });
  a.pool.runs[0].status = 'cancelling';
  await releaseRun(a.pool, { container, user, runId: 'run-a', claimToken: ta.claim_token, body: { reason: 'stop' } });
  assert.equal(a.pool.runs[0].status, 'finished');
  assert.ok(a.pool.events.some((e) => e.type === 'run_end' && e.client_event_id === 'run-a:final:run_end'), 'cancelling release 合成 run_end');

  // 耗尽 → failed + run_end
  const b = seedClaimable({ runId: 'run-b', containerId: 'c1', userId: 'u1' });
  const tb = await claimRun(b.pool, { container, user, capacity: 1, holdMs: 10 });
  b.pool.queue[0].attempts = 3;
  b.pool.queue[0].max_attempts = 3;
  await releaseRun(b.pool, { container, user, runId: 'run-b', claimToken: tb.claim_token, body: { reason: 'worker_crashed' } });
  assert.equal(b.pool.runs[0].status, 'failed');
  assert.ok(b.pool.events.some((e) => e.type === 'run_end' && e.client_event_id === 'run-b:final:run_end'), '耗尽 release 合成 run_end');
});

// issue #322：`title` 的**摄入已退役**（标题改由 portal 在终态后自己生成），但**兼容面不动**——
// 旧容器（v0.1.18 及以前）随 `run_finished` 仍会带一个真标题，U2 必须照旧接受、绝不报错。
// 用例名（工单交付里点名的那条）：`U2 finish：title 字段兼容面——旧容器发的 title 不报错、但不再作为生成来源`
test('U2 finish：title 字段兼容面——旧容器发的 title 不报错、但不再作为生成来源', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });

  // 非字符串 → 400 validation_failed（title 是可选增强字段，类型错不静默吞）。
  await assert.rejects(
    () => setRunState(pool, {
      container, user, runId, claimToken,
      body: { state: 'finished', termination: { reason: 'end_turn' }, title: 42 },
    }),
    (e) => e instanceof InternalError && e.status === 400 && e.code === 'validation_failed',
  );
  assert.equal(pool.runs[0].status, 'running', '校验失败不写终态');

  // 字符串（含 >200 字符的旧口径超长值）→ 照旧放行：摄入退役后**没有截断这一步了**，但绝不因为
  // 「这个字段我们不再用了」就把旧容器报错（终态响应是 run 的关键路径）。
  for (const title of ['长'.repeat(500), '旧容器起的标题', '']) {
    const { pool: p2, userId: u2, containerId: c2, runId: r2 } = seedClaimable();
    const container2 = { id: c2, user_id: u2 };
    const user2 = { id: u2, login: 'alice' };
    const t2 = await claimRun(p2, { container: container2, user: user2, capacity: 1, holdMs: 10 });
    const res = await setRunState(p2, {
      container: container2, user: user2, runId: r2, claimToken: t2.claim_token,
      body: { state: 'finished', termination: { reason: 'end_turn' }, title, final_text: 'done' },
    });
    assert.equal(res.state, 'finished', `title=${JSON.stringify(title).slice(0, 24)}… ⇒ 200 终态，绝不报错`);
    assert.equal(p2.runs[0].status, 'finished');
  }

  // 兼容面的另一半：**值不再进标题链**。U2 只把字段校个类型就丢掉——源码级钉（`agentTitle` 这个变量
  // 与 `AGENT_TITLE_MAX_LEN` 的摄入都该消失），行为级钉在 `portal/test/session-title.test.js`
  // 「#322 title 字段兼容面：容器上报的 title 不再是生成来源」。
  const internalSrc = fs.readFileSync(new URL('../src/internal.js', import.meta.url), 'utf8');
  assert.equal(/agentTitle/.test(internalSrc), false, 'internal.js 里不该再有 agentTitle 这条摄入变量');
  assert.equal(internalSrc.includes('AGENT_TITLE_MAX_LEN'), false, '不再截断摄入（截断上限本身已无消费者）');
  assert.match(internalSrc, /scheduleAutoTitle\(pool, \{ sessionId: r\.session_id, runId, notify/,
    'scheduleAutoTitle 的入参里不该再带 title（生成者在 portal 自己）');
});

test('F4：U2 finish 同载荷重放幂等（200），载荷不同 409 run_terminal', async () => {
  const { pool, userId, containerId, runId, sessionId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });

  const payload = { state: 'finished', termination: { reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 3 }, rounds: 1, final_text: 'done' };
  const r1 = await setRunState(pool, { container, user, runId, claimToken, body: payload });
  assert.equal(r1.state, 'finished');
  // P3 PR②b B2：assistant 锚点不再写正文（content=''）→ final_text 幂等比对只能从 transcript 投影取数。
  // 真机形态：引擎已将该轮（含终态答复）写入 transcript，此处补上该行以还原取数路径。
  pool.rounds.push(engineRow(sessionId, runId, 4, 'done'));

  // 同载荷重放 → 200 幂等成功（不再 409）。
  const r2 = await setRunState(pool, { container, user, runId, claimToken, body: { ...payload } });
  assert.equal(r2.state, 'finished');
  assert.equal(r2.idempotent, true);

  // 载荷不同（usage）→ 409 run_terminal。
  await assert.rejects(
    () => setRunState(pool, { container, user, runId, claimToken, body: { state: 'finished', termination: { reason: 'end_turn' }, usage: { input_tokens: 9, output_tokens: 2 }, rounds: 1 } }),
    (e) => e instanceof InternalError && e.status === 409 && e.code === 'run_terminal',
  );

  // M4：载荷不同（final_text）→ 同样 409（final_text 落 messages，幂等比对必须含它）。
  await assert.rejects(
    () => setRunState(pool, { container, user, runId, claimToken, body: { ...payload, final_text: 'different' } }),
    (e) => e instanceof InternalError && e.status === 409 && e.code === 'run_terminal',
  );
});

test('F5：U12 release 同 claim_token 重放幂等（不 409）', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;
  // 真实崩溃现场：先置 running（requeue 后不回跳，应仍为 running）。
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });

  const r1 = await releaseRun(pool, { container, user, runId, claimToken, body: { reason: 'worker_crashed' } });
  assert.equal(r1.outcome, 'requeued');

  // 同 claim_token 重放 → 幂等返回首次结果（不 409）。
  const r2 = await releaseRun(pool, { container, user, runId, claimToken, body: { reason: 'worker_crashed' } });
  assert.equal(r2.outcome, 'requeued');
  // A5/B：requeue 不回跳 runs.status，重放行重建时 run_status 取实际 runs.status（running）。
  assert.equal(r2.run_status, 'running', '重放行 run_status = 实际 runs.status（不回跳）');
  assert.equal(r2.queue_status, 'pending');

  // token 不匹配 → 409 lease_lost。
  await assert.rejects(
    () => releaseRun(pool, { container, user, runId, claimToken: 'wrong-token', body: { reason: 'x' } }),
    (e) => e instanceof InternalError && e.status === 409 && e.code === 'lease_lost',
  );
});

test('F6：setRunState CAS 查影响行数——伪造 token 不得返回成功', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });

  // 伪造 token：UPDATE 命中 0 行 → 409 lease_lost，且 runs.status 保持 queued。
  await assert.rejects(
    () => setRunState(pool, { container, user, runId, claimToken: 'forged-token', body: { state: 'running' } }),
    (e) => e instanceof InternalError && e.status === 409 && e.code === 'lease_lost',
  );
  assert.equal(pool.runs[0].status, 'queued');
});

test('F7：revoke 后已建 SSE 连接被服务端主动关闭', async () => {
  const res = { written: [], ended: false, destroyed: false, writableEnded: false, write(s) { this.written.push(s); }, end() { this.ended = true; } };
  registerSseClient('c1', 'u1', res);
  assert.equal(hubStats().sseClients, 1);

  broadcastRevoke('c1', { reason: 'offboarded' });
  assert.ok(res.written.some((s) => s.includes('event: revoke')));
  assert.equal(res.ended, true, 'revoke 后连接被 res.end() 关闭');
  assert.equal(hubStats().sseClients, 0, 'revoke 后客户端注销');
});

// ---- B：session hub 缓冲溢出 → resync（portal.md §5.1/§5.2） ----

function fakeSseRes() {
  return {
    written: [], ended: false, destroyed: false, writableEnded: false,
    write(s) { this.written.push(s); },
    end() { this.ended = true; this.writableEnded = true; },
  };
}
const sessionEvent = (seq, type = 'assistant_delta', payload = { text: `t${seq}` }) => ({
  seq, ts: '2026-09-12T00:00:00.000Z', run_id: 'run-x', type, payload,
});

test('B：session hub 缓冲未满 → 不重同步（事件进缓冲，连接不关）', () => {
  const res = fakeSseRes();
  const rec = registerSessionClient('s-buffer-ok', res);
  notifySessionEvents('s-buffer-ok', Array.from({ length: SESSION_CLIENT_BUFFER_MAX }, (_, i) => sessionEvent(i + 1)));
  assert.equal(rec.buffer.length, SESSION_CLIENT_BUFFER_MAX, '缓冲到上限');
  assert.equal(res.ended, false, '未溢出不 end()');
  assert.equal(res.written.length, 0, '未 live 客户端不直接写（先缓冲）');
  // 转 live 后 flush 缓冲（带 id: <seq>）
  sessionClientGoLive('s-buffer-ok', rec);
  assert.equal(res.written.length, SESSION_CLIENT_BUFFER_MAX);
  assert.ok(res.written[0].includes(`id: 1\n`));
  unregisterSessionClient('s-buffer-ok', rec);
});

test('B：session hub 缓冲溢出 → 写 resync 帧（reason，不带 last_seq）+ res.end()，并从 map 移除', () => {
  const res = fakeSseRes();
  const rec = registerSessionClient('s-overflow', res);
  notifySessionEvents('s-overflow', Array.from({ length: SESSION_CLIENT_BUFFER_MAX }, (_, i) => sessionEvent(i + 1)));
  assert.equal(res.ended, false);

  // 第 1001 条事件：超过 SESSION_CLIENT_BUFFER_MAX → 不再静默丢弃，改判重同步
  notifySessionEvents('s-overflow', [sessionEvent(SESSION_CLIENT_BUFFER_MAX + 1)]);
  const frames = res.written.map((s) => s.trim()).filter(Boolean);
  const resyncFrame = frames.find((s) => s.includes('event: resync'));
  assert.ok(resyncFrame, `写入 resync 帧：${JSON.stringify(res.written)}`);
  assert.ok(resyncFrame.includes('"reason":"buffer_overflow"'));
  assert.ok(!resyncFrame.includes('last_seq'), 'F6：resync 帧不带 last_seq（重连游标以客户端本地水位线为准）');
  // 服务端仍跟踪 rec.lastSeq（仅内部状态，不再下发）
  assert.equal(rec.lastSeq, SESSION_CLIENT_BUFFER_MAX, 'lastSeq 内部仍跟踪已推/已缓冲的最大 seq');
  assert.equal(res.ended, true, '溢出后 res.end() 关闭连接（浏览器随之重连带 Last-Event-ID）');

  // 已从 map 移除：后续事件不再写入该连接
  const writes = res.written.length;
  notifySessionEvents('s-overflow', [sessionEvent(SESSION_CLIENT_BUFFER_MAX + 2)]);
  assert.equal(res.written.length, writes, '重同步后 rec 已摘除，不再推送');
  assert.equal(rec.buffer.length, 0, '缓冲已清空（防脏状态常驻）');
  assert.equal(hubStats().sessionClients, 0, 'resync 后 session hub 无残留客户端');
});

test('B：session hub 溢出只影响溢出客户端；live 客户端继续收事件', () => {
  const live = fakeSseRes();
  const liveRec = registerSessionClient('s-multi', live);
  sessionClientGoLive('s-multi', liveRec);

  const slow = fakeSseRes();
  const slowRec = registerSessionClient('s-multi', slow);
  notifySessionEvents('s-multi', Array.from({ length: SESSION_CLIENT_BUFFER_MAX + 1 }, (_, i) => sessionEvent(i + 1)));

  assert.equal(slow.ended, true, '未 live 且溢出的客户端被重同步');
  assert.ok(slow.written.some((s) => s.includes('event: resync')));
  assert.equal(live.ended, false, 'live 客户端不受影响');
  assert.equal(live.written.length, SESSION_CLIENT_BUFFER_MAX + 1, 'live 客户端逐条收到');
  assert.equal(slowRec.resync, true);
  unregisterSessionClient('s-multi', liveRec);
  assert.equal(hubStats().sessionClients, 0);
});

// ---------------------------------------------------------------------------
// issue #117：heartbeat carries LiteLLM serving names while Station stores model_info.id slots.
// ---------------------------------------------------------------------------

/** 心跳 models 现场构造：active LiteLLM binding + three text-valued model slots. */
function seedLlmHeartbeat(overrides = {}) {
  const base = seedClaimable();
  base.pool.llm.bindings = [{
    fde_id: base.userId, gateway: 'litellm', api_key: 'sk-test-virtual', state: 'active', provider_id: 'credential',
    main_model_id: 'model-info-id-main', main_model_name: 'deepseek-flash',
    embedding_model_id: 'model-info-id-embedding', embedding_model_name: 'deepseek-flash',
    vision_model_id: 'model-info-id-vision', vision_model_name: 'deepseek-flash',
  }];
  Object.assign(base.pool.llm, overrides.llm ?? {});
  if (overrides.binding) Object.assign(base.pool.llm.bindings[0], overrides.binding);
  return base;
}

test('心跳下行模型集：DB 存 model_info.id，agent 收到 deepseek-flash serving name', async () => {
  const { pool, userId, containerId } = seedLlmHeartbeat();
  const hb = await heartbeat(pool, {
    container: { id: containerId, user_id: userId },
    user: { id: userId, login: 'alice' },
    body: { agent_version: '0.1', runs: [] },
  });
  assert.deepEqual(hb.models, {
    main: { model: 'deepseek-flash', type: 'text' },
    embedding: { model: 'deepseek-flash', type: 'embedding' },
    vision: { model: 'deepseek-flash', type: 'vision' },
  });
});

test('心跳下行模型集：仅 main 位 → 只下发 main；binding revoked / 无配置 → models=null（不下发空对象）', async () => {
  // 仅 main（无 embedding/vision 位）
  const a = seedLlmHeartbeat({ binding: { embedding_model_id: null, vision_model_id: null } });
  const hbA = await heartbeat(a.pool, {
    container: { id: a.containerId, user_id: a.userId },
    user: { id: a.userId, login: 'alice' },
    body: { runs: [] },
  });
  assert.deepEqual(hbA.models, { main: { model: 'deepseek-flash', type: 'text' } });

  // revoked → null
  const b = seedLlmHeartbeat({ binding: { state: 'revoked' } });
  const hbB = await heartbeat(b.pool, {
    container: { id: b.containerId, user_id: b.userId },
    user: { id: b.userId, login: 'alice' },
    body: { runs: [] },
  });
  assert.equal(hbB.models, null);

  // 无 binding 行 → null
  const c = seedLlmHeartbeat({ llm: { bindings: [] } });
  const hbC = await heartbeat(c.pool, {
    container: { id: c.containerId, user_id: c.userId },
    user: { id: c.userId, login: 'alice' },
    body: { runs: [] },
  });
  assert.equal(hbC.models, null);
});

test('心跳下行模型集：无 virtual key → models=null（未绑定时不下发半残配置）', async () => {
  const a = seedLlmHeartbeat({ binding: { api_key: null } });
  const hbA = await heartbeat(a.pool, {
    container: { id: a.containerId, user_id: a.userId },
    user: { id: a.userId, login: 'alice' },
    body: { runs: [] },
  });
  assert.equal(hbA.models, null);
});

// ---------------------------------------------------------------------------
// P3 PR②b B1 ④⑤⑥：claim task / 历史下行 / 终态幂等 final_text 的取数来源 = transcript 投影
// ---------------------------------------------------------------------------

const inputRow = (sessionId, messageId, text, round = 1) => ({
  transcript_key: sessionId,
  run_id: null,
  round,
  dedup_key: `${sessionId}:input:${messageId}`,
  folded: false,
  messages: [],
  record: {
    round,
    dedupKey: `${sessionId}:input:${messageId}`,
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
  },
  created_at: 100 + round,
});

const engineRow = (sessionId, runId, round, assistantText, { userText = null } = {}) => {
  const messages = [];
  if (userText) messages.push({ role: 'user', content: [{ type: 'text', text: userText }] });
  return {
    transcript_key: sessionId,
    run_id: null,
    round,
    dedup_key: `${runId}:round:${round}`,
    folded: false,
    messages: [],
    record: {
      round,
      dedupKey: `${runId}:round:${round}`,
      messages,
      response: { role: 'assistant', content: [{ type: 'text', text: assistantText }], toolCalls: [] },
    },
    created_at: 100 + round,
  };
};

test('P3 PR②b ④：claim ticket 的 task 文本取自 transcript 输入行（attachments 仍从 messages 取）', async () => {
  const { pool, userId, containerId, runId, sessionId } = seedClaimable();
  pool.rounds.push(inputRow(sessionId, 'm1', 'transcript 里的任务文本'));
  pool.messages[0].attachments = [{ id: 'att1', name: 'a.png' }];
  const ticket = await claimRun(pool, {
    container: { id: containerId, user_id: userId }, user: { id: userId, login: 'alice' }, capacity: 1, holdMs: 10,
  });
  assert.equal(ticket.run.task, 'transcript 里的任务文本', 'task 正文来自 :input: 行，不是 messages.content("hello")');
  assert.equal(ticket.run.message_id, 'm1', '锚点 id 仍取自 messages');
  assert.deepEqual(ticket.run.attachments, [{ id: 'att1', name: 'a.png' }], '附件仍来自 messages（本平台自有元数据）');
});

test('P3 PR②b ④：输入行取不到 → 按定义顺序回退（transcript → legacy messages.content → 空串）', async () => {
  const containerOf = (p, u, c) => ({ container: { id: c, user_id: u }, user: { id: u, login: 'alice' } });

  // ② 无 :input: 行（迁移 0015 之前的老会话）→ legacy 回退 messages.content
  const p1 = seedClaimable();
  const t1 = await claimRun(p1.pool, { ...containerOf(p1.pool, p1.userId, p1.containerId), capacity: 1, holdMs: 10 });
  assert.equal(t1.run.task, 'hello', 'legacy-only 兜底：投影无证据时用锚点正文');

  // ③ 输入行与锚点正文都空 → 空串（既有的 ?? '' 语义，不阻断 claim）
  const p2 = seedClaimable();
  p2.pool.messages[0].content = '';
  const t2 = await claimRun(p2.pool, { ...containerOf(p2.pool, p2.userId, p2.containerId), capacity: 1, holdMs: 10 });
  assert.equal(t2.run.task, '');
  assert.equal(t2.run.id, 'run1', '取不到正文也不得阻断 claim');

  // 输入行存在但投影无 user 正文（record 空 messages）→ 仍回退锚点正文，绝不丢任务
  const p3 = seedClaimable();
  p3.pool.rounds.push({
    transcript_key: p3.sessionId, run_id: null, round: 1, dedup_key: `${p3.sessionId}:input:m1`,
    folded: false, messages: [], record: { round: 1, dedupKey: `${p3.sessionId}:input:m1`, messages: [] }, created_at: 101,
  });
  const t3 = await claimRun(p3.pool, { ...containerOf(p3.pool, p3.userId, p3.containerId), capacity: 1, holdMs: 10 });
  assert.equal(t3.run.task, 'hello', '输入行存在但无正文 → 回退锚点正文（关键路径不得变空）');
});

test('P3 PR②b ④：投影读取抛错 → best-effort 回退锚点正文，claim 不阻断', async () => {
  const { pool, userId, containerId } = seedClaimable();
  const orig = pool.query.bind(pool);
  pool.query = (sql, params) => {
    if (sql.includes('FROM transcript_rounds') && sql.includes('dedup_key = $2')) {
      return Promise.reject(new Error('transcript db down'));
    }
    return orig(sql, params);
  };
  const warns = [];
  const ticket = await claimRun(pool, {
    container: { id: containerId, user_id: userId }, user: { id: userId, login: 'alice' },
    capacity: 1, holdMs: 10, log: { warn: (m) => warns.push(String(m)) },
  });
  assert.equal(ticket.run.task, 'hello');
  assert.ok(warns.some((w) => w.includes('task transcript projection read failed')));
});

test('P3 PR②b ⑤ → PR③：多轮会话不再产生历史扫描（ticket 不带 history，正文读路径仍归 transcript）', async () => {
  const { pool, userId, containerId, runId, sessionId } = seedClaimable();
  pool.messages.push({ id: 'm2', run_id: 'run0', session_id: sessionId, role: 'assistant', content: '锚点旧答复', seq: 0, attachments: [] });
  pool.rounds.push(engineRow(sessionId, 'run0', 3, 'transcript 里的答复'));
  const seen = [];
  const orig = pool.query.bind(pool);
  pool.query = (sql, params) => {
    seen.push(sql);
    return orig(sql, params);
  };
  const ticket = await claimRun(pool, {
    container: { id: containerId, user_id: userId }, user: { id: userId, login: 'alice' }, capacity: 1, holdMs: 10,
  });
  assert.equal(Object.hasOwn(ticket.run, 'history'), false);
  assert.ok(!seen.some((sql) => sql.includes("role IN ('user', 'assistant')")), '历史锚点扫描 SQL 已移除');
  assert.equal(ticket.run.task, 'hello', 'task 取数（④ 输入行 → legacy 回退）不受影响');
});

test('P3 PR②b ⑥：终态幂等比较的 stored.final_text 取自 transcript 投影（无证据才 legacy 回退）', async () => {
  const { pool, userId, containerId, runId, sessionId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });
  const payload = { state: 'finished', termination: { reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 }, rounds: 1, final_text: 'transcript 终态答复' };
  await setRunState(pool, { container, user, runId, claimToken, body: payload });
  // 锚点正文与 transcript 正文不同（模拟两侧不一致）→ 幂等比较以 transcript 为准
  const anchor = pool.messages.find((m) => m.role === 'assistant');
  anchor.content = '锚点旧答复';
  pool.rounds.push(engineRow(sessionId, runId, 4, 'transcript 终态答复'));

  const replay = await setRunState(pool, { container, user, runId, claimToken, body: { ...payload } });
  assert.equal(replay.idempotent, true, '与 transcript 正文一致 → 幂等成功');

  await assert.rejects(
    () => setRunState(pool, { container, user, runId, claimToken, body: { ...payload, final_text: '锚点旧答复' } }),
    (e) => e instanceof InternalError && e.status === 409 && e.code === 'run_terminal',
    '只与锚点一致、与 transcript 不一致 → 不得判幂等',
  );
});

test('P3 PR②b ⑥ legacy 兜底：transcript 对该 run 无证据 → final_text 比较回退 messages.content', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });
  const payload = { state: 'finished', termination: { reason: 'end_turn' }, usage: { input_tokens: 1, output_tokens: 1 }, rounds: 1, final_text: 'done' };
  await setRunState(pool, { container, user, runId, claimToken, body: payload });
  // P3 PR②b B2：新写路径 content=''，所以本用例要先把锚点扮成**老数据**（迁移 0015/B2 之前入档、
  // 正文仍在 `messages.content` 的行）；该 run 无 transcript 行 → 投影无证据 → 必须走 legacy 兜底。
  const anchor = pool.messages.find((m) => m.role === 'assistant');
  assert.equal(anchor.content, '', '新写路径本身不写正文（兜底只对老行有效）');
  anchor.content = 'done';
  const replay = await setRunState(pool, { container, user, runId, claimToken, body: { ...payload } });
  assert.equal(replay.idempotent, true, '老会话（无 transcript 证据）幂等重放仍成立');
});

// ---------------------------------------------------------------------------
// issue #189/#195：折叠原文数据通路（run 作用域 putRound / session 作用域 putSessionRound 的
// folded_payload 派生列写入 + recallTranscript 检索面纳入 record.foldedPayload 原文）。
// ---------------------------------------------------------------------------

test('#195 putRound：折叠轮的 folded_payload 派生列被写入（引擎原文随 record 落库）', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });

  const res = await putRound(pool, {
    container, user, runId, round: 3, claimToken: ticket.claim_token,
    body: {
      dedupKey: 'dk-3', round: 3, folded: true,
      foldedRoundRange: { from: 1, to: 2 },
      messages: [],
      foldedPayload: [{ role: 'user', content: 'RAW FOLDED TEXT run-scope' }],
    },
  });
  assert.equal(res.inserted, true);
  const row = pool.rounds.find((x) => x.run_id === runId && x.round === 3);
  assert.ok(row, '轮已落库');
  assert.ok(Array.isArray(row.folded_payload), 'folded_payload 列写入（不再是恒 NULL）');
  assert.equal(row.folded_payload[0].content, 'RAW FOLDED TEXT run-scope');
});

test('#195 putSessionRound：折叠轮的 folded_payload 派生列被写入（session 作用域同语义）', async () => {
  const { pool, userId, containerId, runId, sessionId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });

  const res = await putSessionRound(pool, {
    container, user, key: sessionId, round: 7, claimToken: ticket.claim_token, writerRunId: runId,
    body: {
      dedupKey: `${sessionId}:engine:round:7`, round: 7, folded: true,
      foldedRoundRange: { from: 5, to: 6 },
      messages: [],
      foldedPayload: [{ role: 'assistant', content: 'RAW FOLDED TEXT session-scope' }],
    },
  });
  assert.equal(res.inserted, true);
  const row = pool.rounds.find((x) => x.transcript_key === sessionId && x.dedup_key === `${sessionId}:engine:round:7`);
  assert.ok(row, '轮已落库');
  assert.ok(Array.isArray(row.folded_payload), 'folded_payload 列写入（不再是恒 NULL）');
  assert.equal(row.folded_payload[0].content, 'RAW FOLDED TEXT session-scope');
});

test('#195 recallTranscript：record.foldedPayload 的 string 正文进入检索面（老行派生列 NULL 也检索得到）', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  // 模拟修复前落库的老折叠轮：folded_payload 列 NULL，原文只在 record.foldedPayload。
  pool.rounds.push({
    run_id: runId, round: 4,
    record: {
      round: 4, dedupKey: 'dk-4', folded: true, messages: [],
      foldedPayload: [
        { role: 'user', content: 'FOLD-ONLY-TEXT-XYZ original inside record' },
        { role: 'assistant', content: [{ type: 'text', text: 'block form not required' }] },
      ],
    },
    folded: true, messages: [], folded_payload: null, append_seq: 1,
  });

  const hit = await recallTranscript(pool, {
    container, user, runId, claimToken: ticket.claim_token, pattern: 'FOLD-ONLY-TEXT-XYZ',
  });
  assert.equal(hit.matched_rounds, 1, '折叠原文可被 recall 命中（#195 主症状）');
  assert.match(hit.text, /FOLD-ONLY-TEXT-XYZ/);
});

// ---------------------------------------------------------------------------
// issue #283：U3 把 tool_result 的 duration_ms / result_digest 回填进 tool_calls
//（两列在 baseline schema 里早已存在 = 零 DDL；此前 portal **从来没有** tool_result 的 UPDATE，
//  于是事件 payload 里有值、表里却全表 NULL）。
// 夹具：seedClaimable + 领任务 + 置 running（与上方 postEvents 用例同一惯例）。
// ---------------------------------------------------------------------------

/** 起一个 running run，返回 postEvents 的入参包。 */
async function runningRun() {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });
  let counter = 0;
  const toolUse = (callId, extra = {}) => ({
    client_event_id: `run1:1:${counter++}`, type: 'tool_use', ts: null,
    payload: { tool_call_id: callId, round: 1, name: 'shell', input: { command: 'sleep 5' }, ...extra },
  });
  const toolResult = (callId, extra = {}) => ({
    client_event_id: `run1:1:${counter++}`, type: 'tool_result', ts: null,
    payload: { tool_call_id: callId, round: 1, result_digest: 'exit_code: 0', duration_ms: 5021, ok: true, ...extra },
  });
  const post = (events) => postEvents(pool, { container, user, runId, claimToken, body: { batch_id: 'b', events } });
  const row = (callId) => pool.toolCalls.find((x) => x.call_id === callId);
  return { pool, runId, post, toolUse, toolResult, row };
}

/** 统计真正打到 `UPDATE tool_calls` 的次数与 rowCount（fake 的 connect() 走 pool.query，可就地包一层）。 */
function spyToolCallUpdates(pool) {
  const calls = [];
  const original = pool.query.bind(pool);
  pool.query = async (sql, params) => {
    const res = await original(sql, params);
    if (typeof sql === 'string' && sql.includes('UPDATE tool_calls')) calls.push({ rowCount: res.rowCount });
    return res;
  };
  return calls;
}

test('issue #283 U3：同批 tool_use + tool_result ⇒ tool_calls.duration_ms / result_digest 都写入（零 DDL）', async () => {
  const { post, toolUse, toolResult, row } = await runningRun();
  await post([toolUse('tc_1'), toolResult('tc_1', { duration_ms: 5021, result_digest: 'exit_code: 0\nok' })]);
  const r = row('tc_1');
  assert.ok(r, 'tool_use 必须仍然建行');
  assert.equal(r.duration_ms, 5021, '时长必须落到 tool_calls（此前全表 NULL 就是这个 bug）');
  assert.equal(r.result_digest, 'exit_code: 0\nok');
  assert.equal(r.name, 'shell');
});

test('issue #283 U3：顺序陷阱——同批里 tool_result 排在 tool_use **前面**也必须写入（钉 tool_use 循环在前）', async () => {
  const { post, toolUse, toolResult, row } = await runningRun();
  await post([toolResult('tc_1', { duration_ms: 1200 }), toolUse('tc_1')]);
  const r = row('tc_1');
  assert.ok(r, 'tool_use 仍须建行');
  assert.equal(r.duration_ms, 1200,
    'tool_result 循环必须跑在 tool_use 循环之后：把两个循环换个顺序这条就红（UPDATE-only 打空）');
  assert.equal(r.result_digest, 'exit_code: 0');
});

test('issue #283 U3：跨批（tool_use 先、tool_result 后）同样写入', async () => {
  const { post, toolUse, toolResult, row } = await runningRun();
  await post([toolUse('tc_1')]);
  assert.equal(row('tc_1').duration_ms, null, '还没有 tool_result 时保持 NULL（不是 0）');
  await post([toolResult('tc_1', { duration_ms: 33 })]);
  assert.equal(row('tc_1').duration_ms, 33);
});

test('issue #283 U3：重复投递同一批（at-least-once 整批重发）⇒ 已写值一字不变', async () => {
  const { pool, post, toolUse, toolResult, row } = await runningRun();
  const batch = [toolUse('tc_1'), toolResult('tc_1', { duration_ms: 4321, result_digest: 'first' })];
  await post(batch);
  await post(batch);
  await post(batch);
  assert.equal(pool.toolCalls.length, 1, 'ON CONFLICT (run_id, call_id) DO NOTHING：不重复建行');
  assert.equal(row('tc_1').duration_ms, 4321);
  assert.equal(row('tc_1').result_digest, 'first');
});

test('issue #283 U3：后到的同 call_id 空值事件不得把已有值擦成 NULL（WHERE ... IS NULL 守卫）', async () => {
  const { post, toolUse, toolResult, row } = await runningRun();
  await post([toolUse('tc_1'), toolResult('tc_1', { duration_ms: 4321, result_digest: 'known' })]);
  // 另一 attempt / 重放：client_event_id 不同（不被事件查重挡掉），但 payload 没有时长
  await post([toolResult('tc_1', { duration_ms: null, result_digest: null })]);
  assert.equal(row('tc_1').duration_ms, 4321,
    '没有时长的 tool_result 不得把已知 4321 擦成 NULL —— 删掉 SQL 里的 `IS NULL` 守卫这条就红（变异③）');
  assert.equal(row('tc_1').result_digest, 'known', 'result_digest 同口径：先到先得，不被空值覆写');
});

test('issue #283 U3：只有 tool_result 的批（tool_calls 行缺失）⇒ 0 行更新、不报错、不补记', async () => {
  const { pool, post, toolResult, row } = await runningRun();
  const updates = spyToolCallUpdates(pool);
  await post([toolResult('tc_orphan', { duration_ms: 999 })]);
  assert.equal(row('tc_orphan'), undefined,
    'UPDATE-only：行缺失就静默不补记（round/name/input 在 tool_result 里没有可靠来源）');
  assert.equal(updates.length, 1, '确实发了一次 UPDATE（不是被 if 跳过）');
  assert.deepEqual(updates.map((u) => u.rowCount), [0], 'rowCount=0：打空但不报错');
  assert.equal(pool.toolCalls.length, 0);
});

test('issue #283 U3：result_digest 与事件 payload 逐字一致（不截断、不重排版）', async () => {
  const { post, toolUse, toolResult, row } = await runningRun();
  const digest = '中文摘要第一行\n第二行 with spaces  "quoted"  ' + 'x'.repeat(600);
  await post([toolUse('tc_1'), toolResult('tc_1', { result_digest: digest, duration_ms: 0 })]);
  assert.equal(row('tc_1').result_digest, digest, '逐字符相等（长度都不许变）');
  assert.equal(row('tc_1').result_digest.length, digest.length);
  assert.equal(row('tc_1').duration_ms, 0,
    '引擎真测出的 0ms 是合法值，必须落 0（区别于「没有时长」的 NULL）');
});

test('issue #283 U3：duration_ms 缺失 ⇒ 库里是 NULL 而不是 0；无 tool_call_id 的 tool_result 静默跳过', async () => {
  const { pool, post, toolUse, toolResult, row } = await runningRun();
  await post([toolUse('tc_1'), toolResult('tc_1', { duration_ms: null })]);
  assert.equal(row('tc_1').duration_ms, null, '「没有时长」就是 NULL（旧 740 条历史数据同口径，不可回填）');
  assert.equal(row('tc_1').result_digest, 'exit_code: 0');

  const before = pool.toolCalls.length;
  await post([{ client_event_id: 'run1:1:99', type: 'tool_result', ts: null, payload: { tool_call_id: null, duration_ms: 7 } }]);
  assert.equal(pool.toolCalls.length, before, '无 tool_call_id ⇒ 无键可依：不猜、不建行');
});

// ---------------------------------------------------------------------------
// 观测层 MVP（迁移 0022 port_observations）：heartbeat `listeners` 整批替换落库。
// ---------------------------------------------------------------------------
test('观测 MVP：heartbeat 带 listeners ⇒ 对该容器整批替换 port_observations；缺字段不动；空数组清空', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const runs = [{ run_id: runId, status: 'running', worker_pid: 1, claim_token: ticket.claim_token }];

  // ① 缺 listeners 字段（旧 agentd）⇒ 一个 port_observations 语句都不发。
  await heartbeat(pool, { container, user, body: { agent_version: '0.1', runs }, log: { warn() {} } });
  assert.equal(pool.sqlLog.filter((l) => /port_observations/.test(l.sql)).length, 0, '缺字段 = 未上报，不碰观测');

  // ② 上报两条 ⇒ DELETE + 2×INSERT，fake 表里正好两条、字段消毒后落库。
  await heartbeat(pool, { container, user, log: { warn() {} }, body: { agent_version: '0.1', runs, listeners: [
    { port: 22000, pid: 412, cwd: '~/projects/shop', cmd: 'node vite.js', branch: 'feat-x', started_at: '2026-10-20T00:00:00.000Z' },
    { port: 22001, pid: 877, cwd: '~/projects/shop-feat', cmd: 'node vite.js', branch: 'main', started_at: '2026-10-24T00:00:00.000Z' },
  ] } });
  assert.deepEqual((pool.portObservations ?? []).map((o) => o.port), [22000, 22001]);
  assert.equal(pool.portObservations[0].fde_id, userId, 'fde_id 取心跳主体（读端点按 FDE 直查）');
  assert.equal(pool.portObservations[0].container_id, containerId);
  assert.equal(pool.portObservations[0].branch, 'feat-x');

  // ③ 整批替换：第二次只报 22001 ⇒ 22000 的观测消失（僵尸端口无需显式释放）。
  await heartbeat(pool, { container, user, log: { warn() {} }, body: { agent_version: '0.1', runs, listeners: [
    { port: 22001, pid: 999, cwd: '~/projects/other', cmd: 'uvicorn', branch: null, started_at: null },
  ] } });
  assert.deepEqual((pool.portObservations ?? []).map((o) => o.port), [22001]);
  assert.equal(pool.portObservations[0].pid, 999, '同端口重报 = 覆盖（upsert 语义）');

  // ④ 空数组 = 「这次真的什么都没在听」⇒ 清空（与缺字段语义不同）。
  await heartbeat(pool, { container, user, log: { warn() {} }, body: { agent_version: '0.1', runs, listeners: [] } });
  assert.deepEqual(pool.portObservations ?? [], []);
});

test('观测 MVP：sanitizeListeners 消毒容器输入；观测写库失败只警告，心跳其余语义不受影响', async () => {
  const { sanitizeListeners } = await import('../src/internal.js');
  assert.equal(sanitizeListeners(undefined), null, '缺字段 ⇒ null（未上报）');
  assert.deepEqual(sanitizeListeners('nonsense'), null);
  const out = sanitizeListeners([
    { port: 22000, pid: 1, cwd: ' x ', cmd: 'y', branch: null, started_at: 'not-a-date' },
    { port: 0 },                                  // 端口非法 ⇒ 丢
    { port: 70000 },                              // 超 65535 ⇒ 丢
    { port: '22001', pid: 'abc', cwd: 42, cmd: null, started_at: 1762000000000 }, // 松类型 ⇒ 归化
    null, 'str',
  ]);
  assert.deepEqual(out.map((r) => r.port), [22000, 22001]);
  assert.equal(out[0].startedAt, null, '不可解时间戳 ⇒ null');
  assert.equal(out[0].cwd, 'x', 'trim');
  assert.equal(out[1].pid, null, 'pid 非正整数 ⇒ null');
  assert.equal(out[1].cwd, null, '非字符串 cwd ⇒ null');
  assert.ok(out[1].startedAt, 'epoch ms 可用');

  // 观测写库全炸（模拟未跑 0022 的旧库）⇒ 心跳仍 200，runs/租约语义不变。
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const runs = [{ run_id: runId, status: 'running', worker_pid: 1, claim_token: ticket.claim_token }];
  const orig = pool._query.bind(pool);
  pool._query = async (sql, params) => {
    if (/port_observations/.test(sql)) { const e = new Error('relation "port_observations" does not exist'); e.code = '42P01'; throw e; }
    return orig(sql, params);
  };
  const warns = [];
  const hb = await heartbeat(pool, { container, user, log: { warn: (m) => warns.push(m) }, body: { agent_version: '0.1', runs, listeners: [{ port: 22000 }] } });
  assert.equal(hb.runs[0].lease, 'renewed', '观测失败不得牵连租约续期');
  assert.equal(warns.length, 1, '失败要留一条警告');
});

// ---------------------------------------------------------------------------
// #361：in_use 翻转 ⇒ 入队重刷 ports.json（咨询位刷新只在集合变化时发生，不跟 15s 心跳节拍）。
// ---------------------------------------------------------------------------
test('#361：观测端口集合翻转才入队 materialize upsert；集合不变不刷；观测读失败保守刷一次', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const runs = [{ run_id: runId, status: 'running', worker_pid: 1, claim_token: ticket.claim_token }];
  const hb = (listeners) => heartbeat(pool, { container, user, log: { warn() {} }, body: { agent_version: '0.1', runs, listeners } });

  // 首报（旧板面空 → {22000}）⇒ 翻转 ⇒ 入队一条 upsert
  await hb([{ port: 22000, pid: 1 }]);
  assert.equal((pool.materializeOps ?? []).length, 1, '空→有 = 翻转，必须入队重刷');
  assert.equal(pool.materializeOps[0].fde_id, userId);
  assert.equal(pool.materializeOps[0].op, 'upsert');

  // 同集合重报（pid 变了、集合没变）⇒ 不刷（咨询位语义只看占用与否）
  await hb([{ port: 22000, pid: 2 }]);
  assert.equal(pool.materializeOps.length, 1, '集合不变 = 不刷，15s 节拍不得变全量物化节拍');

  // 占用面变化（+22001）⇒ 刷
  await hb([{ port: 22000, pid: 2 }, { port: 22001, pid: 3 }]);
  assert.equal(pool.materializeOps.length, 2, '有→更多 = 翻转');

  // 清空（进程全退）⇒ 刷（in_use 要翻回 false）
  await hb([]);
  assert.equal(pool.materializeOps.length, 3, '有→无 = 翻转');

  // 空→空 ⇒ 不再刷
  await hb([]);
  assert.equal(pool.materializeOps.length, 3, '空→空 = 无翻转');

  // 入队失败拖不垮心跳：outbox 表炸了，心跳照常 200、观测照常落库
  const orig = pool._query.bind(pool);
  pool._query = async (sql, params) => {
    if (/materialize_(revisions|outbox)/.test(sql)) throw new Error('outbox down');
    return orig(sql, params);
  };
  const warns = [];
  const res = await heartbeat(pool, { container, user, log: { warn: (m) => warns.push(m) }, body: { agent_version: '0.1', runs, listeners: [{ port: 22005 }] } });
  assert.equal(res.runs[0].lease, 'renewed', '入队失败不得牵连租约');
  assert.deepEqual(pool.portObservations.map((o) => o.port), [22005], '入队失败不得回滚观测写入');
  assert.ok(warns.some((w) => /重刷入队失败/.test(w)));
});

// ---------------------------------------------------------------------------
// issue #404 结案：`containers.agent_version` 从此是**构建产物**的落账点。
// 背景：这个字段曾写着一个 10-25 后没人再动的 `.env` 静态值（0.1.32-088e41e），而容器实际换过两版，
// 且**重建也不会修正它**（重建路径写的还是同一个 env）；同时 agentd 上报的 ERIX_AGENT_VERSION
// 从来没被任何地方设过 ⇒ 每次心跳都在报兜底的 '0.1.0'。现在：agentd 从镜像内 build-info.json 取真值
// （runner/lib/build-info.js），portal 在心跳里落账。下面钉三条落账口径。
// ---------------------------------------------------------------------------
test('#404 心跳落账 agent_version：报上来的构建产物覆盖旧的静态 pin', async () => {
  const { pool, userId, containerId } = seedClaimable();
  pool.containers[0].agent_version = '0.1.32-088e41e'; // 库里那个没人撤的旧值
  await heartbeat(pool, {
    container: { id: containerId, user_id: userId },
    user: { id: userId, login: 'alice' },
    body: { agent_version: '0.26.0', runner_version: '0.1.41', runs: [] },
  });
  assert.equal(pool.containers[0].agent_version, '0.26.0', '真值必须覆盖占位值，否则修了上报也白修');
  assert.equal(pool.agentVersionWrites, 1);
});

test('#404 心跳落账：同值不写（15s 一次的心跳不许把 updated_at 刷成噪音）', async () => {
  const { pool, userId, containerId } = seedClaimable();
  pool.containers[0].agent_version = '0.26.0';
  for (let i = 0; i < 3; i += 1) {
    await heartbeat(pool, {
      container: { id: containerId, user_id: userId },
      user: { id: userId, login: 'alice' },
      body: { agent_version: '0.26.0', runs: [] },
    });
  }
  assert.equal(pool.agentVersionWrites, 0, '值没变就不许写这一行：这列的全部价值是"什么时候真变过"');
  const stmt = pool.sqlLog.filter((x) => x.sql.includes('agent_version IS DISTINCT FROM'));
  assert.equal(stmt.length, 3, '三条心跳各发一条条件 UPDATE（"不写"是 SQL 语义，不是不发语句）');
});

test('#404 心跳落账：字段缺失/空白一律不写——不许拿 unknown 去覆盖上一次的真值', async () => {
  const { pool, userId, containerId } = seedClaimable();
  pool.containers[0].agent_version = '0.26.0';
  await heartbeat(pool, { container: { id: containerId, user_id: userId }, user: { id: userId, login: 'a' }, body: { runs: [] } });
  await heartbeat(pool, { container: { id: containerId, user_id: userId }, user: { id: userId, login: 'a' }, body: { agent_version: '   ', runs: [] } });
  assert.equal(pool.containers[0].agent_version, '0.26.0');
  assert.equal(pool.agentVersionWrites, 0, '旧版 agentd 或读不到版本时，保持真值而不是清空');
});

test('#404 心跳落账：超长值截断到列宽 64，不让一个怪 tag 把心跳打成 500', async () => {
  const { pool, userId, containerId } = seedClaimable();
  await heartbeat(pool, {
    container: { id: containerId, user_id: userId },
    user: { id: userId, login: 'a' },
    body: { agent_version: `v${'9'.repeat(80)}`, runs: [] },
  });
  assert.equal(pool.containers[0].agent_version.length, 64);
});

// ---------------------------------------------------------------------------
// issue #442（erix-agent 0.30.0 / 上游 #476）：`final_text_fallback` 的 U2 承接。
// 判据三件：① 只认 `true`（`false`/脏值 400 —— 缺席才是「不是兜底」）；② 落了库（`runs.termination`
// 上的宿主 additive 键，零 DDL）；③ 幂等重放对称（同一次终态重放仍判「载荷相同」，不假 409）。
// ---------------------------------------------------------------------------
async function finishWith(body) {
  const { pool, userId, containerId, runId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });
  const base = {
    state: 'finished',
    termination: { reason: 'end_turn', forcedFinal: true },
    usage: { input_tokens: 3, output_tokens: 1 },
    rounds: 2,
    final_text: 'No final text was produced: …',
  };
  return { pool, container, user, runId, claimToken, base };
}

test('#442 final_text_fallback=true ⇒ 落进 runs.termination.finalTextFallback（零 DDL 的宿主 additive 键）', async () => {
  const { pool, container, user, runId, claimToken, base } = await finishWith();
  const res = await setRunState(pool, { container, user, runId, claimToken, body: { ...base, final_text_fallback: true } });
  assert.equal(res.state, 'finished');
  const stored = pool.runs[0].termination;
  assert.equal(stored.finalTextFallback, true, '兜底标记没落库 ⇒ 刷新后界面又把它当模型正文');
  // 引擎自己的键一个都不许被这条落库改掉（只加键，不改值）
  assert.equal(stored.reason, 'end_turn');
  assert.equal(stored.forcedFinal, true);
  // run_end 事件的 payload 也带同一份 termination（实时那条路的数据源）。
  // ⚠ fake pool 存的是**原始参数**（`internal.js` 传的是 JSON 字符串）⇒ 这里自己 parse。
  const runEnd = pool.events.find((e) => e.type === 'run_end');
  const runEndPayload = typeof runEnd?.payload === 'string' ? JSON.parse(runEnd.payload) : runEnd?.payload;
  assert.equal(runEndPayload?.termination?.finalTextFallback, true,
    'run_end 载荷里没有兜底标记 ⇒ 实时那条路拿不到（只有刷新后才看得见）');
});

test('#442 不带 final_text_fallback ⇒ runs.termination 与引擎给的那份**逐字相同**（不多一个键）', async () => {
  const { pool, container, user, runId, claimToken, base } = await finishWith();
  await setRunState(pool, { container, user, runId, claimToken, body: base });
  assert.deepEqual(pool.runs[0].termination, base.termination,
    '不是兜底时多写了一个键 ⇒ 旧行为被改写（缺席 = 不是兜底）');
});

test('#442 final_text_fallback 只认 true：false / 脏值 ⇒ 400 validation_failed（缺席才是「不是兜底」）', async () => {
  for (const bad of [false, 'true', 1, {}, []]) {
    const { pool, container, user, runId, claimToken, base } = await finishWith();
    await assert.rejects(
      () => setRunState(pool, { container, user, runId, claimToken, body: { ...base, final_text_fallback: bad } }),
      (e) => e instanceof InternalError && e.status === 400 && e.code === 'validation_failed',
      `final_text_fallback=${JSON.stringify(bad)} 必须被拒（契约只有 true 与缺席两态）`,
    );
    assert.equal(pool.runs[0].status, 'running', '被拒的载荷不得推进状态机');
  }
});

test('#442 幂等重放对称：带兜底标记的终态重放仍判「载荷相同」（不因为落库多了一个键就假 409）', async () => {
  const { pool, userId, containerId, runId, sessionId } = seedClaimable();
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  const claimToken = ticket.claim_token;
  await setRunState(pool, { container, user, runId, claimToken, body: { state: 'running' } });
  // 兜底终态：引擎把 `result.finalText` 换成了那句固定文案，所以 `final_text` 非空（锚点行照旧产生）。
  const FALLBACK_TEXT = 'No final text was produced: the forced wrap-up request returned no body…';
  const payload = {
    state: 'finished',
    termination: { reason: 'end_turn', forcedFinal: true },
    usage: { input_tokens: 4, output_tokens: 2 },
    rounds: 3,
    final_text: FALLBACK_TEXT,
    final_text_fallback: true,
  };
  const r1 = await setRunState(pool, { container, user, runId, claimToken, body: payload });
  assert.equal(r1.state, 'finished');
  // 与 F4 同一条取数路径：终态正文的真相在 transcript 投影（`messages.content` 恒空）⇒ 补上该行。
  pool.rounds.push(engineRow(sessionId, runId, 4, FALLBACK_TEXT));

  // 同载荷重放 ⇒ 幂等成功。若 `finalTextFallback` 落库后没在比对侧做同一个变换，这里会假 409。
  const r2 = await setRunState(pool, { container, user, runId, claimToken, body: { ...payload } });
  assert.equal(r2.state, 'finished');
  assert.equal(r2.idempotent, true,
    '同一次终态重放被判成「载荷不同」⇒ 409 run_terminal：agentd 会把重试当失败（假 409）');
});

// ── PR #1403 BLOCKER-2：`releaseRun` 的两条**终态腿**必须同事务回写 release ──────────────
// 场景（`runner/agentd.js#releaseAndRequeue()`）：worker 崩溃 / `prepare_cwd_failed` /
// `run_data_failed` ⇒ 前两次走 requeue（不回写，run 还活着），第 3 次落「attempts 耗尽」腿。
// 旧代码那两条腿都不接 `settlePrecheckRunOutcome` ⇒ 队列行已 `done` ⇒ reaper 扫不到 ⇒ release
// 永久停在 `pending_precheck`（note 空、无 issue、无人再动它）。
function seedPrecheckRelease(pool, { runId = 'run1' } = {}) {
  pool.releases.push({
    id: 'rel_1', application_id: 'app_aaaaaaaaaaaaaaaa', commit_sha: 'a'.repeat(40),
    status: 'pending_precheck', precheck_run_id: runId, precheck_attempts: 1, precheck_note: null,
  });
}

test('BLOCKER-2：releaseRun attempts 耗尽腿 ⇒ 同事务回写 release = precheck_failed + 开 issue', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  seedPrecheckRelease(pool, { runId });
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  await setRunState(pool, { container, user, runId, claimToken: ticket.claim_token, body: { state: 'running' } });
  pool.queue[0].attempts = pool.queue[0].max_attempts; // 最后一次 attempt

  const rel = await releaseRun(pool, { container, user, runId, claimToken: ticket.claim_token, body: { reason: 'worker_crashed' } });
  assert.equal(rel.outcome, 'failed_max_attempts');
  assert.equal(pool.releases[0].status, 'precheck_failed', '耗尽腿必须回写 release（旧行为：永久 pending_precheck）');
  assert.match(pool.releases[0].precheck_note, /attempts exhausted/, 'note 要说清是怎么死的');
  assert.equal(pool.issues.length, 1, '失败腿开恰一条 precheck issue');
  // 同事务：回写发生在 BEGIN…COMMIT 窗口内（COMMIT 之后 release 已被回滚掉的话这条就红）。
  const commitIdx = pool.sqlLog.findIndex((x) => /^COMMIT\b/i.test(x.sql));
  const settleIdx = pool.sqlLog.findIndex((x) => x.sql.includes('UPDATE application_releases'));
  assert.ok(settleIdx >= 0 && commitIdx > settleIdx, '回写在 COMMIT 之前（与 run 终态同事务）');
});

test('BLOCKER-2：releaseRun cancelling 腿 ⇒ 回写 precheck_failed（被停掉的评审 = 没给出通过结论）', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  seedPrecheckRelease(pool, { runId });
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  pool.runs[0].status = 'cancelling'; // stopSession 已置停标，容器随后上报 release

  const rel = await releaseRun(pool, { container, user, runId, claimToken: ticket.claim_token, body: { reason: 'stop' } });
  assert.equal(rel.outcome, 'cancelled');
  assert.equal(pool.releases[0].status, 'precheck_failed');
  assert.match(pool.releases[0].precheck_note, /termination\.reason=aborted/);
});

test('BLOCKER-2 反向：requeue 腿（run 还活着）不许提前回写 release', async () => {
  const { pool, userId, containerId, runId } = seedClaimable();
  seedPrecheckRelease(pool, { runId });
  const container = { id: containerId, user_id: userId };
  const user = { id: userId, login: 'alice' };
  const ticket = await claimRun(pool, { container, user, capacity: 1, holdMs: 10 });
  await setRunState(pool, { container, user, runId, claimToken: ticket.claim_token, body: { state: 'running' } });

  const rel = await releaseRun(pool, { container, user, runId, claimToken: ticket.claim_token, body: { reason: 'worker_crashed' } });
  assert.equal(rel.outcome, 'requeued');
  assert.equal(pool.releases[0].status, 'pending_precheck', '还有下一次 attempt ⇒ release 原地等，不许提前判死');
  assert.equal(pool.issues.length, 0);
});

test('建议 1：通过判据与站内「正常收尾」同源——no_tool / judge_done 算通过，continuation_exhausted 不算', async () => {
  const { pool } = seedClaimable();
  seedPrecheckRelease(pool);
  const verdict = async (state, reason) => {
    pool.releases[0].status = 'pending_precheck';
    pool.releases[0].precheck_note = null;
    await settlePrecheckOutcome(pool, { runId: 'run1', state, storedTermination: reason === null ? null : { reason } });
    return pool.releases[0].status;
  };
  assert.equal(await verdict('finished', 'end_turn'), 'pending_approval');
  assert.equal(await verdict('finished', 'no_tool'), 'pending_approval', 'no_tool 是站内正常终态（旧口径误判 precheck_failed）');
  assert.equal(await verdict('finished', 'judge_done'), 'pending_approval', 'judge_done 同上');
  assert.equal(await verdict('finished', null), 'pending_approval', '缺省 termination 仍算通过（旧行为零变化）');
  assert.equal(await verdict('finished', 'continuation_exhausted'), 'precheck_failed', '续跑额度耗尽 = 引擎被迫收手，不是给出终稿（fail-closed，理由见函数注）');
  assert.equal(await verdict('failed', 'engine_error'), 'precheck_failed');
  assert.equal(await verdict('finished', 'aborted'), 'precheck_failed', '用户停止不算通过');
});

test('BLOCKER-1 接线：execute 点（markRunning）不许把评审作业当主管只读 run 复验', async () => {
  // 评审会话的 cwd 与只读工位同形（BLOCKER-1 的修法），但 `mode='review'` ⇒
  // `revalidateReadonlyRunTicket` 第一道就判 `mode_not_allowed`。不豁免 ⇒ 评审 agent 刚 ack 票
  // 就被就地终态化，票从未送达 worker（比旧实现更静默的死法）。
  const { pool, userId, containerId, runId } = seedClaimable();
  pool.sessions[0].cwd = `${PROJECTS_RO_DEST}/${userId}/app_aaaaaaaaaaaaaaaa`;
  pool.sessions[0].mode = 'review';
  pool.runs[0].run_state = { review_kind: 'release_precheck' };
  pool.queue[0].status = 'claimed';
  pool.queue[0].claim_token = 'ct-ro';
  pool.queue[0].lease_until = Date.now() + 60_000;

  const res = await setRunState(pool, {
    container: { id: containerId, user_id: userId }, user: { id: userId, login: 'alice' },
    runId, claimToken: 'ct-ro', body: { state: 'running' },
  });
  assert.notEqual(res?.readonly_revoked, true, '评审作业不得被只读复验就地终态化');
  assert.equal(pool.runs[0].status, 'running', '评审 run 正常进入 running');
});
