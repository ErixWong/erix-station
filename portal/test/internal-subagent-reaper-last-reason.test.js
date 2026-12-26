// issue #1302 T7.1：reaper 收敛的**子 run** 必须带得走「这次是怎么死的」。
//
// 现场（M1 后）：子 run 由 agentd 另起 worker 执行，`max_attempts` 恒 1（`createSubagentSession`
// 不走 `tryClaim` ⇒ 没有第二次 attempt）。agentd 离线（容器被 kill / OOM / 断链）时没有 U12 release
// 上报，唯一收敛者是租约 reaper 的分支 ②。而分支 ② 的旧终态只有
// `error={code:'max_attempts_exceeded', message:'attempts exhausted'}` —— 对子而言「attempts
// exhausted」是**误导**（它一次都没重试过，看起来像被重试策略杀掉的）。
//
// 本文件的三条判据（撤掉修复必红）：
//   ① 子：`run_end.payload.last_reason`（#292 已有，不许回退）+ `error.message` 点名真实死因
//      + additive 的 `error.last_reason`（界面终态行读 `runs.error`，不拉到 run_events 也能看懂）；
//   ② 子的 `error.code` **仍是 `max_attempts_exceeded`**（对外契约，本单明确选择「不改码」）；
//   ③ 父口径**逐字不变**：`runs.error` 里不得多出任何键（deepEqual 钉住），run_end 仍是 #292 的形状。
//
// 用假池（`fake-internal-pool.js`，内存仿真 SQL 谓词）——判据是「portal 侧的收敛口径」，
// 不需要真 PG；docs/testing.md §2.1 的隔离口径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimRun, setRunState, reapExpiredRuns } from '../src/internal.js';
import { seedClaimable } from './fake-internal-pool.js';

const container = { id: 'c1', user_id: 'u1' };
const user = { id: 'u1', login: 'alice' };

/**
 * 「worker 跑起来之后执行体死了、而且再也没来报终态」的现场：
 * claim → U2 running → 租约过期（`lease_until < now()`）⇒ reaper 分支 ②。
 * `attempts=1 / max_attempts=1` 是子的形状（父用例也用它：分支 ② 只看这两个数的比较结果）。
 */
async function deadAttemptOnce({ triggerKind, runId }) {
  const s = seedClaimable({ runId });
  const ticket = await claimRun(s.pool, { container, user, capacity: 1, holdMs: 10 });
  await setRunState(s.pool, { container, user, runId: s.runId, claimToken: ticket.claim_token, body: { state: 'running' } });
  s.pool.runs[0].trigger_kind = triggerKind;
  s.pool.queue[0].attempts = 1;
  s.pool.queue[0].max_attempts = 1;
  s.pool.queue[0].lease_until = Date.now() - 1000; // 租约已过期：没有人会再来报终态
  return { ...s, claimToken: ticket.claim_token };
}

const runEndOf = (pool) => JSON.parse(pool.events.filter((e) => e.type === 'run_end').pop().payload);

test('T7.1 子：reaper 收敛 ⇒ error.code 契约不变，但 message 点名死因 + additive last_reason', async () => {
  const { pool, runId } = await deadAttemptOnce({ triggerKind: 'subagent', runId: 'run-child' });

  const [res] = await reapExpiredRuns(pool);
  assert.equal(res.run_id, runId);
  assert.equal(res.outcome, 'failed_max_attempts', '子走的是「attempts 耗尽」分支（max_attempts=1）');
  assert.equal(pool.runs[0].status, 'failed');
  assert.equal(pool.queue[0].status, 'done', '队列行必须摘掉（同旧口径）');

  const err = pool.runs[0].error;
  assert.equal(err.code, 'max_attempts_exceeded', 'error.code 是对外契约（§6.4/前端重试图腾）⇒ 本单明确不改码');
  assert.equal(err.retryable, false);
  assert.ok(err.message.startsWith('attempts exhausted'), '前缀 `attempts exhausted` 必须保留（旧子串断言/旧文案不破）');
  assert.match(err.message, /subagent/, '子的文案要说得清「这是子 run，只有一次 attempt」');
  assert.match(err.message, /lease_expired/, '真实死因要出现在 message 里（不是只有 code）');
  assert.equal(err.last_reason, 'lease_expired', 'additive：`runs.error.last_reason`（界面终态行读 runs.error，不必拉 run_events）');

  const end = runEndOf(pool);
  assert.equal(end.error.code, 'max_attempts_exceeded');
  assert.equal(end.last_reason, 'lease_expired', '#292 的 run_end.last_reason 不得回退');
  assert.equal(end.error.last_reason, 'lease_expired', 'run_end 的 error 与 runs.error 同源（两处不得写两套事实）');
  assert.ok(!('last_silent_ms' in end), 'reaper 没有 IPC 上报 ⇒ 绝不写 last_silent_ms 冒充（#288 口径）');
});

test('T7.1 父：口径逐字不变（runs.error 不得多出键，run_end 仍是 #292 那一份）', async () => {
  const { pool } = await deadAttemptOnce({ triggerKind: 'user_send', runId: 'run-parent' });

  const [res] = await reapExpiredRuns(pool);
  assert.equal(res.outcome, 'failed_max_attempts');

  assert.deepEqual(pool.runs[0].error, {
    code: 'max_attempts_exceeded', message: 'attempts exhausted', retryable: false,
  }, '父 run 的终态 error 必须与改动前逐项相同（additive 只加在子那一侧）');

  const end = runEndOf(pool);
  assert.deepEqual(end.error, {
    code: 'max_attempts_exceeded', message: 'attempts exhausted', retryable: false,
  }, 'run_end 里的 error 同理');
  assert.equal(end.last_reason, 'lease_expired', '#292 给两支都写了 last_reason（父口径不变，不许顺手摘掉）');
});

test('T7.1 判据自己有牙：trigger_kind 没读到时不得冒充子（假池给 null ⇒ 父口径）', async () => {
  // 变异支点：把 `isChildRun` 写成恒真 ⇒ 本用例红（未知 run 被当成子，文案与错误码语义一起漂）。
  const { pool } = await deadAttemptOnce({ triggerKind: null, runId: 'run-unknown-kind' });
  await reapExpiredRuns(pool);
  assert.deepEqual(pool.runs[0].error, {
    code: 'max_attempts_exceeded', message: 'attempts exhausted', retryable: false,
  }, 'trigger_kind 未知（旧行/未种子）⇒ 保守走父口径，不给它编子的说法');
});
