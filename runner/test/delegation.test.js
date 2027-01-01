// issue #1301（M1）——宿主侧 `delegate` 的**远程薄壳**判据。
//
// 子 run 不再在同进程里跑（不再有 runToolLoopImpl / spawnSession / finishSession / makeChildStore /
// childTools）：`runChild` 只做一件事——把「跑一个子 run」转成一条**可中止、有界超时**的 IPC
// （`submitRunRequest`），并把回包/抛错**归一成子的结局**。名册 / 租约 / 账本路径逻辑保留（`createDelegateTool`
// 引擎侧不改），但「引擎那一发」整条没了 ⇒ 注入点从 `runToolLoopImpl` 换成 `submitRunRequest`，红格要红的
// 正是「runChild 的请求形状 + 归一 + 名册回写」这三层。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createStationDelegation, mergeUsage, normalizeChildTermination, terminationReasonOf,
  createLivenessThrottle, isProcessAlive, CHILD_SYSTEM_PROMPT, DELEGATE_REASON_NORMALIZATIONS,
  CHILD_ROUNDS_UNBOUNDED, STATION_OK_BUT_ENGINE_FAILED, withLedgerMirror,
  DEFAULT_CHILD_DEADLINE_MS, INTERRUPTED_CHILD_HINT, withInterruptedChildHint,
  BACKGROUND_DESCRIPTION_FROM, BACKGROUND_DESCRIPTION_TO,
} from '../lib/delegation.js';
import { DELEGATE_DEFINITION } from 'erix-agent/tools';
import {
  isDelegateEnabled, parseDelegateMax, parseDelegateChildTimeoutMs,
} from '../lib/config.js';
import { buildDelegateContext, wireDetachedSeedSink, testSetDetachedSeedSink } from '../worker.js';
import { MSG } from '../lib/ipc.js';

const RUNNER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_SRC = fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8');

const PARENT = 'parent-run-0001';

function tmpDelegation() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'deleg-'));
}

/** 记录 submitRunRequest 的调用并返回可控结果；返回值/抛错由每个用例决定。 */
function stubSubmit(handler) {
  const calls = [];
  const submitRunRequest = async (req) => {
    calls.push(req);
    return handler(req);
  };
  return { calls, submitRunRequest };
}

function mk(overrides = {}) {
  const delegationDir = tmpDelegation();
  const { calls, submitRunRequest } = stubSubmit(overrides.handler ?? (async (req) => req?.background === true
    // issue #1369 M1：后台派发 agentd 先回**精确 detached ack**（不是终态）；默认 handler 按真实链路给 ack。
    ? { state: 'running', background: true, detached: true, childRunId: req.childRunId }
    : { text: 'ok', termination: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, rounds: 1 }));
  const logs = [];
  const del = createStationDelegation({
    parentRunId: PARENT,
    parentCwd: overrides.parentCwd ?? os.tmpdir(),
    delegationDir,
    childDeadlineMs: overrides.childDeadlineMs,
    maxConcurrent: overrides.maxConcurrent,
    parentSignal: overrides.parentSignal,
    submitRunRequest,
    // issue #1303 T9：可选注入取消口子（不传 ⇒ 不接线，库对外来 runId 仍答 not_owned）。
    ...(overrides.submitCancelRequest ? { submitCancelRequest: overrides.submitCancelRequest } : {}),
    // issue #1304 M3 T11a：可选注入控制面口子（不传 ⇒ 非-run 的五个 action 回落上游 executeTool）。
    ...(overrides.submitControlRequest ? { submitControlRequest: overrides.submitControlRequest } : {}),
    clock: overrides.clock ?? (() => Date.now()),
    logger: (lvl, msg, fields) => logs.push({ lvl, msg, ...fields }),
  });
  return { del, calls, logs, delegationDir };
}

// ---------------------------------------------------------------------------
// 构造前置条件：三个必填项缺一个都响亮拒绝（#1301 的注入面边界）
// ---------------------------------------------------------------------------
test('R1 createStationDelegation：缺 submitRunRequest ⇒ TypeError（远程子 run 的唯一注入点）', () => {
  assert.throws(() => createStationDelegation({ parentRunId: PARENT, delegationDir: '/tmp/d' }),
    /submitRunRequest 必须是函数/);
});
test('R1b 缺 parentRunId ⇒ TypeError', () => {
  assert.throws(() => createStationDelegation({ delegationDir: '/tmp/d', submitRunRequest: async () => ({}) }),
    /parentRunId/);
});
test('R1c 缺 delegationDir ⇒ TypeError', () => {
  assert.throws(() => createStationDelegation({ parentRunId: PARENT, submitRunRequest: async () => ({}) }),
    /delegationDir/);
});

// ---------------------------------------------------------------------------
// runChild：请求形状 + 预算钳位
// ---------------------------------------------------------------------------
test('R2 runChild 的请求形状：childRunId=子 runId、task、cwd 解析、deadlineMs、带 signal', async () => {
  const { del, calls } = mk({ handler: async () => ({ text: 'done', termination: 'end_turn' }) });
  const out = await del.runChild({ runId: 'sub-abc', task: '数文件', cwd: '/etc/hosts/../' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].childRunId, 'sub-abc', 'childRunId 用的是引擎给的子 runId（幂等键）');
  assert.equal(calls[0].task, '数文件');
  assert.ok(path.isAbsolute(calls[0].cwd) && calls[0].cwd.endsWith('etc'), 'cwd 走 resolve（越界由 agentd realpath 校验）');
  assert.ok(calls[0].signal instanceof AbortSignal, '必须带可中止的 signal');
  assert.equal(out.text, 'done');
});

test('R3 预算只能缩短不能延长且取整：>配置取配置、<配置取自身、小数下取整、0/NaN 走配置', async () => {
  const cases = [
    { req: 5000, cfg: 1000, want: 1000 },
    { req: 200, cfg: 1000, want: 200 },
    { req: 200.7, cfg: 1000, want: 200 },
    { req: 0, cfg: 1000, want: 1000 },
    { req: NaN, cfg: 1000, want: 1000 },
  ];
  for (const c of cases) {
    const { del, calls } = mk({ childDeadlineMs: c.cfg });
    await del.runChild({ runId: 'sub-x', task: 't', deadlineMs: c.req });
    assert.equal(calls[0].deadlineMs, c.want, `req=${c.req} cfg=${c.cfg} 应钳到 ${c.want}`);
  }
  // 缺省预算 = 导出的配置常量
  const { del, calls } = mk();
  await del.runChild({ runId: 'sub-y', task: 't' });
  assert.equal(calls[0].deadlineMs, DEFAULT_CHILD_DEADLINE_MS);
});

// ---------------------------------------------------------------------------
// runChild：终态归一（正常 / abort / 超时 / 失败），绝不上抛
// ---------------------------------------------------------------------------
test('R4 正常收尾：end_turn 透传，text/usage/rounds 原样带回', async () => {
  const { del } = mk({ handler: async () => ({ text: '结果', termination: { reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 7 }, rounds: 3 }) });
  const out = await del.runChild({ runId: 'sub-1', task: 't' });
  assert.equal(out.termination, 'end_turn');
  assert.equal(out.text, '结果');
  assert.deepEqual(out.usage, { input_tokens: 5, output_tokens: 7 });
  assert.equal(out.rounds, 3);
});

test('R4b no_tool / continuation_exhausted ⇒ 归一 end_turn（名册要落 completed）', async () => {
  for (const r of STATION_OK_BUT_ENGINE_FAILED) {
    const { del } = mk({ handler: async () => ({ text: 't', termination: { reason: r } }) });
    const out = await del.runChild({ runId: 'sub-1', task: 'x' });
    assert.equal(out.termination, 'end_turn', `${r} 应归一为 end_turn`);
  }
});

test('R5 父取消优先：父 signal 已 abort ⇒ aborted（即便 submitRunRequest 抛 AbortError）', async () => {
  const parentSignal = AbortSignal.abort();
  const { del } = mk({
    parentSignal,
    handler: async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); },
  });
  const out = await del.runChild({ runId: 'sub-1', task: 'x' });
  assert.equal(out.termination, 'aborted');
  // issue #1302 T7.2：这里以前是 `''`。父被停时子可能在另一个 worker 里已经改了半个仓库，
  // 空串 = 什口不说；现在给的是与工具描述同一份的核对提示（收紧，不是放松）。
  assert.equal(out.text, INTERRUPTED_CHILD_HINT, 'aborted 的结局文本必须带「先 `git status` 核对」提示');
  assert.match(out.text, /git status/);
});

test('R5b request.signal abort 也算父取消 ⇒ aborted', async () => {
  const { del } = mk({ handler: async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); } });
  const out = await del.runChild({ runId: 'sub-1', task: 'x', signal: AbortSignal.abort() });
  assert.equal(out.termination, 'aborted');
});

// ---------------------------------------------------------------------------
// issue #1302 T7.2：中断后的「先 `git status` 核对」提示（两处注入同一个常量）
// ---------------------------------------------------------------------------

test('#1302 T7.2 子被 abort/timeout ⇒ 结局文本带核对提示；子自己报错（failed）不追加', async () => {
  const timeout = await mk({ handler: async () => { throw Object.assign(new Error('ipc timeout'), { code: 'ipc_timeout' }); } })
    .del.runChild({ runId: 'sub-t', task: 'x' });
  assert.equal(timeout.termination, 'timeout');
  assert.equal(timeout.text, INTERRUPTED_CHILD_HINT, 'timeout 同样「现场不明」⇒ 同样要提醒');

  const failed = await mk({ handler: async () => { throw new Error('child exploded'); } })
    .del.runChild({ runId: 'sub-f', task: 'x' });
  assert.equal(failed.termination, 'failed');
  assert.equal(failed.text, '', 'failed 不是「现场不明」：拿错误信息就能判，不得插一句无关提醒');
});

test('#1302 S2 resolved 的 aborted/timeout（agentd 把中止当 ok:true 回包）也必须带核对提示', async () => {
  // 旧实现只在 catch 分支加了提示，而**真正常见的那一条**是子正常回包、termination=aborted
  //（`runner/agentd.js:2087-2092`）⇒ 成功分支直接 `text: res.text`，模型拿到一句「我被打断了」
  // 却不知道现场可能脏了。`end_turn` 不追加（R4 钉住）。
  const aborted = await mk({ handler: async () => ({ text: '我已经改了两个文件', termination: { reason: 'aborted' } }) })
    .del.runChild({ runId: 'sub-a', task: 'x' });
  assert.equal(aborted.termination, 'aborted');
  assert.ok(aborted.text.startsWith('我已经改了两个文件'), '子自己的正文不得被覆盖');
  assert.match(aborted.text, /git status/);
  assert.equal(aborted.text.split(INTERRUPTED_CHILD_HINT).length - 1, 1, '提示只贴一遍');

  const timeout = await mk({ handler: async () => ({ text: '', termination: { reason: 'timeout' } }) })
    .del.runChild({ runId: 'sub-b', task: 'x' });
  assert.equal(timeout.termination, 'timeout');
  assert.equal(timeout.text, INTERRUPTED_CHILD_HINT, '空正文 ⇒ 提示就是正文');

  // 幂等：子自己回包已经带了这句（上一轮提示被当作正文带回）⇒ 不得累第二遍
  const twice = await mk({ handler: async () => ({ text: `前置说明\n\n${INTERRUPTED_CHILD_HINT}`, termination: { reason: 'aborted' } }) })
    .del.runChild({ runId: 'sub-c', task: 'x' });
  assert.equal(twice.text.split(INTERRUPTED_CHILD_HINT).length - 1, 1, '已有提示时不重复追加');

  // 被拒分支（旧路径）仍带——两条路径共用同一个常量
  const rejected = await mk({ handler: async () => { throw Object.assign(new Error('ipc timeout'), { code: 'ipc_timeout' }); } })
    .del.runChild({ runId: 'sub-d', task: 'x' });
  assert.equal(rejected.text, INTERRUPTED_CHILD_HINT);
});

test('#1302 T7.2 工具描述也带同一份提示（resume 时「要不要重发」就发生在模型读到它的那一刻）', () => {
  const { del } = mk();
  assert.ok(del.definition.description.includes(INTERRUPTED_CHILD_HINT),
    '描述里必须有提示：引擎合成的 interrupted 正文是上游硬编码的，本站只能在这里补');
  assert.match(del.definition.description, /git status/);
  // issue #261227-08（用户拍板：子 agent 只能是后台的）：模型面**不再有 `background` 参数**，
  // 描述里那句「可选后台」也换成只讲后台（撤掉实现就会红：把 background 放回 schema / 把描述改回
  // `run (optionally in background)`，下面两条分别红）。
  assert.ok(!del.definition.description.includes('run (optionally in background)'),
    '#261227-08：描述不得再说「可选后台」，否则模型会以为自己还能选前台');
  assert.ok(del.definition.description.includes(BACKGROUND_DESCRIPTION_TO),
    `描述必须写定后台唯一形态（${BACKGROUND_DESCRIPTION_TO}）`);
  assert.ok(!('background' in (del.definition.inputSchema.properties ?? {})),
    '#261227-08：inputSchema.properties 不得再向模型暴露 background');
  // 其余参数仍在（防止“把整个 properties 都删了”这种假绿灯）。
  for (const key of ['action', 'task', 'cwd', 'model', 'deadlineMs', 'runId', 'limit']) {
    assert.ok(key in (del.definition.inputSchema.properties ?? {}), `${key} 必须还在 schema 里`);
  }
  assert.deepEqual(del.definition.inputSchema.required, ['action'], 'required 不受影响');
  assert.ok(withInterruptedChildHint(del.definition.description) === del.definition.description,
    '描述已经过 withInterruptedChildHint（幂等：再套一次不变）');
});

test('#1302 T7.2 提示幂等：重建定义不得在模型上下文里累第二遍', () => {
  const once = withInterruptedChildHint('Run a subtask.');
  assert.equal(withInterruptedChildHint(once), once);
  assert.equal(withInterruptedChildHint(''), INTERRUPTED_CHILD_HINT);
  assert.equal(withInterruptedChildHint(undefined), INTERRUPTED_CHILD_HINT);
  assert.ok(once.startsWith('Run a subtask.'), '已有描述不得被改写，只能追加');
});

test('#1302 T7.2 两处口径同源：worker.js 的 replayPolicy 注释段指名同一个常量（防漂）', () => {
  assert.match(WORKER_SRC, /INTERRUPTED_CHILD_HINT/,
    'worker.js 里那段「不重放」的口径注释必须指向 `delegation.js#INTERRUPTED_CHILD_HINT`，否则将来改文案只改一处');
});

test('R6 有界超时：ipc_timeout（无父取消）⇒ timeout', async () => {
  const { del } = mk({ handler: async () => { throw Object.assign(new Error('ipc timeout'), { code: 'ipc_timeout' }); } });
  const out = await del.runChild({ runId: 'sub-1', task: 'x' });
  assert.equal(out.termination, 'timeout');
});

test('R7 其它抛错 ⇒ failed（子失败不打死父：仍返回、不上抛）', async () => {
  const { del, logs } = mk({ handler: async () => { throw new Error('boom'); } });
  const out = await del.runChild({ runId: 'sub-1', task: 'x' });
  assert.equal(out.termination, 'failed');
  assert.match(out.error, /boom/);
  assert.ok(logs.some((l) => l.lvl === 'warn' && l.msg.includes('delegate child finished')), '失败要落一行 warn 日志');
});

// ---------------------------------------------------------------------------
// 名册回写：远程回包仍穿过 createDelegateTool 的名册（引擎侧未改）
// ---------------------------------------------------------------------------
test('R8 名册：delegate action=run ⇒ 名册先落 running，终态行由 agentd recordChildTerminal 写（#261227-08：已无前台等待路径）', async () => {
  const { del } = mk({ handler: async () => ({ text: '结论', termination: { reason: 'end_turn' }, rounds: 2 }) });
  const ctx = buildDelegateContext({ runId: PARENT }, PARENT);
  await del.execute({ action: 'run', task: '干一件事', cwd: os.tmpdir() }, ctx);
  const files = fs.readdirSync(del.rosterDir);
  assert.equal(files.length, 1, `名册目录应恰有一行（实得：${files.join(',')}）`);
  const row = JSON.parse(fs.readFileSync(path.join(del.rosterDir, files[0]), 'utf8'));
  // #261227-08 之前这条判的是 `completed`（前台等待路径：库的 finishRun 在子 promise  resolve 时写终态）。
  // 现在 execute 强制 background ⇒ 库走 detachedBackground 分支，**不挂终态**；终态写入已整体迁到
  // agentd 的 `recordChildTerminal`（钉在 runner/test/agentd-subagent-lifecycle.test.js 的 T9-RECORD-OK）。
  assert.equal(row.state, 'running', 'detached 后台子：名册在父侧停在 running，终态归 agentd');
  assert.equal(row.parentRunId, PARENT);
});

test('R9 入参收口：model 非空⇒拒且不调 submitRunRequest；background 已从模型面摸掉但 execute 强制 true（#261227-08）', async () => {
  const { del, calls } = mk();
  // model 非空仍在**调 executeTool 之前**响亮拒绝（runChild 没有 model 字段，静默忽略不可接受）。
  const mdl = await del.execute({ action: 'run', task: 'x', background: true, model: 'gpt' }, {});
  assert.equal(mdl.ok, false);
  assert.equal(mdl.reason, 'child_model_not_supported');
  assert.equal(calls.length, 0, 'model 拒绝发生在 submitRunRequest 之前');
  assert.ok(!('background' in (del.definition.inputSchema.properties ?? {})),
    '#261227-08：definition 不再向模型暴露 background');
  assert.ok(!del.definition.description.includes('当前不支持：后台'), '描述不应再带旧的“后台不支持”文案');
  // 强制后台：模型即使传 `background:false` 也走 detached（拿不到正文，只拿句柄）。
  const forced = await del.execute({ action: 'run', task: 'y', background: false }, buildDelegateContext({ runId: PARENT }, PARENT));
  assert.equal(forced.ok, true);
  assert.equal(forced.detached, true, 'background:false 也被强制成 detached');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].background, true, '传给 submitRunRequest 的 background 被强制为 true');
});

test('#261227-08 强制后台的三个边界：漏传也走 detached / 不 mutate 调用方 input / 不污染引擎定义', async () => {
  // ① 漏传（模型按新 schema 根本不填）⇒ 同样 detached
  const { del, calls } = mk();
  const ctx = buildDelegateContext({ runId: PARENT }, PARENT);
  const input = { action: 'run', task: '没有 background 这个键', cwd: os.tmpdir() };
  const out = await del.execute(input, ctx);
  assert.equal(out.detached, true, '漏传 background ⇒ 仍是后台 detached');
  assert.equal(calls[0].background, true);
  assert.ok(!('background' in input), '⨅ 不得原地改调用方的 input（直接 input.background=true 就在这里红）');
  // ② 引擎对象不被污染：本站删了模型面的 background，但 `DELEGATE_DEFINITION` 本身得保持原样
  //   （它是模块级共享常量；直接 delete 会在其他使用者身上生效）。
  assert.ok('background' in (DELEGATE_DEFINITION.inputSchema.properties ?? {}),
    '引擎 definition 的 background 仍在（本站只改了克隆）');
  assert.ok(DELEGATE_DEFINITION.description.includes(BACKGROUND_DESCRIPTION_FROM),
    `引擎描述未被本站改写（且替换源串 ${BACKGROUND_DESCRIPTION_FROM} 仍是引擎原句，引擎改文案时这里先红）`);
  // 本站的定义与引擎的不是同一个对象（浅拷贝不够：properties 也得是新份）
  assert.notEqual(del.definition.inputSchema, DELEGATE_DEFINITION.inputSchema);
  assert.notEqual(del.definition.inputSchema.properties, DELEGATE_DEFINITION.inputSchema.properties);
});

// ---------------------------------------------------------------------------
// 纯逻辑：归一 / usage / 保活 / 存活 / 常量
// ---------------------------------------------------------------------------
test('R10 terminationReasonOf：对象取 reason、裸串、空串/缺字段 ⇒ undefined', () => {
  assert.equal(terminationReasonOf({ reason: 'end_turn' }), 'end_turn');
  assert.equal(terminationReasonOf('aborted'), 'aborted');
  assert.equal(terminationReasonOf(''), undefined);
  assert.equal(terminationReasonOf({}), undefined);
  assert.equal(terminationReasonOf(null), undefined);
});

test('R11 normalizeChildTermination：归一表逐条命中、其余原样透传、未知词不自造（含 constructor 陷阱）', () => {
  for (const [from, to] of Object.entries(DELEGATE_REASON_NORMALIZATIONS)) {
    assert.equal(normalizeChildTermination(from), to);
  }
  assert.equal(normalizeChildTermination('end_turn'), 'end_turn');
  assert.equal(normalizeChildTermination('max_rounds_cap'), 'max_rounds_cap');
  assert.equal(normalizeChildTermination('constructor'), 'constructor', '继承属性不能被当 reason 返回');
  assert.equal(normalizeChildTermination(undefined), undefined);
});

test('R12 mergeUsage：逐字段相加返回新对象，cache 字段仅在任一侧出现时才写', () => {
  const a = { input_tokens: 1, output_tokens: 2 };
  const b = { input_tokens: 3, output_tokens: 4 };
  assert.deepEqual(mergeUsage(a, b), { input_tokens: 4, output_tokens: 6 });
  assert.ok(!('cacheRead' in mergeUsage(a, b)), '两边都没有就不写假的 0');
  const merged = mergeUsage({ input_tokens: 1, output_tokens: 0, cacheRead: 5 }, { input_tokens: 0, output_tokens: 1 });
  assert.equal(merged.cacheRead, 5);
  assert.ok(!('cacheWrite' in merged));
});

test('R13 createLivenessThrottle：同 id 窗口内只回调一次、跨窗再来、观察者抛错不打死调用方', () => {
  let now = 0;
  let n = 0;
  const tick = createLivenessThrottle({ onEvent: () => { n += 1; throw new Error('observer boom'); }, intervalMs: 1000, clock: () => now });
  assert.equal(tick('c1'), true, '首次必发（即便观察者抛错也返回 true）');
  now = 500; assert.equal(tick('c1'), false);
  now = 1000; assert.equal(tick('c1'), true);
  assert.equal(n, 2);
});

test('R14 isProcessAlive：自身 pid 活、非法 pid 与不存在 ⇒ 死', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(2_147_483_647), false, '极大不存在 pid ⇒ ESRCH ⇒ 死');
});

test('R15 常量：子轮数无界哨兵、子系统提示非空且言明「没有 delegate」', () => {
  assert.ok(CHILD_ROUNDS_UNBOUNDED >= 1000);
  assert.match(CHILD_SYSTEM_PROMPT, /子 run/);
  assert.match(CHILD_SYSTEM_PROMPT, /没有[\s\S]*delegate/);
});

// ---------------------------------------------------------------------------
// withLedgerMirror：账本镜像旁路写盘（子 worker 写、读侧 #1304 改读 DB 前靠这份）
// ---------------------------------------------------------------------------
test('R16 withLedgerMirror：真 appendRound 先、镜像后；镜像抛错只走 onMirrorError、不破子账本', async () => {
  const order = [];
  const mirrored = [];
  const store = withLedgerMirror(
    { appendRound: async (key, rec) => { order.push(['db', key, rec]); return { ok: true }; } },
    { appendRound: (mirrorKey, rec) => { mirrored.push([mirrorKey, rec]); } },
    'sub-1',
  );
  await store.appendRound('sub-1', { seq: 1 });
  assert.equal(order[0][0], 'db', '真 store 先（DB 先）');
  assert.deepEqual(mirrored, [['sub-1', { seq: 1 }]], '镜像后写，带 mirrorKey');

  let mirrorErr = null;
  const s2 = withLedgerMirror(
    { appendRound: async () => ({ ok: true }) },
    { appendRound: () => { throw new Error('mirror disk full'); } },
    'sub-2',
    (e) => { mirrorErr = e; },
  );
  const r2 = await s2.appendRound('sub-2', { seq: 2 });
  assert.deepEqual(r2, { ok: true });
  assert.match(String(mirrorErr?.message ?? mirrorErr), /mirror disk full/);

  const s3 = withLedgerMirror(
    { appendRound: async () => { throw new Error('db down'); } },
    { appendRound: () => { throw new Error('mirror should not run'); } },
    'sub-3',
  );
  await assert.rejects(() => s3.appendRound('sub-3', { seq: 1 }), /db down/);
});

// ---------------------------------------------------------------------------
// 接线形状（源码级）：worker 用 session_kind 门控子 profile、用 IPC 提交子 run
// ---------------------------------------------------------------------------
test('R17 worker 接线形状：session_kind 门控 + submitRunRequest 走 ipcRequest', () => {
  assert.match(WORKER_SRC, /RUN_START[\s\S]{0,200}session_kind/, 'worker 读 RUN_START.session_kind');
  assert.match(WORKER_SRC, /msg\.session_kind === 'subagent'/, '子 profile 的唯一开关是 session_kind===subagent');
  assert.match(WORKER_SRC, /createStationDelegation\(\{[\s\S]*submitRunRequest:/, 'delegation 用 submitRunRequest 注入');
  assert.match(WORKER_SRC, /submitRunRequest:[\s\S]*ipcRequest\(/, 'submitRunRequest 落到 ipcRequest（可中止 + 有界超时）');
});

test('R18 config：isDelegateEnabled 默认开、显式非 1 关；parseDelegateMax/ChildTimeoutMs 钳位', () => {
  assert.equal(isDelegateEnabled(undefined), true);
  assert.equal(isDelegateEnabled(''), true);
  assert.equal(isDelegateEnabled('0'), false);
  assert.equal(isDelegateEnabled('1'), true);
  assert.equal(parseDelegateMax('3').value, 3);
  assert.deepEqual(parseDelegateMax('0'), { value: 1, clamped: true });
  assert.deepEqual(parseDelegateMax('999'), { value: 8, clamped: true });
  assert.equal(parseDelegateChildTimeoutMs('30000').value, 30000);
  assert.equal(parseDelegateChildTimeoutMs('1').clamped, true);
});

// ---------------------------------------------------------------------------
// issue #1303 T9：脱离式后台子（erix-agent 0.40.1 四端口）
// ---------------------------------------------------------------------------
test('T9-DETACHED background:true ⇒ execute 立刻返回 detached ack、submitRunRequest 带 background、名册停在 running', async () => {
  const { del, calls, delegationDir } = mk({ handler: async (req) => ({ state: 'running', background: true, detached: true, childRunId: req.childRunId }) });
  const ctx = buildDelegateContext({ runId: PARENT }, PARENT);
  // #261227-08：这个 `background:true` 现在是「写了也白写」（模型面已无此参数），写上只为保留 T9 的原始形状。
  const out = await del.execute({ action: 'run', task: '后台干一件事', cwd: os.tmpdir(), background: true }, ctx);
  // 库在 detachedBackground 下**不等** runChild 的返回，直接给 detached ack。
  assert.equal(out.ok, true);
  assert.equal(out.background, true, '回包标 background');
  assert.equal(out.detached, true, '回包标 detached（0.40.1 新形状）');
  assert.equal(out.state, 'running', '名册/回包 state=running');
  assert.ok(typeof out.runId === 'string' && out.runId.startsWith('sub-'), '返回子 runId');
  // submitRunRequest 被调、带了 background:true（⇒ agentd 会立即回 ack）。
  assert.equal(calls.length, 1);
  assert.equal(calls[0].background, true, 'runChild 把 background 透传给 submitRunRequest');
  assert.equal(calls[0].childRunId, out.runId);
  // 名册该子行停在 running（detached 不挂终态；终态等 agentd recordChildTerminal）。
  const files = fs.readdirSync(path.join(delegationDir, 'roster', PARENT));
  const row = JSON.parse(fs.readFileSync(path.join(delegationDir, 'roster', PARENT, files[0]), 'utf8'));
  assert.equal(row.state, 'running', 'detached 后台子的名册不写终态（running 留给宿主）');
});

test('T9-ISALIVE isRunAlive 三态：未派发=undefined、后台派发后=true、明确拒绝=false、不确定(ipc_closed)=true（不探 pid）', async () => {
  const { del } = mk({ handler: async (req) => ({ state: 'running', background: true, detached: true, childRunId: req.childRunId }) });
  const ctx = buildDelegateContext({ runId: PARENT }, PARENT);
  // issue #1369 M2.4：未派发（本进程从未派过，可能是别的父的活子）⇒ **undefined**（fail-safe 保留），
  // 不再是旧的 false（旧行为会把别的父的活租约当 run-dead 误回收）。
  assert.equal(del.isRunAlive({ runId: 'sub-never' }), undefined, '未派发 ⇒ undefined（未知⇒不回收）');
  const out = await del.execute({ action: 'run', task: 'x', cwd: os.tmpdir(), background: true }, ctx);
  assert.equal(del.isRunAlive({ runId: out.runId }), true, '后台子派发后 isRunAlive 应为真（本进程已派发生）');
  // 明确拒绝（非不确定 code）⇒ 出集并标已知死 ⇒ isRunAlive=false（可回收）。
  const { del: del2 } = mk({ handler: async () => { throw Object.assign(new Error('child capacity full'), { code: 'child_capacity_full' }); } });
  await del2.runChild({ runId: 'sub-boom', task: 'x', background: true });
  assert.equal(del2.isRunAlive({ runId: 'sub-boom' }), false, '后台子明确拒绝派发⇒不再谎报“活”（已知死）');
  // issue #1369 M2.1：不确定 code（ipc_closed ⇒ 子可能已 spawn）⇒ **保留** detachedLive⇒true（不判死）。
  const { del: del3 } = mk({ handler: async () => { throw Object.assign(new Error('ipc closed'), { code: 'ipc_closed' }); } });
  await del3.runChild({ runId: 'sub-maybe', task: 'x', background: true });
  assert.equal(del3.isRunAlive({ runId: 'sub-maybe' }), true, 'ipc_closed（不确定）⇒ 保留存活，不标死');
});

test('T9-CANCEL 不在 owned 的 runId 的 cancel ⇒ 转交 submitCancelRequest；成功展开、拒绝⇒cancel_failed、未接线⇒not_owned', async () => {
  // 成功：agentd 回了 aborted。
  const cancelCalls = [];
  const okDel = mk({ submitCancelRequest: async ({ childRunId }) => { cancelCalls.push(childRunId); return { ok: true, aborted: true }; } }).del;
  const ok = await okDel.execute({ action: 'cancel', runId: 'sub-c1' }, buildDelegateContext({ runId: PARENT }, PARENT));
  assert.equal(ok.ok, true, 'cancelChild 成功 ⇒ ok:true');
  assert.equal(ok.aborted, true);
  assert.equal(ok.runId, 'sub-c1');
  assert.deepEqual(cancelCalls, ['sub-c1'], '转交了正确的 childRunId');
  // 拒绝：submitCancelRequest 抛错 ⇒ 库归一 cancel_failed（不许谎称取消成功）。
  const badDel = mk({ submitCancelRequest: async () => { throw new Error('agentd said no'); } }).del;
  const bad = await badDel.execute({ action: 'cancel', runId: 'sub-c2' }, buildDelegateContext({ runId: PARENT }, PARENT));
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'cancel_failed', '抛错归一成 cancel_failed');
  assert.match(bad.error, /agentd said no/);
  // 未接线（没给 submitCancelRequest）⇒ 旧的 not_owned（逐字保持）。
  const unWired = mk().del;
  const no = await unWired.execute({ action: 'cancel', runId: 'sub-c3' }, buildDelegateContext({ runId: PARENT }, PARENT));
  assert.equal(no.ok, false);
  assert.equal(no.reason, 'not_owned', '没给取消口子时仍答 not_owned');
});

test('T9-WIRING worker.js：submitRunRequest 带 background/max_concurrent、submitCancelRequest 落 ipcRequest', () => {
  assert.match(WORKER_SRC, /submitRunRequest:[\s\S]*background[\s\S]*max_concurrent/, 'worker 把 background + max_concurrent 发给 agentd');
  assert.match(WORKER_SRC, /submitCancelRequest:[\s\S]*ipcRequest\(\s*MSG\.SUBAGENT_CANCEL_REQUEST/, 'worker 取消口子落到 ipcRequest(SUBAGENT_CANCEL_REQUEST)');
});

// ---------------------------------------------------------------------------
// issue #1304 M3 T11a：接了 submitControlRequest ⇒ 非-run 的五个 action 走 DB、不碰上游名册；run 仍走上游。
// ---------------------------------------------------------------------------
test('T11a 接了口子：list/status/result/tail/cancel 全部转交 submitControlRequest，结果直接透传', async () => {
  const ctrlCalls = [];
  const marker = { ok: true, sentinel: 'FROM-DB' };
  const { del } = mk({ submitControlRequest: async (req) => { ctrlCalls.push(req); return marker; } });
  const ctx = buildDelegateContext({ runId: PARENT }, PARENT);
  for (const action of ['list', 'status', 'result', 'tail', 'cancel']) {
    const out = await del.execute({ action, runId: `sub-${action}`, limit: 5 }, ctx);
    assert.deepEqual(out, marker, `${action} 直接返回 submitControlRequest 的结果（不重新包）`);
    assert.equal(ctrlCalls.at(-1).action, action);
    assert.equal(ctrlCalls.at(-1).childRunId, `sub-${action}`, 'input.runId 透传为 childRunId');
    assert.equal(ctrlCalls.at(-1).limit, 5, 'input.limit 透传');
  }
});
test('T11a cancel 接了口子 ⇒ 走控制面、不走 submitCancelRequest（不碰上游名册取消）', async () => {
  let cancelCalled = 0; let ctrlCalled = 0;
  const { del } = mk({
    submitCancelRequest: async () => { cancelCalled += 1; return { ok: true, aborted: true }; },
    submitControlRequest: async () => { ctrlCalled += 1; return { ok: true, runId: 'sub-x', aborted: true }; },
  });
  const out = await del.execute({ action: 'cancel', runId: 'sub-x' }, buildDelegateContext({ runId: PARENT }, PARENT));
  assert.equal(ctrlCalled, 1); assert.equal(cancelCalled, 0, '接了控制面口子时 cancel 不走取消口子');
  assert.equal(out.aborted, true);
});
test('T11a list 不传 childRunId（上游 requireChildRunId 不适用 list）：childRunId=undefined 透传', async () => {
  const seen = [];
  const { del } = mk({ submitControlRequest: async (req) => { seen.push(req); return { ok: true, records: [] }; } });
  await del.execute({ action: 'list' }, buildDelegateContext({ runId: PARENT }, PARENT));
  assert.equal(seen[0].action, 'list');
  assert.equal(seen[0].childRunId, undefined, 'list 无 runId ⇒ childRunId undefined');
  assert.ok(!('limit' in seen[0]), 'input 无 limit ⇒ 不塞 limit 键');
});
test('T11a run 仍走上游 executeTool（强制 background），不碰 submitControlRequest', async () => {
  let ctrlCalled = 0;
  const { del, calls } = mk({ submitControlRequest: async () => { ctrlCalled += 1; return {}; } });
  const out = await del.execute({ action: 'run', task: '干活', cwd: os.tmpdir() }, buildDelegateContext({ runId: PARENT }, PARENT));
  assert.equal(ctrlCalled, 0, 'run 不走控制面');
  assert.equal(out.detached, true, 'run 仍被强制 detached（走 submitRunRequest）');
  assert.equal(calls[0].background, true);
});
test('T11a 无 submitControlRequest ⇒ 非-run 回落上游 executeTool（现有行为不变）', async () => {
  // 空名册目录的上游 list ⇒ {ok:true, records:[]}；证明没口子时不报错、走引擎读侧。
  const { del } = mk();
  const out = await del.execute({ action: 'list' }, buildDelegateContext({ runId: PARENT }, PARENT));
  assert.equal(out.ok, true); assert.ok(Array.isArray(out.records), '回落到上游名册读（空 ⇒ []）');
});
test('T11a submitControlRequest 抛错 ⇒ 归一 control_failed，不向上抛异常', async () => {
  const { del } = mk({ submitControlRequest: async () => { throw new Error('portal down'); } });
  const out = await del.execute({ action: 'status', runId: 'sub-z' }, buildDelegateContext({ runId: PARENT }, PARENT));
  assert.equal(out.ok, false); assert.equal(out.reason, 'control_failed'); assert.match(out.error, /portal down/);
});
test('T11a 控制面返回 {ok:false,error}（无 reason）⇒ 归一 control_failed；返回 {ok:false,reason:not_found} ⇒ 原样透传', async () => {
  const errDel = mk({ submitControlRequest: async () => ({ ok: false, error: { message: 'boom', code: 'x' } }) }).del;
  const e = await errDel.execute({ action: 'result', runId: 'sub-e' }, buildDelegateContext({ runId: PARENT }, PARENT));
  assert.equal(e.reason, 'control_failed'); assert.match(e.error, /boom/);
  const nfDel = mk({ submitControlRequest: async () => ({ ok: false, reason: 'not_found', runId: 'sub-n' }) }).del;
  const n = await nfDel.execute({ action: 'result', runId: 'sub-n' }, buildDelegateContext({ runId: PARENT }, PARENT));
  assert.deepEqual(n, { ok: false, reason: 'not_found', runId: 'sub-n' }, 'not_found 是答案，原样透传不包 control_failed');
});
test('T11a 控制面路径不 mutate 调用方 input', async () => {
  const { del } = mk({ submitControlRequest: async () => ({ ok: true }) });
  const input = Object.freeze({ action: 'tail', runId: 'sub-t', limit: 3 });
  await del.execute(input, buildDelegateContext({ runId: PARENT }, PARENT));
  assert.deepEqual(Object.keys(input).sort(), ['action', 'limit', 'runId'], 'input 一字未动（冻结也不报错）');
});
test('T11a-WIRING worker.js：submitControlRequest 落 ipcRequest(SUBAGENT_CONTROL_REQUEST)，并解析 SUBAGENT_CONTROL_RESPONSE', () => {
  assert.match(WORKER_SRC, /submitControlRequest:[\s\S]*ipcRequest\(\s*MSG\.SUBAGENT_CONTROL_REQUEST/, 'worker 控制面口子落到 ipcRequest(SUBAGENT_CONTROL_REQUEST)');
  assert.match(WORKER_SRC, /case MSG\.SUBAGENT_CONTROL_RESPONSE/, 'worker 顶层分发解析 SUBAGENT_CONTROL_RESPONSE');
});

// ---------------------------------------------------------------------------
// issue #1303 评审 #1322：detached 终态通知把陈旧项从存活集删（isRunAlive 不再长期谎报“活”）
// ---------------------------------------------------------------------------
test('T9-TERMINAL-SINK markChildTerminal：detached 子终态通知后 isRunAlive 变 false', async () => {
  const { del } = mk({ handler: async (req) => ({ __childRunId: req.childRunId }) });
  const ctx = buildDelegateContext({ runId: PARENT }, PARENT);
  const out = await del.execute({ action: 'run', task: 'x', cwd: os.tmpdir(), background: true }, ctx);
  assert.equal(del.isRunAlive({ runId: out.runId }), true, '派发后先为活');
  del.markChildTerminal(out.runId); // 模拟 worker 收到 SUBAGENT_CHILD_TERMINAL
  assert.equal(del.isRunAlive({ runId: out.runId }), false, '终态通知后应从存活集删除');
});

test('T9-TERMINAL-WIRING worker 处理 SUBAGENT_CHILD_TERMINAL→detachedTerminalSink；agentd 终态尽力发通知（源码锁）', () => {
  assert.match(WORKER_SRC, /case MSG\.SUBAGENT_CHILD_TERMINAL:/, 'worker 有 SUBAGENT_CHILD_TERMINAL 分支');
  assert.match(WORKER_SRC, /detachedTerminalSink\(\s*msg\.child_run_id\s*\)/, '分支把 child_run_id 交给 sink');
  assert.match(WORKER_SRC, /detachedTerminalSink = \(rid\) => \{ delegation\?\.markChildTerminal\(rid\); \}/, 'sink 接到 markChildTerminal');
  const agentdSrc = fs.readFileSync(path.join(RUNNER_DIR, 'agentd.js'), 'utf8');
  assert.match(agentdSrc, /type: MSG\.SUBAGENT_CHILD_TERMINAL, child_run_id: childCtx\.childKey \?\? childCtx\.runId/, 'agentd 在 detached 终态尽力发通知（引擎 childKey，非 DB runId——#1369 BLOCKER-2）');
});

test('T9-SEED-DELEGATION markChildLive 播种使 isRunAlive 为 true（父崩溃重排后新 worker 不再误判 interrupted）', () => {
  const { del } = mk({ handler: async (req) => ({ __childRunId: req.childRunId }) });
  assert.equal(del.isRunAlive({ runId: 'seeded-child-1' }), undefined, '未播种 ⇒ undefined（issue #1369 三态：新 worker 不认识 ⇒ 未知不回收）');
  del.markChildLive('seeded-child-1');
  assert.equal(del.isRunAlive({ runId: 'seeded-child-1' }), true, '播种后 ⇒ true');
  del.markChildLive(''); del.markChildLive(null); // 空/非法 id 不入集
  assert.equal(del.isRunAlive({ runId: '' }), undefined, '空 id 不播种 ⇒ 未知⇒undefined');
});

test('T9-SEED-STARTRUN-CONSUME 真运行时消费播种：真实 handler 缓存 → 真实 wireDetachedSeedSink flush 进 live 集 → 就绪后直达（四轮测试质量，非源码锁）', () => {
  // 先确保未就绪且缓存空：用一个空 sink flush 掉可能的残留，再置回 null。
  testSetDetachedSeedSink((ids) => ids); testSetDetachedSeedSink(null);
  const live = new Set();
  // 真实 message handler（startRun 未跑、sink 未就绪）⇒ 早到播种只进缓存，不入 live 集。
  process.emit('message', { type: MSG.SUBAGENT_LIVE_CHILDREN, child_run_ids: ['late-1', 'late-2', 7, ''] });
  assert.equal(live.size, 0, 'sink 未就绪 ⇒ 早到播种只进缓存');
  // 真执行 startRun 在 delegation 就绪时调的同一个函数 wireDetachedSeedSink（接 markChildLive）⇒ flush 缓存进 live 集。
  wireDetachedSeedSink((rid) => { if (rid) live.add(rid); });
  assert.ok(live.has('late-1') && live.has('late-2'), '缓存的早到播种被真实 flush 进 live 集（首个 reconcile 前已在集）');
  assert.equal(live.has(7), false, '非字符串 id 被真实 handler 过滤');
  assert.equal(live.has(''), false, '空串 id 被过滤');
  // 就绪后：再来一条走 sink 直达（同步入 live 集）。
  process.emit('message', { type: MSG.SUBAGENT_LIVE_CHILDREN, child_run_ids: ['after-3'] });
  assert.ok(live.has('after-3'), 'delegation 就绪后 handler 同步直达 live 集');
  testSetDetachedSeedSink(null); // 复位，避免污染其它测试
  // 薄源码锁：startRun 在 delegation 就绪块里调用 wireDetachedSeedSink（防将来忘接线）。
  assert.match(WORKER_SRC, /wireDetachedSeedSink\(\(rid\) => \{[\s\S]{0,80}delegation\?\.markChildLive\(rid\)/,
    'startRun 在 delegation 就绪时调 wireDetachedSeedSink 接 markChildLive');
});
