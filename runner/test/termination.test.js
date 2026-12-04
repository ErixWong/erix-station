// issue #212：worker 失败/中止终态信封单测——透传引擎 termination + 与上游对齐的 retryable 码表；
// issue #180（erix-agent 0.18.0）：失败/中止同样透传引擎挂在错误上的 usage/rounds。
// 上游依据：erix-agent 0.18.0 `src/loop/orchestrator.js:950-1008`（fail() 定 reason、挂落盘细节，
// 并在 :995-1000 把 `readLoopPayload()` 交给 annotateTermination）与
// `src/loop/termination.js:74-91`（把 termination 与同口径的 usage/rounds/finalText 塞进错误对象）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RETRYABLE_ERROR_CODES,
  buildFailureEnvelope,
  buildRunTermination,
  isRetryableErrorCode,
} from '../lib/termination.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 引擎 fail() 在「快照没落盘」时挂在错误上的 termination 形状（字段名逐字对齐上游）。 */
const PERSISTENCE_TERMINATION = {
  reason: 'persistence_failed',
  detail: 'Checkpoint persistence failed before tool execution (runId=sess-1, round=3)',
  operation: 'saveRunState',
  phase: 'checkpoint_before_tool',
  sideEffect: 'not_started',
};

test('引擎挂了 termination 时原样透传（保留 reason/operation/phase/sideEffect/detail 与未来新增键）', () => {
  const err = Object.assign(new Error('snapshot write failed'), {
    code: 'checkpoint_failed',
    termination: PERSISTENCE_TERMINATION,
  });
  const { termination, error } = buildFailureEnvelope({ err });
  assert.deepEqual(termination, PERSISTENCE_TERMINATION);
  assert.equal(termination.reason, 'persistence_failed', '不得再被拍平成 failed');
  assert.equal(termination.phase, 'checkpoint_before_tool', '前端要能看见 phase');
  assert.deepEqual(error, {
    code: 'checkpoint_failed',
    message: 'snapshot write failed',
    retryable: true,
  });
});

test('透传不丢上游未来新增的键（additive 兼容）', () => {
  const { termination } = buildFailureEnvelope({
    err: { message: 'x', termination: { reason: 'failed', future_field: 42 } },
  });
  assert.equal(termination.future_field, 42);
});

test('引擎没给 termination → 回退历史拍平口径（failed / aborted）', () => {
  assert.deepEqual(buildFailureEnvelope({ err: new Error('boom') }).termination, { reason: 'failed' });
  assert.deepEqual(buildFailureEnvelope({ err: new Error('boom'), aborted: true }).termination, { reason: 'aborted' });
  // 形状不合（reason 非字符串 / 空串 / 非对象）同样回退
  for (const junk of [undefined, null, {}, { reason: 42 }, { reason: '' }, 'failed']) {
    assert.deepEqual(buildRunTermination({ termination: junk }), { reason: 'failed' }, JSON.stringify(junk));
  }
});

test('竞态兜底：signal 已 abort 但引擎给了兜底值 failed → 以 aborted 呈现（其它键保留）', () => {
  const { termination } = buildFailureEnvelope({
    err: { message: 'aborted mid-tool', code: 'disconnect', termination: { reason: 'failed', detail: 'd' } },
    aborted: true,
  });
  assert.deepEqual(termination, { reason: 'aborted', detail: 'd' });
  // agentd 据此把 run 收敛为 finished（runner/agentd.js:929），与改动前一致：「停止」不会变红成失败
});

// issue #370：转向（轮边界 abort）与「用户按停止」在 reason 上**本来就同值**（都是 aborted），
// 区分它们只靠 detail='steered'。两条红线：① **不得改 reason**（reason 值域由引擎定义，portal.md §5.3
// 的向后兼容红线，新增一个 reason 会让所有旧前端落到未知分支）；② **不得覆盖引擎已给的 detail**。
test('#370 steered 只补 detail、不改 reason、也不覆盖引擎给的 detail', () => {
  // 引擎给了 aborted、没给 detail → 补一个
  assert.deepEqual(
    buildFailureEnvelope({ err: { termination: { reason: 'aborted' } }, aborted: true, steered: true }).termination,
    { reason: 'aborted', detail: 'steered' },
  );
  // 引擎已给 detail → 一个字不动（引擎的 detail 是一手信息，宿主不许覆盖）
  assert.deepEqual(
    buildFailureEnvelope({ err: { termination: { reason: 'aborted', detail: 'user_abort' } }, aborted: true, steered: true }).termination,
    { reason: 'aborted', detail: 'user_abort' },
  );
  // reason 永远不因 steered 而变：引擎判成 persistence_failed 时不允许出现 reason:'steered'
  assert.deepEqual(
    buildFailureEnvelope({ err: { termination: { reason: 'persistence_failed', phase: 'snapshot' } }, aborted: false, steered: true }).termination,
    { reason: 'persistence_failed', phase: 'snapshot' },
  );
  // 未 steered（普通停止）→ 不得冒出 detail（前端据它判「是不是转向」，冒错就会把停止画成中性转向）
  assert.deepEqual(
    buildFailureEnvelope({ err: new Error('boom'), aborted: true }).termination,
    { reason: 'aborted' },
  );
});

// issue #802：FDE 没有 active LLM binding 时心跳 `models === null`，而 endpoint/apiKey 恒取占位 config
// ⇒ run 照跑照炸，用户只拿到上游裸 404（`not_found / 404 page not found`）。宿主只补**可诊断性**：
// 往 `termination.detail` 补一个 `no_llm_binding`。口径逐条照抄 #370：① **不改 reason**；
// ② **不覆盖引擎已给的 detail**；③ 与 steered 同时成立时 **steered 优先**。
test('#802 noLlmBinding 只补 detail=no_llm_binding，不改 reason、不覆盖引擎 detail', () => {
  // 引擎给了 reason、没给 detail → 补上具体字面
  assert.deepEqual(
    buildFailureEnvelope({
      err: { message: '404 page not found\n', code: 'not_found', termination: { reason: 'failed' } },
      noLlmBinding: true,
    }).termination,
    { reason: 'failed', detail: 'no_llm_binding' },
  );
  // 引擎已给 detail → 一个字不动（与 steered 同口径）
  assert.deepEqual(
    buildFailureEnvelope({
      err: { message: 'm', termination: { reason: 'failed', detail: 'x' } },
      noLlmBinding: true,
    }).termination,
    { reason: 'failed', detail: 'x' },
  );
  // 优先级：steered + noLlmBinding 同时成立（转向中止）→ 只能是 steered
  assert.deepEqual(
    buildFailureEnvelope({
      err: { termination: { reason: 'aborted' } },
      aborted: true, steered: true, noLlmBinding: true,
    }).termination,
    { reason: 'aborted', detail: 'steered' },
  );
  // reason 一字不变：三种形状下都不得因 noLlmBinding 而变（§5.3 值域红线），且不丢上游其余键
  for (const [label, term, opts] of [
    ['引擎没给 detail', { reason: 'failed' }, { noLlmBinding: true }],
    ['引擎已给 detail', { reason: 'failed', detail: 'x' }, { noLlmBinding: true }],
    ['steered 共存', { reason: 'aborted' }, { aborted: true, steered: true, noLlmBinding: true }],
  ]) {
    const t = buildRunTermination({ termination: term, ...opts });
    assert.equal(t.reason, term.reason, `${label}：reason 不许动`);
    assert.notEqual(t.reason, 'no_llm_binding', `${label}：reason 不许被写成宿主 detail 码`);
    for (const k of Object.keys(term)) if (k !== 'detail') assert.equal(t[k], term[k], `${label}：${k}`);
  }
  // 没命中时不得冒错（否则每个普通失败都会被当成「没配模型」）
  assert.deepEqual(
    buildFailureEnvelope({ err: { message: 'm', termination: { reason: 'failed' } } }).termination,
    { reason: 'failed' },
  );
  // 引擎根本没给 termination（回退拍平口径）时也不添 detail
  assert.deepEqual(
    buildFailureEnvelope({ err: new Error('boom'), noLlmBinding: true }).termination,
    { reason: 'failed' },
  );
});

test('竞态兜底只覆盖兜底值 failed：引擎给出 persistence_failed 时仍以引擎为准', () => {
  const { termination } = buildFailureEnvelope({
    err: { message: 'm', termination: PERSISTENCE_TERMINATION },
    aborted: true,
  });
  assert.equal(termination.reason, 'persistence_failed');
  assert.equal(termination.sideEffect, 'not_started');
});

test('retryable 判据与上游可重试码逐项一致（旧代码是只认两值的半截清单）', () => {
  assert.deepEqual(
    [...RETRYABLE_ERROR_CODES].sort(),
    ['checkpoint_failed', 'disconnect', 'rate_limited', 'server', 'timeout'],
  );
  for (const code of ['timeout', 'rate_limited', 'server', 'disconnect', 'checkpoint_failed']) {
    assert.equal(isRetryableErrorCode(code), true, code);
    assert.equal(buildFailureEnvelope({ err: { message: 'm', code } }).error.retryable, true, code);
  }
  for (const code of ['provider_config', 'validation_failed', 'internal', 'aborted', 'max_attempts_exceeded', 'spool_full']) {
    assert.equal(buildFailureEnvelope({ err: { message: 'm', code } }).error.retryable, false, code);
  }
  // 非字符串 code 不误判
  assert.equal(isRetryableErrorCode(undefined), false);
  assert.equal(isRetryableErrorCode(42), false);
});

test('上游显式 retryable=true 优先；aborted 的 code 恒为 aborted 且不可重试', () => {
  assert.equal(buildFailureEnvelope({ err: { message: 'm', code: 'internal', retryable: true } }).error.retryable, true);
  assert.equal(buildFailureEnvelope({ err: { message: 'm', code: 'timeout', retryable: false } }).error.retryable, true, '码表命中即可重试');
  const aborted = buildFailureEnvelope({ err: { message: 'm', code: 'timeout' }, aborted: true });
  assert.equal(aborted.error.code, 'aborted');
  assert.equal(aborted.error.retryable, false);
});

test('message 兜底：无 message 时用 String(err)，绝不产出 undefined', () => {
  assert.equal(buildFailureEnvelope({ err: 'boom' }).error.message, 'boom');
  assert.equal(buildFailureEnvelope({ err: { code: 'server' } }).error.message, '[object Object]');
});

test('worker.js 确实用了本模块（catch 里没有第二份实现）', () => {
  const worker = fs.readFileSync(path.join(HERE, '../worker.js'), 'utf8');
  // issue #442：import 表多了 `finalTextFallbackField`（同一模块的纯函数，M4 的兜底标记）⇒ 断言改成
  // 「这个模块被 import、且名字表里含 buildFailureEnvelope」，原意（用本模块、不写第二份）不变。
  assert.match(worker, /import \{[^}]*\bbuildFailureEnvelope\b[^}]*\} from '\.\/lib\/termination\.js';/,
    'worker.js 必须从 lib/termination.js import buildFailureEnvelope（catch 里不许有第二份实现）');
  // issue #370 加了第三个入参 `steered`（只往 termination.detail 补 'steered'），故这里的形状断言随之更新：
  // 断言仍锁死「catch 里只有这一处调用、没有第二份手写实现」这一原意，只是把入参表写成三参数版。
  assert.match(worker, /const \{ termination, error, usage, rounds \} = buildFailureEnvelope\(\{ err, aborted, steered, noLlmBinding \}\);/,
    'catch 里只有这一处 buildFailureEnvelope 调用（四入参形状，没第二份手写实现）');
  // issue #802：worker 侧告警与终态补码用**只读源码**的接线锁钉住（runner/test/ 里没有「起 worker
  // 走 IPC」的用例，不为此现搭一套假 IPC 脚手架 —— 那是另一单，见 #802 交付报告）。
  assert.match(worker, /const noLlmBinding = msg\.models == null;/,
    '判据必须是 msg.models == null（旧 agentd 不带该键也算），不是 models.main 缺失');
  assert.match(worker, /msg: 'no_llm_binding: /,
    'worker 必须发一条含字面 no_llm_binding: 的 warn LOG（运维 grep 锚点）');
  assert.equal((worker.match(/no_llm_binding: /g) ?? []).length, 1,
    '告警文案只写一次（run 开头一次，不在重试/循环里重发）');
});

// ---------- erix-agent #180（0.18.0）：失败/中止终态不再谎报零用量 ----------

test('#180 ①：引擎挂了 usage/rounds → 信封带真值（与正常路径同形）', () => {
  const err = Object.assign(new Error('provider disconnected mid-round'), {
    code: 'disconnect',
    termination: { reason: 'failed', detail: 'socket hang up', errorCode: 'disconnect' },
    usage: { input_tokens: 4211, output_tokens: 873 },
    rounds: 4,
  });
  const env = buildFailureEnvelope({ err });
  assert.deepEqual(env.usage, { input_tokens: 4211, output_tokens: 873 });
  assert.equal(env.rounds, 4);
  assert.equal(env.termination.reason, 'failed');
  assert.equal(env.error.code, 'disconnect');
});

test('#180 ②：引擎没挂 usage/rounds → 回退零值（旧引擎 / runToolLoop 之前抛错），绝不抛错', () => {
  for (const err of [new Error('boom'), { message: 'm', code: 'server' }, 'boom', undefined]) {
    const env = buildFailureEnvelope({ err });
    assert.deepEqual(env.usage, { input_tokens: 0, output_tokens: 0 }, JSON.stringify(err ?? null));
    assert.equal(env.rounds, 0);
  }
  // 只挂一半时各自回退，不出现「有真 token / rounds=0」的半截账
  assert.equal(buildFailureEnvelope({ err: { message: 'm', usage: { input_tokens: 7, output_tokens: 1 } } }).rounds, 0);
  assert.deepEqual(buildFailureEnvelope({ err: { message: 'm', rounds: 2 } }).usage, { input_tokens: 0, output_tokens: 0 });
});

test('#180 ③：中止路径（aborted:true + 带 usage）→ reason=aborted 且 usage 为真值', () => {
  const err = Object.assign(new Error('aborted by user'), {
    code: 'aborted',
    // 引擎 withTerminationPayload（0.18.0 termination.js:59-72）会往 aborted 的 termination 里
    // 同步 { usage, rounds, partial:true }；这里逐字段还原上游形状。
    termination: { reason: 'aborted', usage: { input_tokens: 900, output_tokens: 120 }, rounds: 2, partial: true },
    usage: { input_tokens: 900, output_tokens: 120 },
    rounds: 2,
  });
  const env = buildFailureEnvelope({ err, aborted: true });
  assert.equal(env.termination.reason, 'aborted');
  assert.equal(env.termination.partial, true, 'abort 终局的 partial 标记不得被抹掉');
  assert.deepEqual(env.usage, { input_tokens: 900, output_tokens: 120 }, '「停止」的 run 不再是账面上的 0');
  assert.equal(env.rounds, 2);
  assert.equal(env.error.code, 'aborted');
  assert.equal(env.error.retryable, false);
});

test('#180 ④：引擎 usage 含额外字段（cache/total 类）→ 原样透传不丢字段、不添字段', () => {
  const usage = { input_tokens: 1000, output_tokens: 250, cacheRead: 640, cacheWrite: 32, total_tokens: 1250 };
  const env = buildFailureEnvelope({ err: { message: 'm', code: 'server', usage, rounds: 9 } });
  assert.deepEqual(env.usage, usage);
  assert.deepEqual(Object.keys(env.usage).sort(), ['cacheRead', 'cacheWrite', 'input_tokens', 'output_tokens', 'total_tokens']);
  assert.equal(env.usage.cacheRead, 640, '引擎新增计量维度不能在本层被洗掉');
  assert.equal(env.rounds, 9);
});

// ---------- issue #1074（工单 261204-04 / S3b）：失败信封接上根因面 ----------
// 引擎摘要器失败是两层码：`code`（= 包装码，如 summarizer_failed）与 `err.errorCode`
// （= 根因码，如 summarizer_timeout）+ `err.details`（结构化细节）。两键都只在探到时给。

test('#1074 ①：错误带 errorCode + details ⇒ 信封里两个键都在且逐字相等（additive，既有键不动）', () => {
  const details = { kind: 'timeout', droppedMessages: 12, droppedRounds: 3, attempts: 2, budgetExhausted: true };
  const err = Object.assign(
    new Error('fold-llm 摘要失败（timeout）：summarizer timed out after 30000ms'), {
      code: 'summarizer_failed',
      termination: { reason: 'failed', detail: 'fold failed', errorCode: 'summarizer_failed' },
      errorCode: 'summarizer_timeout',
      details,
    },
  );
  const env = buildFailureEnvelope({ err });
  assert.equal(env.error.rootErrorCode, 'summarizer_timeout', '根因码逐字相等');
  assert.deepEqual(
    env.error.details,
    { kind: 'timeout', droppedMessages: 12, droppedRounds: 3, attempts: 2, budgetExhausted: true },
    'details 原样透传，引擎的四个诊断字段一个不许掉',
  );
  assert.strictEqual(env.error.details, details, '原样透传 = 同一引用，不拷贝不洗字段');
  // 同名不同层：包装码那一层（既有键）的语义一字不许变——宿主已按它分流
  assert.equal(env.error.code, 'summarizer_failed', 'error.code 仍是包装码');
  assert.equal(env.termination.errorCode, 'summarizer_failed', 'termination.errorCode 不得被根因码顶掉');
  assert.equal(env.error.message, 'fold-llm 摘要失败（timeout）：summarizer timed out after 30000ms');
  assert.equal(env.error.retryable, false);
  assert.deepEqual(Object.keys(env.error).sort(), ['code', 'details', 'message', 'retryable', 'rootErrorCode']);
});

test('#1074 ②：探不到就**键缺席**——不是 undefined、不是 \'unknown\'、不是空对象', () => {
  // 完全没有：旧引擎 / runToolLoop 之前抛错 / 非引擎错误
  for (const err of [new Error('boom'), { message: 'm', code: 'server' }, 'boom', undefined]) {
    const env = buildFailureEnvelope({ err });
    assert.ok(!('rootErrorCode' in env.error), `rootErrorCode 必须缺席：${JSON.stringify(err ?? null)}`);
    assert.ok(!('details' in env.error), `details 必须缺席：${JSON.stringify(err ?? null)}`);
    assert.ok(!Object.keys(env.error).includes('rootErrorCode'));
    assert.deepEqual(Object.keys(env.error).sort(), ['code', 'message', 'retryable'], '没有根因面时形状一字不变');
  }
  // 有但不是可用形状 ⇒ 同样算「没有」（不发明 'unknown'，不把数组/字符串当细节）
  const cases = [
    { err: { message: 'm', code: 'summarizer_failed', errorCode: '', details: { kind: 'timeout' } }, root: false, details: true },
    { err: { message: 'm', code: 'summarizer_failed', errorCode: '   ', details: { kind: 'timeout' } }, root: false, details: true },
    { err: { message: 'm', code: 'summarizer_failed', errorCode: 42, details: { kind: 'timeout' } }, root: false, details: true },
    { err: { message: 'm', code: 'summarizer_failed', errorCode: 'summarizer_timeout', details: [] }, root: true, details: false },
    { err: { message: 'm', code: 'summarizer_failed', errorCode: 'summarizer_timeout', details: null }, root: true, details: false },
    { err: { message: 'm', code: 'summarizer_failed', errorCode: 'summarizer_timeout', details: 'timeout' }, root: true, details: false },
    { err: { message: 'm', code: 'summarizer_failed', errorCode: 'summarizer_timeout', details: 7 }, root: true, details: false },
  ];
  for (const { err, root, details } of cases) {
    const env = buildFailureEnvelope({ err });
    assert.equal('rootErrorCode' in env.error, root, JSON.stringify(err));
    assert.equal('details' in env.error, details, JSON.stringify(err));
    assert.notEqual(env.error.rootErrorCode, 'unknown', '本层绝不发明 unknown（引擎才写 unknown，那是包装码层）');
    assert.equal(env.error.code, 'summarizer_failed', '包装码层不受根因面影响');
  }
});

test('#1074 ③（源码级锁）：worker 失败路径同时打包装码与根因码', () => {
  const worker = fs.readFileSync(path.join(HERE, '../worker.js'), 'utf8');
  assert.match(worker, /rootErrorCode=/,
    'worker 的失败路径必须把 rootErrorCode 打进 LOG（运维 grep 锚点）');
  assert.match(worker, /run failed: code=\$\{error\.code\} rootErrorCode=\$\{error\.rootErrorCode \?\? '\(absent\)'\}/,
    '文案必须是「code=… rootErrorCode=…」，键缺席时打 (absent)（不把缺席伪装成 unknown）');
  assert.match(worker, /type: MSG\.LOG,[\s\S]{0,200}rootErrorCode=/,
    '这条必须走既有的 MSG.LOG 通道（不新增事件类型）');
  assert.match(worker, /level: 'warn',\s*\n\s*msg: `run failed: code=/,
    '级别是 warn（运维按级别过滤）');
});

// ---------- erix-agent #1101（工单 261204-07 / S7）：摘要器超时的预算事实原样透传 ----------
// 0.36.0（纯加法版）给终局 summarizer_failed 的 error.details 加了一组**可选**预算事实（全可选键，
// 没有那个事实就没那个键）：budgetMs / spentMs / timeoutMs / perCallTimeoutMs / instanceTimeoutMs。
// 本层不读不洗这些键——只钉「原样透传 + 不发明」。真形状（引擎真会产出这些键）见
// runner/test/summarizer-budget-facts.test.js 的真 runToolLoop 格。

test('261204-07 ①（预算事实正向）：details 带五个预算键 ⇒ 逐键逐字相等 + 同一引用，rootErrorCode 逐字相等', () => {
  const details = {
    kind: 'timeout',
    budgetMs: 30000,
    spentMs: 12411,
    timeoutMs: 9000,
    perCallTimeoutMs: 9000,
    instanceTimeoutMs: 30000,
  };
  const err = Object.assign(
    new Error('fold-llm 摘要失败（timeout）：summarizer timed out'), {
      code: 'summarizer_failed',
      termination: { reason: 'failed', detail: 'fold failed', errorCode: 'summarizer_failed' },
      errorCode: 'summarizer_timeout',
      details,
    },
  );
  const env = buildFailureEnvelope({ err });
  assert.deepEqual(
    env.error.details,
    { kind: 'timeout', budgetMs: 30000, spentMs: 12411, timeoutMs: 9000, perCallTimeoutMs: 9000, instanceTimeoutMs: 30000 },
    '五个预算事实键一个不许掉、一个不许改值',
  );
  assert.strictEqual(env.error.details, details, '原样透传 = 同一引用，不拷贝不洗字段');
  assert.equal(env.error.rootErrorCode, 'summarizer_timeout', '根因码逐字相等');
  assert.equal(env.error.code, 'summarizer_failed', '包装码层不受影响');
  assert.deepEqual(Object.keys(env.error.details).sort(),
    ['budgetMs', 'instanceTimeoutMs', 'kind', 'perCallTimeoutMs', 'spentMs', 'timeoutMs']);
});

test('261204-07 ②（反向：0.35 时代的形状）：details 只有 { kind } ⇒ 仍原样透传，**不发明** budgetMs 类键', () => {
  const details = { kind: 'timeout' };
  const err = Object.assign(
    new Error('fold-llm 摘要失败（timeout）'), {
      code: 'summarizer_failed',
      termination: { reason: 'failed', detail: 'fold failed', errorCode: 'summarizer_failed' },
      errorCode: 'summarizer_timeout',
      details,
    },
  );
  const env = buildFailureEnvelope({ err });
  assert.deepEqual(env.error.details, { kind: 'timeout' }, '0.35 时代的形状：只有 kind');
  assert.strictEqual(env.error.details, details, '仍是同一引用');
  assert.deepEqual(Object.keys(env.error.details), ['kind'], '宿主不发明 budgetMs/spentMs/timeoutMs 等键');
  assert.ok(!('budgetMs' in env.error.details), 'details 里没有 budgetMs 就不能凭空多出一个');
  assert.equal(env.error.rootErrorCode, 'summarizer_timeout');
});
