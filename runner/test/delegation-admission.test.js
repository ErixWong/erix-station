// issue #1369（里程碑 1/2）——后台派发的**同步受理屏障**判据。
//
// 上游 `createDelegateTool` 的 detachedBackground 分支**不 await** `runChild`，无论 agentd 最终接受
// 还是拒绝都先回一个 `{ok:true,detached:true}`（`tool.js:611-613`）⇒ 旧行为下所有派发期明确拒绝
// （child_capacity_full / invalid_cwd / portal 4xx / fork_failed …）被隐藏，模型收到假 `ok:true` +
// 一个「幽灵 runId」，之后 status/tail 恒 `not_found`、永远无通知。
//
// 本站在 `execute` 里加了屏障：拿到上游 detached `ok:true` 后 **await 原始派发 IPC 的落定**
// （`runChild` 按 childRunId 留存、不一 settle 就删），据此把「明确拒绝 / 不确定 / 成功」分流。
// 这些测试**真钉行为**：回退旧实现（屏障不检查落定、直接回 ok:true）必红。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createStationDelegation, DISPATCH_ACK_TIMEOUT_MS, UNCERTAIN_DISPATCH_CODES, UNKNOWN_LEASE_MAX_AGE_MS,
} from '../lib/delegation.js';
import { readRecord, list, acquire, sweep, reconcile } from 'erix-agent/tools';
import { buildDelegateContext } from '../worker.js';

const PARENT = 'parent-admission-01';

/** 可控 submitRunRequest：按 handler 决定 resolve(ack) / reject(code)。 */
function mk(overrides = {}) {
  const delegationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admission-'));
  const rosterDir = path.join(delegationDir, 'roster', PARENT);
  const leaseDir = path.join(delegationDir, 'leases');
  const calls = [];
  const handler = overrides.handler ?? (async (req) => ({ state: 'running', background: true, detached: true, childRunId: req.childRunId }));
  const submitRunRequest = async (req) => { calls.push(req); return handler(req); };
  const del = createStationDelegation({
    parentRunId: PARENT,
    parentCwd: os.tmpdir(),
    delegationDir,
    submitRunRequest,
    ...(overrides.dispatchAckTimeoutMs !== undefined ? { dispatchAckTimeoutMs: overrides.dispatchAckTimeoutMs } : {}),
    clock: overrides.clock ?? (() => Date.now()),
    logger: overrides.logger ?? (() => {}),
  });
  const ctx = buildDelegateContext({ runId: PARENT }, PARENT);
  return { del, calls, rosterDir, leaseDir, ctx };
}

/** 抛一个带 code 的 IPC 错误（模拟 worker.js SUBAGENT_RUN_RESPONSE ok:false 的 reject）。 */
function ipcErr(code, message = `boom:${code}`, retryable = false) {
  return Object.assign(new Error(message), { code, retryable });
}

// ---------------------------------------------------------------------------
// 里程碑 1：明确拒绝 ⇒ 模型可见 tool error（不是 ok:true）+ 本地名册/租约清理
// ---------------------------------------------------------------------------
test('#1369-M1 child_capacity_full ⇒ ok:false+reason、名册 failed、租约释放、无 detached 成功', async () => {
  const { del, calls, rosterDir, leaseDir, ctx } = mk({ handler: async () => { throw ipcErr('child_capacity_full', '并发子 run 已达上限 2'); } });
  const out = await del.execute({ action: 'run', task: '第三个子', cwd: os.tmpdir() }, ctx);
  assert.equal(calls.length, 1, '确实尝试了派发 IPC');
  assert.equal(out.ok, false, '明确拒绝**不得**回 ok:true（旧实现就在这里谎报成功）');
  assert.equal(out.reason, 'child_capacity_full');
  assert.equal(out.retryable, false);
  assert.ok(typeof out.runId === 'string' && out.runId.startsWith('sub-'), '保留 runId 便于模型/日志定位');
  assert.ok(typeof out.error === 'string' && out.error.includes('已达上限'));
  // 本地名册被标终态（failed），租约被释放（recordChildTerminal 同口径）。
  const row = readRecord(rosterDir, out.runId);
  assert.ok(row, '名册有该子记录');
  assert.equal(row.state, 'failed', '明确拒绝 ⇒ 名册标终态 failed（不再是谎报的 running）');
  const { leases } = list(leaseDir, { maxConcurrent: 2 });
  assert.ok(!leases.some((l) => l.runId === out.runId), '明确拒绝 ⇒ 释放该子的租约槽');
});

for (const code of ['invalid_cwd', 'cwd_out_of_project', 'parent_gone', 'parent_run_not_active', 'lease_lost', 'fork_failed', 'run_data_failed', 'validation_failed']) {
  test(`#1369-M1 明确拒绝同类（${code}）⇒ ok:false+reason、名册 failed、租约释放`, async () => {
    const { del, rosterDir, leaseDir, ctx } = mk({ handler: async () => { throw ipcErr(code, `reject:${code}`); } });
    const out = await del.execute({ action: 'run', task: 't', cwd: os.tmpdir() }, ctx);
    assert.equal(out.ok, false, `${code} 不得回 ok:true`);
    assert.equal(out.reason, code);
    assert.equal(out.runId && readRecord(rosterDir, out.runId)?.state, 'failed', `${code} 名册标 failed`);
    assert.ok(!list(leaseDir, { maxConcurrent: 2 }).leases.some((l) => l.runId === out.runId), `${code} 释放租约`);
  });
}

// 评审 nit 7：child_already_running 是另一次派发留下的同名（同 childKey）活子 ⇒ 仍回 ok:false，
//   但**不能**把它标 failed / 还它的租约（那个子还在跑）。
test('#1369-M1 child_already_running ⇒ ok:false+reason、但**不**清名册/不还租约（同名活子保留）', async () => {
  const { del, rosterDir, leaseDir, ctx } = mk({ handler: async () => { throw ipcErr('child_already_running', '子已在跑'); } });
  const out = await del.execute({ action: 'run', task: 't', cwd: os.tmpdir() }, ctx);
  assert.equal(out.ok, false, 'child_already_running 仍回 ok:false');
  assert.equal(out.reason, 'child_already_running');
  const row = out.runId && readRecord(rosterDir, out.runId);
  assert.equal(row?.state, 'running', 'nit 7：不清名册（同名子还在跑，停 running 不能被标 failed）');
  assert.ok(list(leaseDir, { maxConcurrent: 2 }).leases.some((l) => l.runId === out.runId), 'nit 7：不还它的租约（还活着）');
});

test('#1369-M1 跨边界（评审 BLOCKER-1）：ack 的 childRunId 是 DB uuid（≠引擎 runId）⇒ 不走成功，dispatch_unconfirmed', async () => {
  // 真机形状：agentd 若回退到 `childCtx.runId`（DB uuid），ack.childRunId 与引擎 runId（sub-<uuid>）永不相等。
  //   旧 mock 回声同 id 会掩盖这个 bug——这里 handler 故意回一个**不同**的 id（模拟 DB uuid）。
  const { del, ctx } = mk({ handler: async () => ({ state: 'running', background: true, detached: true, childRunId: 'db-uuid-9999-not-engine-id' }) });
  const out = await del.execute({ action: 'run', task: 't', cwd: os.tmpdir() }, ctx);
  assert.equal(out.ok, false, 'ack.childRunId 与引擎 runId 不符 ⇒ 不得 ok:true');
  assert.equal(out.reason, 'dispatch_unconfirmed');
});

test('#1369-M1 跨边界（评审 BLOCKER-1）：ack 用引擎 id（与 DB id 不同但 === 引擎 runId）⇒ ok:true', async () => {
  // 修复后形状：agentd 回 childKey（引擎 sub-<uuid>）。宿主只知道引擎 runId，因此 ack.childRunId 只要
  //   等于引擎 runId 就算匹配（与真实 DB uuid 无关）——上面默认 handler 已用回声证明成功，这里用显式断言钉住契约。
  const { del, ctx } = mk({ handler: async (req) => ({ state: 'running', background: true, detached: true, childRunId: req.childRunId }) });
  const out = await del.execute({ action: 'run', task: 't', cwd: os.tmpdir() }, ctx);
  assert.equal(out.ok, true, 'ack.childRunId === 引擎 runId ⇒ 受理成功');
  assert.equal(out.detached, true);
});

test('#1369-M1 retryable:true 的明确拒绝原样透传 retryable', async () => {
  const { del, ctx } = mk({ handler: async () => { throw ipcErr('fork_failed', 'spawn 失败', true); } });
  const out = await del.execute({ action: 'run', task: 't', cwd: os.tmpdir() }, ctx);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'fork_failed');
  assert.equal(out.retryable, true, 'agentd 标 retryable=true ⇒ 透传给模型');
});

// 成功路径：精确 detached ack ⇒ ok:true 不变、名册停在 running、租约保留。
test('#1369-M1 成功 detached ack ⇒ ok:true 不变、名册停 running、租约保留', async () => {
  const { del, calls, rosterDir, leaseDir, ctx } = mk();
  const out = await del.execute({ action: 'run', task: '正常后台子', cwd: os.tmpdir() }, ctx);
  assert.equal(out.ok, true);
  assert.equal(out.detached, true);
  assert.equal(out.background, true);
  assert.equal(out.state, 'running');
  assert.equal(calls[0].background, true, '强制 background 未变');
  assert.equal(readRecord(rosterDir, out.runId).state, 'running', '成功后台子名册停在 running');
  assert.ok(list(leaseDir, { maxConcurrent: 2 }).leases.some((l) => l.runId === out.runId), '成功后台子租约保留（终态由 agentd 报）');
});

// ---------------------------------------------------------------------------
// 评审 nit 6：M2.2 取消竞争现在回明确拒绝码 cancelled_before_start ⇒ 宿主屏障走明确失败分支（非 unconfirmed）、
// ⚠ 真实链路里 agentd 的 replyToParent 已先写名册 aborted + 还租约，宿主这次 cleanup 只看到 alreadyTerminal；
//   本用例宿主单独跑（无 agentd）故名册为 failed —— 两边都不谎报成功即可。
//   标名册 failed + 还租约；模型得到确定答复。portal 行保持 cancelling 由 reaper 收敛。
test('#1369-M1 明确拒绝 cancelled_before_start ⇒ ok:false reason=cancelled_before_start、名册 failed、租约释放（非 unconfirmed）', async () => {
  const { del, rosterDir, leaseDir, ctx } = mk({ handler: async () => { throw ipcErr('cancelled_before_start', '子起用前已取消'); } });
  const out = await del.execute({ action: 'run', task: 't', cwd: os.tmpdir() }, ctx);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'cancelled_before_start', '明确拒绝码，不是 dispatch_unconfirmed');
  assert.equal(readRecord(rosterDir, out.runId).state, 'failed', '走明确失败分支标名册 failed');
  assert.ok(!list(leaseDir, { maxConcurrent: 2 }).leases.some((l) => l.runId === out.runId), '释放租约');
});

// 里程碑 2.1：超时 / 不确定 ⇒ dispatch_unconfirmed，不清理、不判死、不重派
// ---------------------------------------------------------------------------
test('#1369-M2.1 常量 DISPATCH_ACK_TIMEOUT_MS=15000、不确定码集合就位', () => {
  assert.equal(DISPATCH_ACK_TIMEOUT_MS, 15_000);
  assert.deepEqual([...UNCERTAIN_DISPATCH_CODES].sort(), ['aborted', 'ipc_closed', 'ipc_timeout']);
});

test('#1369-M2.1 ack 超时 ⇒ dispatch_unconfirmed、名册仍 running、租约保留、不判死', async () => {
  // handler 永不落定（>屏障超时）：模拟 agentd 卡住没回包。
  const { del, rosterDir, leaseDir, ctx } = mk({ dispatchAckTimeoutMs: 20, handler: () => new Promise(() => {}) });
  const out = await del.execute({ action: 'run', task: '卡住的子', cwd: os.tmpdir() }, ctx);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'dispatch_unconfirmed');
  assert.ok(out.runId, '保留 runId 供 delegate status 查询');
  assert.ok(out.error.includes('delegate status'), '文案指向 delegate status');
  assert.equal(readRecord(rosterDir, out.runId).state, 'running', '不确定 ⇒ 名册不判死（仍 running，等 agentd 收敛）');
  assert.ok(list(leaseDir, { maxConcurrent: 2 }).leases.some((l) => l.runId === out.runId), '不确定 ⇒ 保留租约（子可能在跑）');
  assert.equal(del.isRunAlive({ runId: out.runId }), true, '不确定 ⇒ isRunAlive 保留为活');
});

for (const code of ['ipc_timeout', 'aborted', 'ipc_closed']) {
  test(`#1369-M2.1 不确定 IPC（${code}）⇒ dispatch_unconfirmed、不清理、不标死`, async () => {
    const { del, rosterDir, leaseDir, ctx } = mk({ handler: async () => { throw ipcErr(code, `ipc:${code}`, code === 'ipc_closed'); } });
    const out = await del.execute({ action: 'run', task: 't', cwd: os.tmpdir() }, ctx);
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'dispatch_unconfirmed', `${code} 是不确定，不是明确拒绝`);
    assert.equal(readRecord(rosterDir, out.runId).state, 'running', `${code} ⇒ 名册不判死`);
    assert.ok(list(leaseDir, { maxConcurrent: 2 }).leases.some((l) => l.runId === out.runId), `${code} ⇒ 保留租约`);
    assert.equal(del.isRunAlive({ runId: out.runId }), true, `${code} ⇒ isRunAlive 保留为活（子可能已 spawn）`);
  });
}

test('#1369-M2.1 晚到的 ack 不改变已返回的 dispatch_unconfirmed，但名册仍 running（status 可见）', async () => {
  // handler 在屏障超时**之后**才回 ack：屏障已按超时返回 unconfirmed，晚到的 ack 不回改结果。
  const lateMs = 40;
  let resolveAck;
  const gate = new Promise((r) => { resolveAck = r; });
  const { del, rosterDir, ctx } = mk({
    dispatchAckTimeoutMs: 10,
    handler: async (req) => { await gate; return { state: 'running', background: true, detached: true, childRunId: req.childRunId }; },
  });
  const p = del.execute({ action: 'run', task: '晚 ack', cwd: os.tmpdir() }, ctx);
  setTimeout(() => resolveAck(undefined), lateMs);
  const out = await p;
  assert.equal(out.reason, 'dispatch_unconfirmed', '超时已定，晚到的 ack 不回改结果');
  assert.equal(out.ok, false);
  assert.equal(readRecord(rosterDir, out.runId).state, 'running', '晚到 ack 后子仍 running ⇒ delegate status 查得到（无幽灵 id）');
  assert.equal(del.isRunAlive({ runId: out.runId }), true, '晚到 ack ⇒ 仍视为活（不误判死）');
});

// ---------------------------------------------------------------------------
// 里程碑 2.4：isRunAlive 三态 ⇒ 别的父的活租约不被本地容量 sweep 误回收；明确拒绝的被清理
// ---------------------------------------------------------------------------
test('#1369-M2.4 sweep：别的父的活子（isRunAlive=undefined）保留、已知死（isRunAlive=false）被回收', async () => {
  const delegationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admission-sweep-'));
  const leaseDir = path.join(delegationDir, 'leases');
  const now = 1_000_000;
  // 直接在共享 leaseDir 里植两份租约：一份属「别的父」（本进程不认识），一份将被标已知死。
  assert.equal(acquire(leaseDir, { runId: 'sub-foreign', pid: 999_999, now, maxConcurrent: 2 }).ok, true);
  assert.equal(acquire(leaseDir, { runId: 'sub-dead', pid: 999_998, now, maxConcurrent: 2 }).ok, true);
  const del = createStationDelegation({
    parentRunId: PARENT, delegationDir, submitRunRequest: async () => ({ state: 'running', background: true, detached: true, childRunId: 'x' }),
    clock: () => now + 60_000, // 远超 30min 兜底之外也可；这里靠 isRunAlive 谓词优先判定
  });
  // 别的父的活子：本进程从没派过它 ⇒ isRunAlive=undefined（未知）⇒ sweep 不得回收（run-dead 只在 ===false）。
  assert.equal(del.isRunAlive({ runId: 'sub-foreign' }), undefined, '别的父的活子本进程未知 ⇒ undefined');
  // 明确拒绝/终态过的子：标已知死 ⇒ isRunAlive=false ⇒ sweep 按 run-dead 回收。
  del.markChildTerminal('sub-dead');
  assert.equal(del.isRunAlive({ runId: 'sub-dead' }), false, '已知死 ⇒ false');
  const swept = sweep(leaseDir, { now: now + 60_000, maxConcurrent: 2, isRunAlive: del.isRunAlive });
  const sweptIds = swept.swept.map((s) => s.runId);
  assert.ok(sweptIds.includes('sub-dead'), '已知死的租约被回收');
  assert.ok(!sweptIds.includes('sub-foreign'), '别的父的活租约**不被**本地容量 sweep 误回收（三态核心修复）');
});

// ---------------------------------------------------------------------------
// issue #1373：未知租约的**超龄兑底** —— 旧残留/崩溃/权限 bug 留下的未知租约不得永久占满配额。
// 阈值 UNKNOWN_LEASE_MAX_AGE_MS = 300_000（子最大 deadline 240s + 60s 余量）：超龄的未知租约判死，
// 未超龄继续保守保留（M2.4 口径不变）；detachedLive 的活子即使租约超龄也不得被回收。
// ---------------------------------------------------------------------------
test('#1373 导出常量 UNKNOWN_LEASE_MAX_AGE_MS === 300_000（子最大 deadline 240s + 60s 余量）', () => {
  assert.equal(UNKNOWN_LEASE_MAX_AGE_MS, 300_000);
});

test('#1373 未知租约超龄（age = 阈值+1ms）⇒ isRunAlive=false、sweep 确实回收该槽', () => {
  const delegationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-lease-'));
  const leaseDir = path.join(delegationDir, 'leases');
  const now = 2_000_000;
  // 盘上已有两份租约（模拟旧 worker 留下的残留）：一份超龄（age = 阈值 + 1ms），一份未超龄。
  assert.equal(acquire(leaseDir, { runId: 'sub-stale-orphan', pid: 999_999, now: now - UNKNOWN_LEASE_MAX_AGE_MS - 1, maxConcurrent: 2 }).ok, true);
  assert.equal(acquire(leaseDir, { runId: 'sub-fresh-other-parent', pid: 999_998, now: now - (UNKNOWN_LEASE_MAX_AGE_MS - 1), maxConcurrent: 2 }).ok, true);
  const del = createStationDelegation({
    parentRunId: PARENT, delegationDir, submitRunRequest: async () => { throw new Error('不该被派子'); },
    clock: () => now,
  });
  // 超龄未知租约 ⇒ 判死（旧行为：永远 undefined ⇒ 永久占额，真机必须手工删 lease）。
  assert.equal(del.isRunAlive({ runId: 'sub-stale-orphan' }), false, '未知且 age > 300_000 ⇒ false（可回收）');
  const swept = sweep(leaseDir, { now, maxConcurrent: 2, isRunAlive: del.isRunAlive });
  const sweptIds = swept.swept.map((s) => s.runId);
  assert.ok(sweptIds.includes('sub-stale-orphan'), '超龄未知租约被 sweep 回收');
  assert.ok(!sweptIds.includes('sub-fresh-other-parent'), '未超龄的未知租约不被回收');
  assert.equal(fs.existsSync(path.join(leaseDir, 'slot-0.lock')), false, '被收槽位已从盘上删除');
  assert.ok(fs.existsSync(path.join(leaseDir, 'slot-1.lock')), '未超龄槽位仍在盘上');
});

test('#1373 未知租约恰好等于阈值（age = 阈值）⇒ 严格大于才回收，等号仍 undefined', () => {
  const delegationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-lease-'));
  const leaseDir = path.join(delegationDir, 'leases');
  const now = 2_500_000;
  assert.equal(acquire(leaseDir, { runId: 'sub-edge-lease', pid: 999_996, now: now - UNKNOWN_LEASE_MAX_AGE_MS, maxConcurrent: 2 }).ok, true);
  const del = createStationDelegation({
    parentRunId: PARENT, delegationDir, submitRunRequest: async () => { throw new Error('不该被派子'); },
    clock: () => now,
  });
  assert.equal(del.isRunAlive({ runId: 'sub-edge-lease' }), undefined, 'age === 300_000 不满足 > ⇒ undefined');
  const swept = sweep(leaseDir, { now, maxConcurrent: 2, isRunAlive: del.isRunAlive });
  assert.deepEqual(swept.swept.map((s) => s.runId), [], '等号不回收');
});

test('#1373 未知租约未超龄（age = 阈值-1ms）⇒ isRunAlive=undefined、sweep 不回收', () => {
  const delegationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-lease-'));
  const leaseDir = path.join(delegationDir, 'leases');
  const now = 3_000_000;
  assert.equal(acquire(leaseDir, { runId: 'sub-young-other-parent', pid: 999_997, now: now - (UNKNOWN_LEASE_MAX_AGE_MS - 1), maxConcurrent: 2 }).ok, true);
  const del = createStationDelegation({
    parentRunId: PARENT, delegationDir, submitRunRequest: async () => { throw new Error('不该被派子'); },
    clock: () => now,
  });
  assert.equal(del.isRunAlive({ runId: 'sub-young-other-parent' }), undefined, '未知且 age < 300_000 ⇒ undefined（保守保留，M2.4 口径不变）');
  const swept = sweep(leaseDir, { now, maxConcurrent: 2, isRunAlive: del.isRunAlive });
  assert.deepEqual(swept.swept.map((s) => s.runId), [], '未超龄未知租约不被回收');
  assert.ok(fs.existsSync(path.join(leaseDir, 'slot-0.lock')), '槽位仍在盘上');
});

test('#1373 已知活（detachedLive）即使租约超龄 ⇒ isRunAlive=true、sweep 不回收（活就是活）', async () => {
  // 真链路形状：后台派发成功 ⇒ 子进 detachedLive；派发后把时钟拨过阈值，使盘上租约确实超龄。
  let clockNow = 4_000_000;
  const { del, leaseDir } = mk({ clock: () => clockNow });
  const ctx = buildDelegateContext({ runId: PARENT }, PARENT);
  const out = await del.execute({ action: 'run', task: '活着但租约超龄的后台子', cwd: os.tmpdir() }, ctx);
  assert.equal(out.ok, true, '派发成功（精确 detached ack）');
  assert.ok(list(leaseDir, { maxConcurrent: 2 }).leases.some((l) => l.runId === out.runId), '盘上确有该子的租约');
  clockNow += UNKNOWN_LEASE_MAX_AGE_MS + 1_000; // 断言时租约年龄已超过阈值
  assert.equal(del.isRunAlive({ runId: out.runId }), true, 'detachedLive 优先于盘上年龄 ⇒ 活就是活');
  const swept = sweep(leaseDir, { now: clockNow, maxConcurrent: 2, isRunAlive: del.isRunAlive });
  assert.ok(!swept.swept.map((s) => s.runId).includes(out.runId), '活子的超龄租约**不得**被 sweep 回收');
  assert.ok(fs.existsSync(path.join(leaseDir, 'slot-0.lock')), '它的槽位仍在盘上');
});

test('#1373 盘上无该 runId 的槽位 / 槽位 JSON 损坏 / `.tmp-*` 残留 ⇒ 一律保守 undefined（不抛）', () => {
  const delegationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corrupt-lease-'));
  const leaseDir = path.join(delegationDir, 'leases');
  fs.mkdirSync(leaseDir, { recursive: true });
  // 损坏的槽位内容（runId 匹配但 JSON 解析不了）与 `.tmp-*` 残留（名字带匹配 runId 的完整 JSON）。
  fs.writeFileSync(path.join(leaseDir, 'slot-0.lock'), '{not-json');
  fs.writeFileSync(path.join(leaseDir, 'slot-1.lock.tmp-4242-1-abc'), JSON.stringify({ runId: 'sub-in-temp', acquiredAt: 0, slot: 1 }));
  const del = createStationDelegation({
    parentRunId: PARENT, delegationDir, submitRunRequest: async () => { throw new Error('不该被派子'); },
    clock: () => 10_000_000,
  });
  assert.equal(del.isRunAlive({ runId: 'sub-no-such-slot' }), undefined, '目录里没有该 runId 的槽位 ⇒ undefined');
  assert.equal(del.isRunAlive({ runId: 'sub-unknown-anyway' }), undefined, '槽位 JSON 损坏 ⇒ 保守 undefined（不抛）');
  assert.equal(del.isRunAlive({ runId: 'sub-in-temp' }), undefined, '`.tmp-*` 残留不是槽位 ⇒ 忽略（即使 runId 匹配且超龄）');
  // 目录根本不存在（新 FDE 首次派子前）也不得抛。
  const missingDir = path.join(delegationDir, 'never-created', 'leases');
  const del2 = createStationDelegation({
    parentRunId: PARENT, delegationDir: path.join(delegationDir, 'never-created'), submitRunRequest: async () => ({ state: 'running', background: true, detached: true, childRunId: 'x' }),
    clock: () => 10_000_000,
  });
  assert.equal(del2.isRunAlive({ runId: 'sub-anything' }), undefined, `租约目录不存在（${missingDir}）⇒ undefined（不抛）`);
});

// ---------------------------------------------------------------------------
// issue #1375（PR #1374 复评 P3）：槽位里的 `acquiredAt` 是**非有限数字**（JSON 字面量 `-1e400` /
// `1e400` 经 `JSON.parse` 得到 `-Infinity` / `+Infinity`，typeof 仍是 `number`）时，不得拿它算年龄：
// `-Infinity` 会被算成 `clock() - (-Infinity) = +Infinity > 300_000` ⇒ 一个时间戳不可信的租约被误判
// 超龄判死并回收。与上游口径一致（capacity `cleanLease`/`parseHolder` 拒绝非有限 `acquiredAt`）：
// 不可信 ≠ 超龄，保守忽略（undefined ⇒ fail-safe 保留）。
// ---------------------------------------------------------------------------
test('#1375 槽位 acquiredAt 非有限（-Infinity / +Infinity）⇒ 不参与超龄判定：isRunAlive=undefined、sweep 不回收', () => {
  const delegationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nonfinite-lease-'));
  const leaseDir = path.join(delegationDir, 'leases');
  fs.mkdirSync(leaseDir, { recursive: true });
  // 手工写合法槽位文件（名字/slot 字段合法，能过 capacity 的 slot 形状），但时间戳是非有限值。
  fs.writeFileSync(path.join(leaseDir, 'slot-0.lock'), '{"runId":"sub-neg-inf","acquiredAt":-1e400,"pid":1,"slot":0}');
  fs.writeFileSync(path.join(leaseDir, 'slot-1.lock'), '{"runId":"sub-pos-inf","acquiredAt":1e400,"pid":2,"slot":1}');
  assert.equal(JSON.parse(fs.readFileSync(path.join(leaseDir, 'slot-0.lock'), 'utf8')).acquiredAt, Number.NEGATIVE_INFINITY, '夹具自检：JSON.parse(-1e400) 确实是 -Infinity（不是解析失败）');
  assert.equal(JSON.parse(fs.readFileSync(path.join(leaseDir, 'slot-1.lock'), 'utf8')).acquiredAt, Number.POSITIVE_INFINITY, '夹具自检：JSON.parse(1e400) 确实是 +Infinity');
  const del = createStationDelegation({
    parentRunId: PARENT, delegationDir, submitRunRequest: async () => { throw new Error('不该被派子'); },
    clock: () => 10_000_000,
  });
  // 旧实现：-Infinity 分支会被算成超龄 ⇒ false（误判死）；修复后：非有限一律保守忽略 ⇒ undefined。
  assert.equal(del.isRunAlive({ runId: 'sub-neg-inf' }), undefined, 'acquiredAt=-Infinity ⇒ 非有限 ⇒ undefined（旧实现误判 false ⇒ 活租约被误收）');
  assert.equal(del.isRunAlive({ runId: 'sub-pos-inf' }), undefined, 'acquiredAt=+Infinity ⇒ 非有限 ⇒ undefined（保守忽略，与损坏/半写同族）');
  const swept = sweep(leaseDir, { now: 10_000_000, maxConcurrent: 2, isRunAlive: del.isRunAlive });
  assert.deepEqual(swept.swept.map((s) => s.runId), [], '非有限时间戳的槽位不被 sweep 回收（两格都保留）');
  assert.ok(fs.existsSync(path.join(leaseDir, 'slot-0.lock')), 'slot-0 仍在盘上（不被误收）');
  assert.ok(fs.existsSync(path.join(leaseDir, 'slot-1.lock')), 'slot-1 仍在盘上（不被误收）');
});

// ---------------------------------------------------------------------------
// issue #1375（PR #1374 复评 P3）：同一谓词被上游 `roster.reconcile` 复用的链路直接驱动（旧测试只覆盖
// 本地容量 sweep 一条消费方）：超龄未知的 running 名册记录 ⇒ `interrupted`（自愈）；未超龄未知 ⇒
// `unverified` 且记录不动（fail-safe）。
// ---------------------------------------------------------------------------
test('#1375 roster.reconcile：超龄未知的 running 记录被标 interrupted，未超龄的进 unverified 且不动', () => {
  const delegationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-lease-'));
  const rosterDir = path.join(delegationDir, 'roster', PARENT);
  const leaseDir = path.join(delegationDir, 'leases');
  fs.mkdirSync(rosterDir, { recursive: true });
  const now = 5_000_000;
  // 两条 running 名册记录（合法 RosterRecord 形状：文件名身份===runId、state 在 7 值内、updatedAt 有限）。
  for (const runId of ['sub-aged-roster', 'sub-fresh-roster']) {
    fs.writeFileSync(path.join(rosterDir, `${runId}.json`), JSON.stringify({
      runId, parentRunId: PARENT, state: 'running', createdAt: now - 400_000, updatedAt: now - 400_000,
    }));
  }
  // 盘上配套两份租约：一份超龄（age = 阈值+1ms），一份未超龄（age = 阈值-1ms）——reconcile 经 del.isRunAlive
  // 读的就是这些槽位文件的 acquiredAt。
  assert.equal(acquire(leaseDir, { runId: 'sub-aged-roster', pid: 999_995, now: now - UNKNOWN_LEASE_MAX_AGE_MS - 1, maxConcurrent: 2 }).ok, true);
  assert.equal(acquire(leaseDir, { runId: 'sub-fresh-roster', pid: 999_994, now: now - (UNKNOWN_LEASE_MAX_AGE_MS - 1), maxConcurrent: 2 }).ok, true);
  const del = createStationDelegation({
    parentRunId: PARENT, delegationDir, submitRunRequest: async () => { throw new Error('不该被派子'); },
    clock: () => now,
  });
  const out = reconcile(rosterDir, { isRunAlive: del.isRunAlive, now });
  // 超龄未知 ⇒ 谓词答 false ⇒ reconcile 走 interrupted 支（自愈方向；读侧读 DB，名册只是展示面）。
  assert.ok(out.interrupted.some((r) => r.runId === 'sub-aged-roster'), `超龄未知的 running 记录进 interrupted（实际 ${JSON.stringify(out.interrupted.map((r) => r.runId))}）`);
  assert.equal(readRecord(rosterDir, 'sub-aged-roster').state, 'interrupted', '盘上名册被改写为 interrupted');
  // 未超龄未知 ⇒ 谓词答 undefined（非布尔）⇒ unverified 桶，记录不动（fail-safe，不许判死）。
  assert.ok(out.unverified.some((r) => r.runId === 'sub-fresh-roster'), `未超龄未知的 running 记录进 unverified（实际 ${JSON.stringify(out.unverified.map((r) => r.runId))}）`);
  assert.equal(readRecord(rosterDir, 'sub-fresh-roster').state, 'running', '未超龄记录**不被改动**（仍 running）');
  assert.ok(!out.interrupted.some((r) => r.runId === 'sub-fresh-roster'), '未超龄记录不得被误标 interrupted');
});
