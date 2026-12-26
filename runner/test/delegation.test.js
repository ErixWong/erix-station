// issue delegation P1（2026-11-08）——宿主侧 `delegate` 的十条红格（工单 `P1-WORKORDER.md` §5）。
//
// 判据形状的两条口径：
//   ① **能跑真引擎的就跑真引擎**（判据 2 / 10 / 目录反证）：名册 state、账本落盘位置是库与引擎
//      双方交互的结果，mock 出来的只是我对它们的想象。技法照 `runner/test/replay-policy.test.js`：
//      桩 provider + 真 `runToolLoop` + tmp 目录，零 LLM / 零 DB / 零网络。
//   ② 但子 run 的**入参形状**（deadline 换算、工具面、中止串联、保活节拍）在真引擎里既慢又不
//      确定 ⇒ `createStationDelegation` 收了 `runToolLoopImpl` 注入口：被替换掉的只有「引擎那一发」，
//      跑真代码的是 `runChild` 本体 + 库的名册/配额/映射表（**红格要红的正是这两层**）。
//
// 父身份那条**不是**纯手搓入参：`context` 由 `worker.js` 导出的 `buildDelegateContext` 构造
// （本站 `config.run.runId` 填的是 transcriptKey=sessionId，而库只从 `context.runId` 自取父身份），
// 所以判据 1 真的穿过那个函数——不覆盖 runId 就红。
//
// ⚠ worker.js 的两条接线（路由调 `buildDelegateContext`、终态 usage 合并）在进程内没法跑真 worker
//   （worker 由 agentd fork、依赖 IPC store），照 `model-metadata.test.js` / `replay-policy.test.js`
//   的先例用**源码形状**钉住：改了实现、源码形状变了 ⇒ 红。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFileTranscriptStore, runToolLoop } from 'erix-agent';

import {
  createStationDelegation, mergeUsage, normalizeChildTermination, terminationReasonOf,
  createLivenessThrottle, isProcessAlive, CHILD_SYSTEM_PROMPT, DELEGATE_REASON_NORMALIZATIONS,
  CHILD_ROUNDS_UNBOUNDED, withLedgerMirror,
} from '../lib/delegation.js';
import { createDelegateTool } from 'erix-agent/tools';
import {
  isDelegateEnabled, parseDelegateMax, parseDelegateChildTimeoutMs,
} from '../lib/config.js';
import { createStationFileTools, createJail } from '../lib/file-tools.js';
import { createShellTools } from '../lib/shell-tools.js';
import { buildDelegateContext } from '../worker.js';

const RUNNER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATION_RUN_ID = 'run-9b2e1c4d-0000-4000-8000-delegatep1';
const TRANSCRIPT_KEY = 'sess-11111111-2222-3333-4444-555555555555'; // 本站 run.runId 填的是它

const readWorkerSource = () => fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8');

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `delegate-p1-${label}-`));
}

function readRoster(rosterDir, childRunId) {
  return JSON.parse(fs.readFileSync(path.join(rosterDir, `${childRunId}.json`), 'utf8'));
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** 桩 provider：第一发要一个文件工具，第二发收尾（真引擎那条路只用来验 state 与账本）。 */
function stubProvider(text = 'child done') {
  let calls = 0;
  const requests = [];
  return {
    requests,
    async chat(request) {
      requests.push(request);
      calls += 1;
      return calls === 1
        ? { content: [{ type: 'text', text }], stopReason: 'end_turn' }
        : { content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn' };
    },
  };
}

/** 假的「引擎」返回值（测试里用 `runToolLoopImpl: async () => result` 的形式塞进 harness）。 */
function engineReturns(result) {
  return async () => result;
}

/** 一个「等到 abort 才结」的假引擎（父中止级联的判据用）。 */
function engineWaitsForAbort({ onSignal, timeoutMs = 1_500 }) {
  return (options) => new Promise((resolve, reject) => {
    onSignal?.(options.signal);
    options.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('run aborted'), { termination: { reason: 'aborted' } }));
    });
    // 变异面「不串 signal」：子的 signal 永远不会 abort ⇒ 这条兜底先红，而不是把测试挂住。
    setTimeout(() => reject(new Error('TEST_TIMEOUT: 子的 signal 没有被父的 abort 串到')), timeoutMs);
  });
}

/** 子工具面（裁决 ①：文件工具 + shell，显式构造）。 */
function childToolFace(root) {
  const jail = createJail({ root, writable: [root] });
  const fileTools = createStationFileTools({ jail, cwd: root });
  const shellTools = createShellTools({ worktreeRoot: root });
  return { jail, fileTools, shellTools, schemas: [...fileTools.schemas, ...shellTools.schemas] };
}

/** 一条完整装配：tmp 目录作 delegationDir；给了 `runToolLoopImpl` 就包一层记录器。 */
function harness(overrides = {}) {
  const dir = tmpDir('case');
  const face = childToolFace(dir);
  const impl = overrides.runToolLoopImpl
    ?? (overrides.engineResult !== undefined ? engineReturns(overrides.engineResult) : undefined);
  const engine = impl === undefined
    ? null
    : (() => {
      const calls = [];
      return {
        calls,
        impl: async (options) => {
          calls.push(options);
          overrides.onEngineCall?.(options);
          return impl(options);
        },
      };
    })();
  const liveness = [];
  const logs = [];
  const parentController = new AbortController();
  const providerRef = overrides.provider ?? stubProvider();
  const executeToolRef = overrides.executeTool ?? (async (options) => face.shellTools.executors[options.name]?.(options.input, options.context)
    ?? face.fileTools.executors[options.name]?.(options.input, options.context));
  const delegation = createStationDelegation({
    parentRunId: STATION_RUN_ID,
    parentCwd: dir,
    delegationDir: path.join(dir, 'delegation'),
    provider: providerRef,
    childTools: face.schemas,
    executeTool: executeToolRef,
    ...(overrides.engineModelMetadata ? { engineModelMetadata: overrides.engineModelMetadata } : {}),
    ...(overrides.modelMetadata ? { modelMetadata: overrides.modelMetadata } : {}),
    ...(overrides.maxTokens ? { maxTokens: overrides.maxTokens } : {}),
    ...(engine ? { runToolLoopImpl: engine.impl } : {}),
    ...(overrides.childTools ? { childTools: overrides.childTools } : {}),
    parentSignal: parentController.signal,
    onChildLiveness: (childRunId) => liveness.push(childRunId),
    logger: (level, msg, fields) => logs.push({ level, msg, fields }),
    clock: overrides.clock,
    livenessIntervalMs: overrides.livenessIntervalMs,
    maxConcurrent: overrides.maxConcurrent,
    childDeadlineMs: overrides.childDeadlineMs,
    ...overrides.rest,
  });
  return { dir, delegation, face, engine, liveness, logs, parentController, executeToolRef, providerRef };
}

/** 走 worker 的构造函数拿 context（判据 1 要真的穿过那个函数）。 */
const parentContext = () => buildDelegateContext({ runId: TRANSCRIPT_KEY, session: 'leaked' }, STATION_RUN_ID);

// ---------------------------------------------------------------------------
// 判据 1 —— 父身份是**本站真 runId**，不是 sessionId
// ---------------------------------------------------------------------------
test('D1 父身份：名册 parentRunId = 本站 runId（且 engine context 的其它键原样带着）', async () => {
  const ctx = parentContext();
  assert.equal(ctx.runId, STATION_RUN_ID, 'worker 必须用本站真 runId 覆盖 context.runId');
  assert.equal(ctx.session, 'leaked', '覆盖 runId 不许丢 engine context 的其它键');

  const h = harness();
  const run = await h.delegation.execute({ action: 'run', task: 'read something' }, ctx);
  assert.equal(run.ok, true, JSON.stringify(run));
  const record = readRoster(h.delegation.rosterDir, run.runId);
  assert.equal(record.parentRunId, STATION_RUN_ID);
  assert.notEqual(record.parentRunId, TRANSCRIPT_KEY,
    '名册里出现 transcriptKey(=sessionId) ⇒ 父身份错位，P2 的归属校验（parentRunId 属于该 session）永远对不上');
  // 名册目录按**父 run** 分片（设计 §3）
  assert.equal(h.delegation.rosterDir, path.join(h.dir, 'delegation', 'roster', STATION_RUN_ID));

  // worker 侧接线：路由必须调那个构造函数（摘掉 `options.context` ⇒ 这里红）
  const src = readWorkerSource();
  assert.match(src, /delegation\.execute\(options\.input,\s*buildDelegateContext\(options\.context,\s*runId\)\)/,
    'worker 的 delegate 路由必须把 engine context 原样递下去并用真 runId 覆盖 runId');
  assert.doesNotMatch(src, /delegation\.execute\(options\.input,\s*(\{\}|options\.context)\)/,
    '路由不许把 engine context 摘掉、也不许不覆盖 runId 就原样透传');
});

// ---------------------------------------------------------------------------
// 判据 2 —— 对象 termination 不许静默 failed（跑真引擎）
// ---------------------------------------------------------------------------
test('D2 终止词汇：真引擎 end_turn 收尾 ⇒ 名册 completed（对象 termination 不静默 failed）', async () => {
  const h = harness(); // 不注入 runToolLoopImpl ⇒ 真 runToolLoop
  const run = await h.delegation.execute({ action: 'run', task: '读一个文件' }, parentContext());
  assert.equal(run.ok, true, JSON.stringify(run));
  const record = readRoster(h.delegation.rosterDir, run.runId);
  assert.equal(record.state, 'completed', `真引擎 end_turn 必须落 completed，实得 ${JSON.stringify(record)}`);
  assert.equal(record.termination, 'end_turn');
  assert.equal(record.resultText, 'child done');

  // 变异面：`termination: result.termination`（对象）⇒ 库的映射表查不到 ⇒ failed
  assert.equal(terminationReasonOf({ reason: 'end_turn' }), 'end_turn');
  assert.equal(normalizeChildTermination({ reason: 'end_turn' }), 'end_turn');
});

// ---------------------------------------------------------------------------
// 判据 3 —— `no_tool` 不许判失败（本站当正常收尾）
// ---------------------------------------------------------------------------
for (const reason of ['no_tool', 'continuation_exhausted']) {
  test(`D3 终止词汇：子以 ${reason} 收尾 ⇒ 名册 completed 且 termination=end_turn（原始 reason 只进日志）`, async () => {
    const h = harness({ engineResult: { finalText: 'partial', termination: { reason } } });
    const run = await h.delegation.execute({ action: 'run', task: 't' }, parentContext());
    const record = readRoster(h.delegation.rosterDir, run.runId);
    assert.equal(record.state, 'completed', `${reason} 被引擎映射表判 failed，本站必须归一`);
    assert.equal(record.termination, 'end_turn');
    assert.equal(Object.hasOwn(record, 'terminationReason'), false,
      '多余键落不了盘（库的 finishRun 只搬白名单键）⇒ 不该假装名册里有原始 reason');
    assert.deepEqual(DELEGATE_REASON_NORMALIZATIONS, { no_tool: 'end_turn', continuation_exhausted: 'end_turn' });
    const logged = h.logs.find((l) => l.msg === 'delegate child finished');
    assert.ok(logged, '原始 reason 必须可追溯（日志一行）');
    assert.equal(logged.fields.reason, reason);
    assert.equal(logged.fields.normalized, 'end_turn');
  });
}

test('D3b 终止词汇：其余 reason 原样透传（不许自己发明词、不许一律塞成 failed）', () => {
  for (const reason of ['end_turn', 'judge_done', 'aborted', 'max_rounds_cap', 'stall',
    'failed', 'persistence_failed', 'final_guard_unverified', 'timeout']) {
    assert.equal(normalizeChildTermination({ reason }), reason, `${reason} 必须原样透传`);
  }
  assert.equal(normalizeChildTermination(undefined), undefined);
  assert.equal(normalizeChildTermination({}), undefined);
});

// ---------------------------------------------------------------------------
// 判据 4 —— 配额跨进程（两个实例共享 leaseDir）
// ---------------------------------------------------------------------------
test('D4 配额：两个装配实例共享 leaseDir ⇒ 第三个子 capacity_full 且点名 holders', async () => {
  const dir = tmpDir('quota');
  const face = childToolFace(dir);
  const delegationDir = path.join(dir, 'delegation');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slowEngine = { impl: async () => { await gate; return { finalText: 'ok', termination: { reason: 'end_turn' } }; } };

  const mk = (label) => createStationDelegation({
    parentRunId: `run-parent-${label}`,
    parentCwd: dir,
    delegationDir,
    provider: stubProvider(),
    childTools: face.schemas,
    executeTool: async () => '',
    runToolLoopImpl: slowEngine.impl,
    maxConcurrent: 2,
  });
  const a = mk('a');
  const b = mk('b');
  // leases 是**每 FDE 共享**的（设计 §3）：两个父 run 真共享同一个配额池
  assert.equal(a.leaseDir, b.leaseDir, 'leaseDir 必须与父 run 无关（每 FDE 一份 ⇒ 全局子配额）');

  const first = a.execute({ action: 'run', task: 'one' }, parentContext());
  const second = b.execute({ action: 'run', task: 'two' }, parentContext());
  await tick(); await tick();
  const third = await b.execute({ action: 'run', task: 'three' }, parentContext());
  assert.equal(third.ok, false, `池子满了第三个必须被拒：${JSON.stringify(third)}`);
  assert.equal(third.reason, 'capacity_full');
  assert.equal(third.maxConcurrent, 2);
  assert.ok(Array.isArray(third.holders) && third.holders.length === 2,
    `capacity_full 必须点名持有者：${JSON.stringify(third.holders)}`);

  release();
  const [r1, r2] = await Promise.all([first, second]);
  assert.ok(r1.runId && r2.runId);
});

// ---------------------------------------------------------------------------
// 判据 4b —— #1299：delegate 收口（background / model 入参在调 executeTool 前直接拒）
// ---------------------------------------------------------------------------
test('D4b #1299 background:true / model 非空 ⇒ 工具错误且不产生子行；definition 不再暴露 background（不改引擎对象）', async () => {
  const h = harness({ engineResult: { finalText: 'ok', termination: { reason: 'end_turn' } } });
  const rosterCount = () => (fs.existsSync(h.delegation.rosterDir)
    ? fs.readdirSync(h.delegation.rosterDir).filter((f) => f.endsWith('.json')).length : 0);

  // background=true：在调 executeTool 之前就被拒 ⇒ 子 runLoop 从没被调、名册没子行。
  const bg = await h.delegation.execute({ action: 'run', task: 't', background: true }, parentContext());
  assert.equal(bg.ok, false, `background=true 必须返回工具错误：${JSON.stringify(bg)}`);
  assert.equal(bg.reason, 'background_not_supported');
  assert.ok(typeof bg.error === 'string' && bg.error.length > 0, '工具错误必须带 error 文案');
  assert.equal(h.engine.calls.length, 0, 'background 被拒 ⇒ 子的 runToolLoop 绝不能被调（不产生子 run）');
  assert.equal(rosterCount(), 0, 'background 被拒 ⇒ 名册里没有子行');

  // model 非空：同样响亮拒绝（0.39.2 runChild 无 model 字段，静默忽略不可接受）。
  const md = await h.delegation.execute({ action: 'run', task: 't', model: 'some-child-model' }, parentContext());
  assert.equal(md.ok, false, `model 非空必须返回工具错误：${JSON.stringify(md)}`);
  assert.equal(md.reason, 'child_model_not_supported');
  assert.equal(h.engine.calls.length, 0, 'model 被拒 ⇒ 不产生子 run');

  // 空 model 不是「指定子模型」⇒ 不误伤（仍正常派生）。
  const okRun = await h.delegation.execute({ action: 'run', task: 't', model: '' }, parentContext());
  assert.equal(okRun.ok, true, `model 空串不应被拒：${JSON.stringify(okRun)}`);
  assert.equal(h.engine.calls.length, 1, '空 model 正常派生一次');

  // 给模型的工具定义不再暴露 background，但核心属性仍在。
  const props = h.delegation.definition.inputSchema.properties;
  assert.ok(!('background' in props), '#1299：definition 必须删掉 background 属性');
  assert.ok('action' in props && 'task' in props && 'model' in props, '核心属性（action/task/model）仍在');
  assert.ok(!/background/i.test(String(h.delegation.definition.description ?? '')),
    '#1299 评审：描述里也不能再提 background（否则诱导模型试一个被拒的参数）');

  // 没改引擎对象：引擎自己的 delegate 定义仍带 background（克隆后删，不污染 engine）。
  const engineTool = createDelegateTool({
    runChild: async () => ({ text: '', termination: 'end_turn' }),
    rosterDir: tmpDir('eng-roster'), leaseDir: tmpDir('eng-lease'),
  });
  assert.ok('background' in engineTool.definitions[0].inputSchema.properties,
    '#1299：不得改引擎的 delegate 定义（应在克隆上删 background）');
});

// ---------------------------------------------------------------------------
// 判据 5 —— 父停 ⇒ 子死（中止级联只走 signal）
// ---------------------------------------------------------------------------
test('D5 中止级联：父 abort ⇒ 子 runToolLoop 的 signal aborted ⇒ 名册落 aborted', async () => {
  let childSignal;
  const abortingEngine = (options) => new Promise((resolve, reject) => {
    childSignal = options.signal;
    options.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('run aborted'), { termination: { reason: 'aborted' } }));
    });
    // 变异面「不串 signal」：子的 signal 永远不会 abort ⇒ 这条兜底先红，而不是把测试挂住。
    setTimeout(() => reject(new Error('TEST_TIMEOUT: 子的 signal 没有被父的 abort 串到')), 1_500);
  });
  const h = harness({ runToolLoopImpl: engineWaitsForAbort({ onSignal: (s) => { childSignal = s; } }) });
  // 父在子跑起来之后 abort（用户点「停止」那个动作）
  const p = h.delegation.execute({ action: 'run', task: 'long thing' }, parentContext());
  await tick();
  h.parentController.abort();
  const run = await p;
  assert.ok(childSignal, '子 run 必须收到一个 signal');
  assert.equal(childSignal.aborted, true, '父已 abort ⇒ 子的 signal 必须 aborted');
  assert.equal(run.state, 'aborted', `名册与返回值都说 aborted：${JSON.stringify(run)}`);
  // ⚠ `run.ok === true` 是**刻意的**：`runChild` 把 abort 归一成「子的结局」而不是宿主异常，
  // 父 run 不许因为「用户停了某个子」而自己失败（库的 `ok` 说的是「簿记成功」）。
  assert.equal(run.ok, true);
  const record = readRoster(h.delegation.rosterDir, run.runId);
  assert.equal(record.state, 'aborted');
  assert.equal(record.termination, 'aborted');

  // 反向：库给的 request.signal 也照样串（前台 cancel 用不到，但别把它丢了）
  assert.match(fs.readFileSync(path.join(RUNNER_DIR, 'lib', 'delegation.js'), 'utf8'),
    // issue #1288（评审 #4）多串了一路 `childAbort.signal`（单点中止某一个子）：父 abort 级联这条
    // 不变量一个字没松，四路全在才算串对。
    /combineSignals\(\[request\.signal,\s*parentSignal,\s*timeoutSignal,\s*childAbort\.signal\]\)/);
});

// ---------------------------------------------------------------------------
// 判据 6 —— usage 不漏账
// ---------------------------------------------------------------------------
test('D6 usage：子的 usage 逐字段累加（含 cache 字段）；**父的终态不再并子**（issue #1288 设计 §8）', async () => {
  const h = harness({
    engineResult: { finalText: 'ok', termination: { reason: 'end_turn' }, usage: { input_tokens: 100, output_tokens: 5, cacheRead: 40 } },
  });
  await h.delegation.execute({ action: 'run', task: 'a' }, parentContext());
  await h.delegation.execute({ action: 'run', task: 'b' }, parentContext());
  const taken = h.delegation.takeChildUsage();
  assert.deepEqual(taken, { input_tokens: 200, output_tokens: 10, cacheRead: 80 });
  assert.deepEqual(h.delegation.takeChildUsage(), { input_tokens: 0, output_tokens: 0 },
    'takeChildUsage 必须取走并清零（否则同一笔账会被并两次）');

  const merged = mergeUsage({ input_tokens: 900, output_tokens: 90, cacheRead: 10 }, taken);
  assert.deepEqual(merged, { input_tokens: 1100, output_tokens: 100, cacheRead: 90 });
  assert.deepEqual(mergeUsage({ input_tokens: 1, output_tokens: 2 }, { input_tokens: 3, output_tokens: 4 }),
    { input_tokens: 4, output_tokens: 6 }, '两边都没报 cache ⇒ 不许写出一个假的 0');

  // worker 侧接线（issue #1288 反转的那一条）：子从本单起在 runs/usage_ledger 里**有自己的行**
  // （agentd 用子自己的租约发 U2），父再并一次就是**双计**——同一笔 token 既在子那条 ledger 上、
  // 又躲在父的数里。所以这里钉的是「父只报父自己的」，并且旧的合并写法**不许回来**。
  const src = readWorkerSource();
  assert.match(src, /usage: result\.usage \?\? \{ input_tokens: 0, output_tokens: 0 \},/,
    'RUN_FINISHED.usage 必须就是 result.usage（父自己的账）');
  assert.doesNotMatch(src, /mergeUsage\(result\.usage/,
    '并回父 run = 双计（子的 token 已经在它自己的 usage_ledger 行上）');
  // 累加器不许变成「只进不出」：worker 仍必须把它取走并记成一行运维日志。
  assert.match(src, /delegate child usage lives on its own runs \(not merged into parent\)/,
    '不并账不等于看不见：必须留一行运维口径');
});

test('D6b 反向：worker 不为子另发 usage/ledger，也不自己发 U2（终态收敛只有一条路：finishSession → agentd）', () => {
  const src = readWorkerSource();
  assert.equal((src.match(/takeChildUsage\(\)/g) ?? []).length, 1,
    `takeChildUsage 只许在 RUN_FINISHED 那一处用（实际 ${(src.match(/takeChildUsage\(\)/g) ?? []).length} 处）`);
  assert.doesNotMatch(src, /type:\s*MSG\.(USAGE|USAGE_LEDGER|EVENT)[^\n]*delegate/,
    '不许为子另发一条 usage/ledger（usage_ledger_run_source_key UNIQUE (run_id, source) + ON CONFLICT DO NOTHING ⇒ 静默吞）');
  assert.doesNotMatch(src, /emitEvent\(\s*['"]delegate/,
    'P1 不给子发任何事件类型（新事件类型属 P2 之后的活）');
  // issue #1288：子的三条接线都必须经 agentd（容器 token 与子的 claim_token 都不在 worker 手里）。
  assert.match(src, /spawnSession: \(\{ childRunId \}\) => ipcRequest\(MSG\.SUBAGENT_SESSION_REQUEST/,
    '子的身份只能经 agentd 要（worker 连 base URL 都不该知道）');
  assert.match(src, /finishSession: \(payload\) => ipcRequest\(MSG\.SUBAGENT_RUN_FINISH, payload\)/,
    '子的终态收敛只有一条路：worker 转 IPC，U2 由 agentd 用子的租约发');
  assert.match(src, /writer: \{ sessionId: childSessionId, runId: childRunId, claimToken \}/,
    '子的 store 请求必须带 writer 三元组，且字段名是 **`sessionId`**（agentd 读的就是这个名；'
    + '写成 `sessionKey` 会静默失效 ⇒ 子写入仍按父会话签名，assertSessionKey 必抛）');
});

// ---------------------------------------------------------------------------
// 判据 7 —— 默认开（2026-11-09 决策者翻向：未设即开）
// ---------------------------------------------------------------------------
test('D7 默认开：ERIX_DELEGATE_ENABLED 未设 ⇒ 照常装配；显式非 1 才关', () => {
  // 未设 / 空串 ⇒ 开（这是 2026-11-09 翻的那一支撑）
  for (const raw of [undefined, null, '']) {
    assert.equal(isDelegateEnabled(raw), true, `${JSON.stringify(raw)} 必须算开（默认开）`);
  }
  assert.equal(isDelegateEnabled('1'), true);
  // 显式值仍只认 '1'：写错字宁可关掉，也别让人以为开了
  for (const raw of ['0', 'true', 'yes', 1, '11']) {
    assert.equal(isDelegateEnabled(raw), false, `${JSON.stringify(raw)} 不算开（显式值只有字符串 '1' 算开）`);
  }

  const src = readWorkerSource();
  assert.match(src, /const delegateEnabled = isDelegateEnabled\(process\.env\.ERIX_DELEGATE_ENABLED\);/,
    '开关必须走 lib/config.js 的唯一口径（agentd 读的是同一个函数）');
  assert.match(src, /const tools = \[\.\.\.baseToolSchemas, \.\.\.\(delegation !== null \? \[delegation\.definition\] : \[\]\)\];/,
    '关掉时工具面必须逐字等于 baseToolSchemas（2065 字节的 schema 一个字节都不许多带）');
  // issue #537（审查 run 只读装配）把这道门扩成 `delegateEnabled && !reviewOnly`：开关仍然是**唯一**
  // 决定 delegate 装配的变量之一，审查 run 只是额外关掉它。判据跟着走成合取式，意图不变
  // （显式关 ⇒ 连目录都不碰）；写死成旧形状会让 D7 在 #537 之后恒红（2026-11-16 main 实际就是红的）。
  assert.match(src, /if \(delegateEnabled && !reviewOnly\) \{/, '装配必须整段被开关圈住（显式关 ⇒ 连目录都不碰）');
});

test('D7c 显式关：ERIX_DELEGATE_ENABLED=0 ⇒ 工具面逐字等于今天（2065 字节 schema 一个字节都不多带）', () => {
  assert.equal(isDelegateEnabled('0'), false);
  const src = readWorkerSource();
  assert.match(src, /const tools = \[\.\.\.baseToolSchemas, \.\.\.\(delegation !== null \? \[delegation\.definition\] : \[\]\)\];/,
    '关掉时工具面必须逐字等于 baseToolSchemas');
});

test('D7b env 边界：越界钳到边界并给出 clamped 标记（不静默回退）', () => {
  assert.deepEqual(parseDelegateMax(undefined), { value: 2, clamped: false });
  assert.deepEqual(parseDelegateMax('0'), { value: 1, clamped: true });
  assert.deepEqual(parseDelegateMax('99'), { value: 8, clamped: true });
  assert.deepEqual(parseDelegateMax('垃圾'), { value: 2, clamped: false });

  assert.deepEqual(parseDelegateChildTimeoutMs(undefined), { value: 240_000, clamped: false });
  assert.deepEqual(parseDelegateChildTimeoutMs('300000'), { value: 240_000, clamped: true },
    '上限必须 < 300000 的 agentd watchdog');
  assert.deepEqual(parseDelegateChildTimeoutMs('1'), { value: 1_000, clamped: true });
  assert.ok(parseDelegateChildTimeoutMs(undefined).value < 300_000, '默认值本身也必须小于 watchdog');
});

// ---------------------------------------------------------------------------
// 判据 8 —— 子工具面（不递归、无 notes、无 skills，且复用父实例）
// ---------------------------------------------------------------------------
test('D8 子工具面：只有文件工具 + shell，没有 delegate / note_* / skills；子 executeTool 是父实例的名字闸门', async () => {
  const h = harness({
    engineResult: { finalText: 'ok', termination: { reason: 'end_turn' } },
    // #1299：父 executeTool 换成记录器：D8 只验「子拿到的那层把允许的名字转发到父实例、拒越界名」，
    // 不真跑子工具（engineResult 让子 runLoop 立即返回，不会调 executeTool）。
    executeTool: async (options) => `FWD:${String(options?.name)}`,
  });
  await h.delegation.execute({ action: 'run', task: 't' }, parentContext());
  const childOptions = h.engine.calls[0];
  assert.ok(childOptions, '子 run 没跑起来');
  const names = childOptions.tools.map((t) => t.name);
  assert.deepEqual(names, [...h.face.fileTools.schemas, ...h.face.shellTools.schemas].map((s) => s.name));
  assert.ok(!names.includes('delegate'), `子的工具面不许有 delegate（v1 不递归）：${names.join(',')}`);
  assert.ok(!names.some((n) => n.startsWith('note_')), `子的工具面不许有 note_*（父子共用同一批笔记，并发写互踩）：${names.join(',')}`);
  assert.ok(!names.includes('runSkill'), `子的工具面不许有 skills 工具：${names.join(',')}`);
  // #1299：子拿到的执行口是**包了一层名字闸门的**——越界名（子模型误吐 delegate / note_*）当场抛错
  // （引擎 catch 成工具错误 ⇒ 不递归派生、不写共用笔记），允许的名原样转发到父 executeTool
  // （同一个 registry ⇒ 同一个 jail）。
  const childExec = childOptions.executeTool;
  assert.equal(typeof childExec, 'function');
  assert.notEqual(childExec, h.executeToolRef, '#1299：子必须拿到名字闸门的一层，不是父实例本体（否则子吐 delegate 会递归）');
  await assert.rejects(() => childExec({ name: 'delegate', input: {}, context: {} }), /越界工具/, '子吐 delegate 必须被闸门拒');
  await assert.rejects(() => childExec({ name: 'note_take', input: {}, context: {} }), /越界工具/, '子吐 note_* 必须被闸门拒');
  const allowedName = h.face.schemas[0].name;
  assert.ok(childOptions.tools.some((t) => t?.name === allowedName), '夹具前提：允许名在子工具面里');
  assert.equal(await childExec({ name: allowedName, input: {}, context: {} }), `FWD:${allowedName}`,
    '允许的工具名必须原样转发到父 executeTool（同一个 jail）');
  assert.equal(childOptions.provider, h.providerRef, '子复用父的 provider 实例（同一凭据 / 同一超时口径）');
  // 复用父实例 ⇒ 只有一个 jail：worker 侧的接线形状（重建一套就多一个可能与父漂移的边界）
  const src = readWorkerSource();
  assert.match(src, /childTools: \[\.\.\.fileTools\.schemas, \.\.\.shellTools\.schemas\]/,
    '子的工具面必须由父的 fileTools/shellTools 实例给出（显式，不是从父数组 filter）');
  assert.match(src, /createStationDelegation\(\{[\s\S]*?executeTool,\n/,
    '子的 executeTool 必须是父的那一个（同一个 registry ⇒ 同一个 jail）');
  // 子的 system prompt 是那段短的，不是父的 SYSTEM_PROMPT
  assert.equal(childOptions.config.input.system, CHILD_SYSTEM_PROMPT);
  assert.doesNotMatch(childOptions.config.input.system, /delegate\(action|预览 URL|AGENTS\.md/,
    '子的提示词不许带父那段里的 delegate 用法 / 预览端口 / AGENTS 注入（对子全是噪音）');
  assert.match(childOptions.config.input.system, /没有 delegate|没有.*delegate/);
});

// ---------------------------------------------------------------------------
// 判据 9 —— deadlineMs 换算（时长 → 绝对时刻）
// ---------------------------------------------------------------------------
test('D9 deadline：config.timing.deadlineMs = clock() + 预算（不是把时长直接透传）', async () => {
  const FIXED = 1_700_000_000_000;
  const h = harness({ clock: () => FIXED, childDeadlineMs: 123_456, engineResult: { finalText: 'x' } });
  await h.delegation.execute({ action: 'run', task: 't' }, parentContext());
  assert.equal(h.engine.calls[0].config.timing.deadlineMs, FIXED + 123_456,
    '引擎读的是绝对时刻；库里那个 deadlineMs 是时长 ⇒ 换算只能发生在 runChild 这一处');

  // 模型自己给的 deadlineMs（时长）优先于宿主默认，同样要换算
  const h2 = harness({ clock: () => FIXED, childDeadlineMs: 123_456, engineResult: { finalText: 'x' } });
  await h2.delegation.execute({ action: 'run', task: 't', deadlineMs: 5_000 }, parentContext());
  assert.equal(h2.engine.calls[0].config.timing.deadlineMs, FIXED + 5_000);

  // 没注入时钟时：差值 ≈ 预算（< 5s）
  const h3 = harness({ engineResult: { finalText: 'x' } });
  const before = Date.now();
  await h3.delegation.execute({ action: 'run', task: 't' }, parentContext());
  const after = Date.now();
  const deadline = h3.engine.calls[0].config.timing.deadlineMs;
  assert.ok(deadline >= before + 240_000 && deadline <= after + 240_000 + 5_000,
    `deadlineAt 必须落在 now+预算 附近：${deadline} vs ${before}+240000`);
});

test('D9b 子的 run 配置：真 runId / parentRunId / 轮数 / 折叠策略与不重放', async () => {
  const h = harness({ engineResult: { finalText: 'x' } });
  const run = await h.delegation.execute({ action: 'run', task: 't' }, parentContext());
  const cfg = h.engine.calls[0].config;
  assert.equal(cfg.run.runId, run.runId);
  assert.ok(run.runId.startsWith('sub-'), `子 runId 由库生成（sub-<uuid>）：${run.runId}`);
  assert.equal(cfg.run.parentRunId, STATION_RUN_ID);
  // issue #1280：轮数限制退役 ⇒ 子 run 传一个足够大的哨兵（引擎要求正的安全整数、没有无限语义）。
  assert.equal(cfg.run.maxRounds, CHILD_ROUNDS_UNBOUNDED,
    '子 run 轮数不再设业务上限，唯一硬闸是宿主侧 AbortSignal.timeout');
  assert.equal(cfg.run.stream, true);
  assert.equal(cfg.run.replayPolicy, 'per-tool-declaration');
  // 0.35.0（S1）起不再传 strategy：名字形态已删（上游 #898），缺省策略就是引擎内置 fold-llm，
  // 且自己造策略对象反而拿不到 foldLlmOptions（summarizer 在里面）。行为不变的等价性见 worker.js 同段注记。
  assert.deepEqual(cfg.folding.context, { keepRounds: 6 });
  // 261214-28/29 + issue #1280：子 run 的折叠 TTL 与主 run 同源（lib/fold-knobs.js = 12），
  // **且不随任何轮数变化**（轮数限制退役，TTL 不再从轮数取 max，否则会被拉到 100000 ⇒ 不折叠）。
  assert.equal(cfg.folding.toolResultTtl, 12,
    '子 run 的 toolResultTtl 固定与主 run 同源 = 12，不随轮数变化（issue #1280 解耦）');
  // 没给 modelMetadata ⇒ 拿不到 context_window ⇒ 回退值（30000），不猜
  assert.equal(cfg.folding.toolResultFoldMinTokens, 30000,
    '没有 context_window 时按回退值 30000（见 lib/fold-knobs.js）');
  assert.equal(cfg.input.initialUserMessage, 't', '子的任务必须作为种子用户消息进去');
  assert.equal(Object.hasOwn(cfg, 'metadata'), false, '没给 modelMetadata / maxTokens ⇒ 整组缺席（不要写一个空对象上去）');

  // 给了就要真到引擎（与父同源）
  const h2 = harness({
    modelMetadata: { contextWindowTokens: 262_144, maxOutputTokens: 32_768 },
    maxTokens: 32_768,
    engineResult: { finalText: 'x' },
  });
  await h2.delegation.execute({ action: 'run', task: 't' }, parentContext());
  // 261214-29：给了 context_window ⇒ 尺寸阈值按比例算（262144 / 16 = 16384）
  assert.equal(h2.engine.calls[0].config.folding.toolResultFoldMinTokens, 16384,
    '子 run 的尺寸阈值必须按它自己的 context_window 比例算');
  assert.deepEqual(h2.engine.calls[0].config.metadata.modelMetadata,
    { contextWindowTokens: 262_144, maxOutputTokens: 32_768 });
  assert.equal(h2.engine.calls[0].config.tuning.maxTokens, 32_768);

  // 本站 worker 递的是 **snake_case 快照**（camelCase 三键在 worker.js 里只允许出现一次 = #309 的锁），
  // 映射在本文件 ⇒ 子拿到的元数据与父同源。
  const h3 = harness({
    engineModelMetadata: { context_window: 131_072, max_output_tokens: 16_384 },
    engineResult: { finalText: 'x' },
  });
  await h3.delegation.execute({ action: 'run', task: 't' }, parentContext());
  assert.deepEqual(h3.engine.calls[0].config.metadata.modelMetadata,
    { contextWindowTokens: 131_072, maxOutputTokens: 16_384 });
  assert.equal(h3.engine.calls[0].config.tuning.maxTokens, 16_384);
});

// ---------------------------------------------------------------------------
// 判据 10 —— 保活节流
// ---------------------------------------------------------------------------
test('D10 保活：子跑 60s 期间心跳 ≥1 次且 ≤5 次（15s 节流）', async () => {
  const start = 1_000;
  let now = start;
  const h = harness({
    clock: () => now,
    livenessIntervalMs: 15_000,
    engineResult: { finalText: 'ok', termination: { reason: 'end_turn' } },
    onEngineCall: (options) => {
      // 模拟引擎在 60s 里每 500ms 发一个事件（121 个）
      for (let t = 0; t <= 60_000; t += 500) {
        now = start + t;
        options.onEvent({ type: 'round_start', round: 1 });
      }
    },
  });
  await h.delegation.execute({ action: 'run', task: 't' }, parentContext());
  assert.ok(h.liveness.length >= 1 && h.liveness.length <= 5,
    `60s / 15s 节流应当 1–5 次（去掉节流会爆到 121，去掉保活是 0）：${h.liveness.length}`);
  assert.ok(h.liveness.every((id) => id.startsWith('sub-')), '心跳必须带子的 runId（worker 拼 delegate:<id>）');
});

test('D10b 保活节流器：同一 id 在间隔内只放行一次，不同 id 互不影响；观察者抛错不炸', () => {
  let now = 0;
  const seen = [];
  const fire = createLivenessThrottle({ intervalMs: 15_000, clock: () => now, onEvent: (id) => { seen.push(id); } });
  assert.equal(fire('a'), true);
  now = 14_999;
  assert.equal(fire('a'), false);
  now = 15_000;
  assert.equal(fire('a'), true);
  assert.equal(fire('b'), true, '另一个子不该被 a 的水位挡住');
  assert.deepEqual(seen, ['a', 'a', 'b']);

  const boom = createLivenessThrottle({ clock: () => 0, onEvent: () => { throw new Error('ipc down'); } });
  assert.doesNotThrow(() => boom('c'), '心跳是加分项，抛错不许打死子 run');
});

// ---------------------------------------------------------------------------
// 目录布局反证 —— 手拼路径必须与引擎文件 store 的口径一致
// ---------------------------------------------------------------------------
test('D11 目录：transcriptPathFor 手拼的路径 = 真 createFileTranscriptStore 落盘的路径', async () => {
  const h = harness();
  const run = await h.delegation.execute({ action: 'run', task: '真引擎跑一次' }, parentContext());
  const record = readRoster(h.delegation.rosterDir, run.runId);
  assert.equal(record.transcriptPath, path.join(h.dir, 'delegation', 'transcripts', `${run.runId}.jsonl`));
  assert.ok(fs.existsSync(record.transcriptPath),
    `名册登记的账本路径必须真的存在（子 runId 过 safeRunId 恒等）：${record.transcriptPath}`);

  // 再反证一次：直接拿引擎 store 写一条，路径必须与 transcriptPathFor 逐字相同
  const store = createFileTranscriptStore({ dir: h.delegation.transcriptsDir });
  const probeId = `sub-${'0'.repeat(8)}-${'0'.repeat(4)}-${'0'.repeat(4)}-${'0'.repeat(4)}-${'0'.repeat(12)}`;
  await store.appendRound(probeId, { round: 0, message: { role: 'user', content: [{ type: 'text', text: 'probe' }] } });
  assert.ok(fs.existsSync(h.delegation.transcriptPathFor(probeId)), '引擎写的位置必须就是宿主登记的位置');
});

test('D12 isProcessAlive：ESRCH 才算死，EPERM 与其它错误码都算活', () => {
  assert.equal(isProcessAlive(process.pid), true, '自己当然活着');
  assert.equal(isProcessAlive(0), false, '非正整数不是 pid');
  assert.equal(isProcessAlive(-3), false);
  assert.equal(isProcessAlive(1e300), true,
    '过了「正整数」闸门但 process.kill 认不得 ⇒ 落「其它错误码算活」的 fail-safe（与 bin/delegation.js 同语义）');
  assert.equal(isProcessAlive(Number.NaN), false, 'NaN 不是正整数，闸门就挡掉');
  // 一个大概率不存在的 pid ⇒ ESRCH ⇒ 死（库靠这个谓词把孤儿名册判 interrupted）
  assert.equal(isProcessAlive(2_000_000_000), false);
});

test('D13 建装配的入参闸门：缺 parentRunId / delegationDir / childTools 当场抛', () => {
  assert.throws(() => createStationDelegation({ delegationDir: '/tmp/x', childTools: [] }), TypeError);
  assert.throws(() => createStationDelegation({ parentRunId: 'r', childTools: [] }), TypeError);
  assert.throws(() => createStationDelegation({ parentRunId: 'r', delegationDir: '/tmp/x' }), TypeError);
});

// ---------------------------------------------------------------------------
// 目录属主（决策者补充的第 4 条）：agentd 必须**预建并改属主**，worker 不能自己建
// ---------------------------------------------------------------------------
test('D14 agentd 预建 delegation 三目录（幂等、叶子属 worker）；worker 只认下行的 delegation_dir', async () => {
  const { prepareDelegationDirs, DELEGATION_SUBDIRS } = await import('../lib/run-data.js');
  const home = tmpDir('home');
  const env = { workerUid: process.getuid?.() ?? 0, workerGid: process.getgid?.() ?? 0 };

  const dir = prepareDelegationDirs(home, env);
  assert.equal(dir, path.join(home, 'delegation'));
  for (const sub of ['roster', 'leases', 'transcripts']) {
    assert.ok(fs.statSync(path.join(dir, sub)).isDirectory(), `子目录 ${sub} 必须预建`);
    assert.ok(DELEGATION_SUBDIRS.includes(sub), `三目录的清单与 run-data 不同源：${sub}`);
  }
  // 幂等：再跑一次不炸（run 重启 / requeue 会反复走到这一段）
  assert.doesNotThrow(() => prepareDelegationDirs(home, env));

  // 接线形状：agentd 只在开关开时建，并把路径下行；worker 只读 `msg.delegation_dir`
  const agentd = fs.readFileSync(path.join(RUNNER_DIR, 'agentd.js'), 'utf8');
  assert.match(agentd, /if \(isDelegateEnabled\(process\.env\.ERIX_DELEGATE_ENABLED\)\) \{[\s\S]{0,400}prepareDelegationDirs\(CFG\.home/, 
    'agentd 必须在开关开时预建 delegation 目录（1001 建的 755 目录 1002 写不进）');
  assert.match(agentd, /delegation_dir: ctx\.delegationDir/, '建好的路径必须下行（路径只有一个真相源）');
  assert.doesNotMatch(agentd, /prepareDelegationDirs[\s\S]{0,200}releaseAndRequeue/,
    'delegation 目录建不出来只 warn，**不许**因此 requeue（加分项不打死 run）');

  const worker = fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8');
  assert.match(worker, /msg\.delegation_dir/, 'worker 必须读下行的 delegation_dir');
});

test('D15 worker 心跳接线：走 SHELL_LIVENESS.heartbeat（不走 emitEvent），command 带子的 runId', () => {
  const worker = readWorkerSource();
  assert.match(worker, /onChildLiveness:\s*\(childRunId\) => sendIpc\(process, \{\s*type: MSG\.SHELL_LIVENESS, run_id: runId, phase: 'heartbeat', command: 'delegate:' \+ childRunId,/,
    '保活必须走 SHELL_LIVENESS heartbeat（走 emitEvent 会多一条用户可见事件）');
  assert.match(worker, /parentSignal: abortController\.signal/, '中止级联：父的 abortController.signal 必须递进去');
});

// ---------------------------------------------------------------------------
// issue #1128 —— 子 run 撞轮数硬上限（`max_rounds_cap`）必须在日志里留下证据
//
// 子 run **不进 `runs` 表、也不产生 `tool_calls`** ⇒ 它撞墙在数据面上完全不可见；旧写法只在
// 「原始 reason ≠ 归一 reason」时才记一行，而 `max_rounds_cap` 原样透传 ⇒ 连那一行都没有。
// 本测钉两面：① 库的映射表（`TERMINATION_TO_STATE.max_rounds_cap === 'failed'`）**不许被改动影响**；
// ② 那一行日志必须存在、必须是 warn、必须逐字带上「第几轮 / 预算多少 / 花了多久」。
// ---------------------------------------------------------------------------
test('#1128 D16 子 run 撞 max_rounds_cap：名册仍落 failed，日志出 warn 并带 rounds/budgetMs/elapsedMs', async () => {
  // 时钟**必须递进**：定值时钟下 `elapsedMs` 恒为 0，那条断言就是空转（评审指出的空转面）。
  let ticks = 0;
  const h = harness({
    engineResult: { finalText: 'half', termination: { reason: 'max_rounds_cap' }, rounds: 8 },
    clock: () => (ticks += 1_000),
  });

  const run = await h.delegation.execute({ action: 'run', task: 't' }, parentContext());
  const record = readRoster(h.delegation.rosterDir, run.runId);

  // 库的终态映射（`tool.js:67-79`）：`max_rounds_cap → failed`，本改动只加日志，不许改这一格。
  assert.equal(record.state, 'failed');
  assert.equal(record.termination, 'max_rounds_cap');

  const logged = h.logs.filter((l) => l.msg === 'delegate child finished');
  assert.equal(logged.length, 1, '撞墙必须留下一行（旧写法因 raw===normalized 而静默）');
  assert.equal(logged[0].level, 'warn', '撞墙在运维面要一眼看见（非撞墙仍是 info，见 D3）');
  const f = logged[0].fields;
  assert.equal(f.rounds, 8, '「撞在第几轮」必须逐字进日志');
  // issue #1280：轮数上限退役 ⇒ 日志不再有 maxRounds，改带钳后的时间预算 budgetMs。
  assert.equal(Object.hasOwn(f, 'maxRounds'), false, '轮数上限已退役，日志不得再带 maxRounds');
  assert.equal(f.budgetMs, 240_000,
    '「时间预算是多少」必须逐字进日志（harness 未覆盖 childDeadlineMs ⇒ = 默认 240000）');
  assert.equal(f.reason, 'max_rounds_cap');
  assert.equal(f.normalized, 'max_rounds_cap');
  assert.ok(Number.isSafeInteger(f.elapsedMs) && f.elapsedMs > 0,
    `elapsedMs 必须是递进时钟算出的正数：${f.elapsedMs}（定值 0 就说明 startedAt 没在引擎那一发之前取）`);
  assert.equal(Object.hasOwn(f, 'state'), false,
    '日志里不许硬写 state=completed（对撞墙是错的；终态归库的映射表判）');
});

// ---------------------------------------------------------------------------
// issue #1280 —— 子 run 的宿主侧时间闸：真停机（timeout）、归因（父取消优先）、预算钳位
// ---------------------------------------------------------------------------

/** 一个「等到 signal abort 才抛」的假引擎，复刻真引擎对 abort 的行为（fail() → throw，termination.reason='aborted'）。 */
function engineHangsUntilAbort({ onSignal, rounds }) {
  return (options) => new Promise((resolve, reject) => {
    onSignal?.(options.signal);
    options.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('run aborted'), {
        termination: { reason: 'aborted' },
        ...(rounds !== undefined ? { rounds } : {}),
      }));
    });
    setTimeout(() => reject(new Error('TEST_TIMEOUT: 子的 signal 从未 abort')), 3_000);
  });
}

test('#1280 超时：宿主时间闸到点 abort ⇒ 名册 state/termination=timeout，日志 warn 带钳后 budgetMs 与 err.rounds', async () => {
  let ticks = 0;
  const h = harness({
    childDeadlineMs: 40, // 小预算，别真等 240s
    clock: () => (ticks += 25),
    runToolLoopImpl: engineHangsUntilAbort({ rounds: 7 }),
  });
  const run = await h.delegation.execute({ action: 'run', task: 'never ends' }, parentContext());
  const record = readRoster(h.delegation.rosterDir, run.runId);
  assert.equal(record.state, 'timeout', `宿主超时经库映射落名册 timeout：${JSON.stringify(record)}`);
  assert.equal(record.termination, 'timeout');
  const logged = h.logs.filter((l) => l.msg === 'delegate child finished');
  assert.equal(logged.length, 1);
  assert.equal(logged[0].level, 'warn', '超时升 warn');
  const f = logged[0].fields;
  assert.equal(f.reason, 'timeout');
  assert.equal(f.normalized, 'timeout');
  assert.equal(f.budgetMs, 40, '日志 budgetMs 是钳后的宿主预算（未传 deadlineMs ⇒ = childDeadlineMs）');
  assert.equal(f.rounds, 7, '超时日志要读 err.rounds');
  assert.ok(Number.isSafeInteger(f.elapsedMs) && f.elapsedMs > 0, `elapsedMs 必须是正数：${f.elapsedMs}`);
});

test('#1280 父取消优先：父 abort 时即便超时闸也在计时，仍归 aborted（不被误判 timeout）', async () => {
  const h = harness({
    childDeadlineMs: 60_000, // 远大于测试时长：超时闸到不了，父先 abort
    runToolLoopImpl: engineHangsUntilAbort({}),
  });
  const p = h.delegation.execute({ action: 'run', task: 'long' }, parentContext());
  await tick();
  h.parentController.abort();
  const run = await p;
  const record = readRoster(h.delegation.rosterDir, run.runId);
  assert.equal(record.state, 'aborted', `父取消优先 ⇒ aborted，不因超时逻辑变 timeout：${JSON.stringify(record)}`);
  assert.equal(record.termination, 'aborted');
});

test('#1280 父取消优先（两个都已触发）：超时闸已响且父也 abort ⇒ 仍归 aborted', async () => {
  // 评审 261226-01：上一条测试里 timeout 信号根本没触发 ⇒ 删掉 `!parentAborted()` 也会绿。
  // 这一条把两个信号都推到 aborted 再收尾：父取消优先必须压过超时归因。
  let parentRef = null;
  const h = harness({
    childDeadlineMs: 30, // 30ms 后超时闸自己响
    runToolLoopImpl: async (options) => {
      await new Promise((resolve) => {
        if (options.signal?.aborted) return resolve();
        options.signal?.addEventListener('abort', resolve, { once: true });
      });
      parentRef.parentController.abort(); // 收尾前父也取消
      throw Object.assign(new Error('aborted'), { termination: { reason: 'aborted' } });
    },
  });
  parentRef = h;
  const run = await h.delegation.execute({ action: 'run', task: 't' }, parentContext());
  const record = readRoster(h.delegation.rosterDir, run.runId);
  assert.equal(record.state, 'aborted', `两个信号都 aborted 时父取消优先：${JSON.stringify(record)}`);
  assert.equal(record.termination, 'aborted');
});

test('#1280 预算钳位：request.deadlineMs 只能缩短不能延长、且取整；小数/0/NaN 走配置值', async () => {
  const FIXED = 1_700_000_000_000;
  const mk = (budget) => harness({
    clock: () => FIXED, childDeadlineMs: budget, engineResult: { finalText: 'x' },
  });
  const budgetLog = (h) => h.logs.find((l) => l.msg === 'delegate child finished').fields.budgetMs;
  // 大于 childDeadlineMs ⇒ 钳到 childDeadlineMs（日志 budgetMs 是配置值不是模型填的）
  {
    const h = mk(3_000);
    await h.delegation.execute({ action: 'run', task: 't', deadlineMs: 999_999 }, parentContext());
    assert.equal(h.engine.calls[0].config.timing.deadlineMs, FIXED + 3_000);
    assert.equal(budgetLog(h), 3_000, '模型给的 999999 必须被钳到 childDeadlineMs=3000');
  }
  // 小于 childDeadlineMs ⇒ 用模型给的（缩短）
  {
    const h = mk(240_000);
    await h.delegation.execute({ action: 'run', task: 't', deadlineMs: 5_000 }, parentContext());
    assert.equal(budgetLog(h), 5_000);
  }
  // 小数 ⇒ 取整
  {
    const h = mk(240_000);
    await h.delegation.execute({ action: 'run', task: 't', deadlineMs: 4_000.7 }, parentContext());
    assert.equal(h.engine.calls[0].config.timing.deadlineMs, FIXED + 4_000, '预算取整');
  }
  // 正数但 <1ms（0.5）⇒ 下取整后夹到 1ms，**不许**回退到完整配置预算（评审 261226-01）
  {
    const h = mk(240_000);
    await h.delegation.execute({ action: 'run', task: 't', deadlineMs: 0.5 }, parentContext());
    assert.equal(h.engine.calls[0].config.timing.deadlineMs, FIXED + 1, '0.5ms 必须夹到 1ms');
    assert.equal(budgetLog(h), 1, '不能把 0.5ms 的请求放大成 240000ms');
  }
  // 0 / NaN ⇒ 走配置值 childDeadlineMs
  for (const bad of [0, NaN]) {
    const h = mk(7_777);
    await h.delegation.execute({ action: 'run', task: 't', deadlineMs: bad }, parentContext());
    assert.equal(h.engine.calls[0].config.timing.deadlineMs, FIXED + 7_777, `${String(bad)} 走配置值`);
    assert.equal(budgetLog(h), 7_777);
  }
});

// ---------------------------------------------------------------------------
// N 组（issue #1288，docs/design/subagent-sessions.md §5–§8）：子 run 有**自己的会话**
//   五格：① 身份换成 session 维度的 store key（父身份不变）；② DB 先、镜像后，且镜像落在
//   名册 `transcriptPath` 指的那个文件名上；③ 旧 portal（404）⇒ 退回文件账本，不是把子打死；
//   ④ 拿不到身份（典型是 409 lease_lost）⇒ 子的失败，**绝不上抛**；⑤ 终态收敛走 finishSession，
//   且它失败也不改子的结局（父手里已经有子的答案）。
// ---------------------------------------------------------------------------

const CHILD_SESSION_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const CHILD_DB_RUN_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
const CHILD_CLAIM_TOKEN = 'child-lease-token';

/** 假 DB store：记下游标调用（引擎面全是 `(key, …)` 位置参数，与 `lib/store.js` 同形）。 */
function fakeDbStore({ failAppendRound = false } = {}) {
  const calls = [];
  const names = [
    'appendRound', 'load', 'loadRawRows', 'markRunState', 'saveRunState', 'loadRunState',
    'loadRunStateStatus', 'appendRecoveryRow', 'listRecoveryRows', 'clearRecoveryRows',
    'appendFold', 'loadFolds', 'recall',
  ];
  const store = {};
  for (const name of names) {
    store[name] = async (...args) => {
      calls.push({ method: name, args });
      if (name === 'appendRound' && failAppendRound) throw new Error('db write failed');
      return name.startsWith('load') || name === 'listRecoveryRows' ? [] : undefined;
    };
  }
  store.calls = calls;
  return store;
}

const childIdentity = () => ({
  session_id: CHILD_SESSION_ID, run_id: CHILD_DB_RUN_ID,
  claim_token: CHILD_CLAIM_TOKEN, lease_until: '2026-01-01T00:01:30Z', replayed: false,
});

const ENGINE_OK = { finalText: 'ok', termination: { reason: 'end_turn' }, usage: { input_tokens: 3, output_tokens: 1 } };

test('N1 有身份 ⇒ engine 的 store key = 子会话 id、parentRunId 仍是父 run，writer 三元组递给 makeChildStore', async () => {
  const spawned = [];
  const built = [];
  const h = harness({
    engineResult: ENGINE_OK,
    rest: {
      spawnSession: async ({ childRunId }) => { spawned.push(childRunId); return childIdentity(); },
      makeChildStore: (sessionId, ident) => {
        const store = fakeDbStore();
        built.push({ sessionId, ident, store });
        return store;
      },
      finishSession: async () => {},
    },
  });
  const run = await h.delegation.execute({ action: 'run', task: 't' }, parentContext());
  assert.equal(run.ok, true, JSON.stringify(run));

  assert.deepEqual(spawned, [run.runId], 'spawn 只发一次，且带的是引擎给的 child_run_id');
  assert.equal(built.length, 1);
  assert.equal(built[0].sessionId, CHILD_SESSION_ID, '子会话 id 就是 store key');
  assert.deepEqual(built[0].ident, { runId: CHILD_DB_RUN_ID, claimToken: CHILD_CLAIM_TOKEN },
    '三元组缺一格都写不进 DB（没 key 落不了账，没 token 过不了 fencing）');

  const opts = h.engine.calls[0];
  assert.equal(opts.config.run.runId, CHILD_SESSION_ID, '子与主 run 同规则：transcript key = sessionId');
  assert.notEqual(opts.config.run.runId, run.runId);
  assert.equal(opts.config.run.parentRunId, STATION_RUN_ID, '父身份不许跟着改（判据 D1 的同一条不变量）');
  assert.notEqual(opts.store, built[0].store, '传给引擎的是包了镜像的那一层');
  assert.equal(typeof opts.store.appendRound, 'function', 'store 的方法面必须齐（引擎契约按方法名调）');
});

test('N2 账本落点：DB 先、镜像后；镜像文件名 = 名册 transcriptPath 指的那一个（不留悬空路径）', async () => {
  const h = harness({
    engineResult: ENGINE_OK,
    rest: {
      spawnSession: async () => childIdentity(),
      makeChildStore: () => fakeDbStore(),
      finishSession: async () => {},
    },
  });
  const run = await h.delegation.execute({ action: 'run', task: 't' }, parentContext());
  const record = JSON.parse(fs.readFileSync(path.join(h.delegation.rosterDir, `${run.runId}.json`), 'utf8'));
  const key = { round: 1, messages: [{ role: 'user', content: 't' }] };
  await h.engine.calls[0].store.appendRound(CHILD_SESSION_ID, key);

  assert.equal(fs.existsSync(record.transcriptPath), true,
    '名册给的 transcriptPath 必须真的存在——悬空路径在读侧的形状就是「这个子什么都没干」');
  assert.equal(record.transcriptPath, path.join(h.delegation.transcriptsDir, `${run.runId}.jsonl`),
    '镜像按 childRunId 命名（引擎调进来的是 childSessionId，键不换成子 run id 就是一份没人读的字节）');
  assert.match(fs.readFileSync(record.transcriptPath, 'utf8'), /"round":1/, '镜像里确实是那条账本行');
});

test('N2b DB 写失败 ⇒ 镜像**不**留下（顺序是 DB 先）；镜像写坏只 warn，绝不打死账本已 durable 的子', async () => {
  const h = harness({
    engineResult: ENGINE_OK,
    rest: {
      spawnSession: async () => childIdentity(),
      makeChildStore: () => fakeDbStore({ failAppendRound: true }),
      finishSession: async () => {},
    },
  });
  const run = await h.delegation.execute({ action: 'run', task: 't' }, parentContext());
  await assert.rejects(
    () => h.engine.calls[0].store.appendRound(CHILD_SESSION_ID, { round: 1, messages: [] }),
    /db write failed/, 'DB 的错误必须原样抛（那是引擎自己的持久化失败语义，本层不吞）',
  );
  assert.equal(fs.existsSync(path.join(h.delegation.transcriptsDir, `${run.runId}.jsonl`)), false,
    'DB 没落成就不许先有一份文件——那份文件在读侧等于「账本在这里」');

  // 镜像坏掉的那一支用单元面钉（不靠 chmod：权限位在不同宿主上的行为不是本判据的口径）
  const seen = [];
  const db = { appendRound: async () => 'db-ok', load: async () => ['from-db'] };
  const mirror = { appendRound: async () => { throw new Error('disk full'); } };
  const wrapped = withLedgerMirror(db, mirror, 'sub-x', (err) => seen.push(String(err.message)));
  assert.equal(await wrapped.appendRound('sess-x', { round: 2 }), 'db-ok', 'DB 的返回值原样透出');
  assert.deepEqual(seen, ['disk full'], '镜像失败降成一行回调（warn），不是抛错');
  assert.deepEqual(await wrapped.load('sess-x'), ['from-db'], '读走 DB（镜像只是 tail 的读物，不是恢复源）');
});

test('N3 旧 portal（404 not_found）⇒ 子退回文件账本并 warn，makeChildStore 一次都不调', async () => {
  let built = 0;
  const h = harness({
    engineResult: ENGINE_OK,
    rest: {
      spawnSession: async () => { throw Object.assign(new Error('404 not_found'), { code: 'not_found' }); },
      makeChildStore: () => { built += 1; return fakeDbStore(); },
      finishSession: async () => {},
    },
  });
  const run = await h.delegation.execute({ action: 'run', task: 't' }, parentContext());
  assert.equal(run.ok, true, '部署序没对齐不是子的错：把子打死等于说「这个任务做错了」');
  assert.equal(built, 0, '没有身份就不该建 session store');
  assert.equal(h.engine.calls[0].config.run.runId, run.runId, '退回 P1 原路：store key 还是 sub-…');
  assert.match(JSON.stringify(h.logs), /falls back to file ledger/, '必须留一行可 grep 的降级记录');
});

test('N4 身份拿不到（409 lease_lost）⇒ 归一成子的失败：不上抛、不进引擎、不发终态收敛', async () => {
  let finished = 0;
  const h = harness({
    engineResult: ENGINE_OK,
    rest: {
      spawnSession: async () => { throw Object.assign(new Error('lease lost'), { code: 'lease_lost' }); },
      makeChildStore: () => fakeDbStore(),
      finishSession: async () => { finished += 1; },
    },
  });
  const run = await h.delegation.execute({ action: 'run', task: 't' }, parentContext());
  // ⚠ `execute` 的 `ok` 说的是「工具动作本身跑完了」，**不是子的结局**（子的结局在名册 state 上）。
  // 这里两个方向都要钉：上抛 ⇒ 父 run 被拖下水；只改 `ok` 不改名册 ⇒ 读侧永远看不见这个子失败了。
  assert.notEqual(run.ok, undefined, 'execute 仍是正常返回（上抛会把父 run 一起拖下水）');
  const record = readRoster(h.delegation.rosterDir, run.runId);
  assert.equal(record.state, 'failed', '拿不到身份 = 子失败，必须落在名册 state 上');
  assert.equal(record.termination, 'failed',
    '名册的 termination 与 state 同源（库的 TERMINATION_TO_STATE：未列出的词一律 failed）');
  // 成因就在日志里（名册不带 error 字段：库里「不给的字段不写」，而失败原因归因到运维面更直接）。
  assert.match(JSON.stringify(h.logs), /delegate child session unavailable/, '失败原因必须留一行可 grep 的 warn');
  assert.equal(h.engine.calls.length, 0, '连身份都没有就跑了引擎 ⇒ 账本会写到一个没有 run 行的 key 上');
  assert.equal(finished, 0, '没有身份就没有可收敛的 run：不发一条指向未知 run 的 U2');
  const mirrorFiles = fs.existsSync(h.delegation.transcriptsDir) ? fs.readdirSync(h.delegation.transcriptsDir) : [];
  assert.deepEqual(mirrorFiles, [], '也不许留下一份「有账本没有 run」的镜像');
});

test('N5 终态收敛走 finishSession（成功与抛错两条路都发；它自己失败不改子的结局）', async () => {
  const finished = [];
  const ok = harness({
    engineResult: ENGINE_OK,
    rest: {
      spawnSession: async () => childIdentity(),
      makeChildStore: () => fakeDbStore(),
      finishSession: async (p) => { finished.push(p); },
    },
  });
  const run = await ok.delegation.execute({ action: 'run', task: 't' }, parentContext());
  assert.equal(run.ok, true);
  assert.equal(finished.length, 1, '正常收尾必须收敛一次');
  assert.equal(finished[0].ok, true);
  assert.equal(finished[0].sessionId, CHILD_SESSION_ID);
  assert.equal(finished[0].runId, CHILD_DB_RUN_ID, 'U2 打的是**子 run 的行**，不是父 run、也不是会话 id');
  assert.deepEqual(finished[0].usage, ENGINE_OK.usage, '子的 token 记在子自己那条 ledger 上');
  // ⚠ 载荷形状是计费能否成立的开关（评审 #3）：portal 的 `finishRun` 读 `termination.reason`，
  // 字符串会被 400 拒，而本层的失败只是一行 warn ⇒ 症状是「子 run 停在 running、usage 不入 ledger」。
  assert.equal(typeof finished[0].termination, 'object', 'termination 必须是对象');
  assert.equal(typeof finished[0].termination?.reason, 'string',
    '对象里必须带 reason（`{ reason }` 是 U2 的口径，不是本站的自由发挥）');

  const threw = [];
  const bad = harness({
    runToolLoopImpl: async () => { throw Object.assign(new Error('engine blew up'), { termination: { reason: 'failed' } }); },
    rest: {
      spawnSession: async () => childIdentity(),
      makeChildStore: () => fakeDbStore(),
      finishSession: async (p) => { threw.push(p); },
    },
  });
  await bad.delegation.execute({ action: 'run', task: 't' }, parentContext());
  assert.equal(threw.length, 1, '抛错那一条路同样要收敛，否则子 run 行永远留在 running');
  assert.equal(threw[0].ok, false);
  assert.equal(typeof threw[0].error, 'object', '`runs.error` 的口径是对象 {code,message,retryable}');
  assert.equal(threw[0].error.code, 'failed');
  assert.match(String(threw[0].error.message), /engine blew up/, '原始文本留在 message 里，不丢信息');
  assert.equal(threw[0].error.retryable, false);

  const noisy = harness({
    engineResult: ENGINE_OK,
    rest: {
      spawnSession: async () => childIdentity(),
      makeChildStore: () => fakeDbStore(),
      finishSession: async () => { throw new Error('portal unreachable'); },
    },
  });
  const r3 = await noisy.delegation.execute({ action: 'run', task: 't' }, parentContext());
  assert.equal(r3.ok, true, '收敛写不进去由 reaper 收敛（§5/§8），不该把已经跑完的子说成失败');
  assert.match(JSON.stringify(noisy.logs), /portal unreachable/);
});
