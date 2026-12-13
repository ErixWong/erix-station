// issue #421 判据（runner 侧）：`lib/engine-notices.js` 的五条运维嘴。
//
// 这一族测要防的是两件事，分开钉：
//   ① 嘴漏（引擎发了、本站没接）⇒ E1/E2 逐条要求出文案；
//   ② **推测键**（本站按记忆造形状）⇒ E5 拿已安装引擎源码做对账，口径同 `compact-knobs.test.js`
//      的 K12 与 `fold-notes.test.js` 的 C18。前例两条：`payload.chars`、`foldSummary.unshrinkable`
//      ——推测键的后果不是报错，是**永不触发**。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { engineDiagnosticNotice, summarizerFailureNotice, maxRoundsCapNotice } from '../lib/engine-notices.js';

const RUNNER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 定位**装在本 worktree 里的**引擎根目录（与 `fold-notes.test.js` 的 C18 同一手法：不信注释、不信夹具）。 */
function engineRootOrNull() {
  let dir;
  try { dir = path.dirname(createRequire(import.meta.url).resolve('erix-agent')); }
  catch { return null; }
  while (dir !== path.dirname(dir)) {
    const pj = path.join(dir, 'package.json');
    if (fs.existsSync(pj) && JSON.parse(fs.readFileSync(pj, 'utf8')).name === 'erix-agent') return dir;
    dir = path.dirname(dir);
  }
  return null;
}

test('E1 三类诊断事件各出一条 warn，且关键字段进文案（不许静默）', () => {
  const cases = [
    // 载荷逐条对着引擎发射点写：orchestrator.js:1040 / :1346・:1355 / :3072
    // （原第一条 `compaction_strategy_fallback` 已删：0.35.0 起引擎不再发该事件，见 E6）
    { event: { type: 'model_metadata_missing', detail: 'contextWindowTokens/maxOutputTokens unavailable' },
      must: ['model metadata missing', 'disabled for this run'] },
    // ⚠ 0.33.0（#530）：样例 `method` 从 `saveRunSnapshot` 换成 `appendRecoveryRow`——
    //   快照方法引擎已不再调，本站**真会收到**的是恢复行那两条（#500 未做）。
    //   这里只验「载荷里的 method 要进文案 + 要说清那一步被跳过」，不验本站到底哪几条会响
    //   （那是下面 E5・行为面的事）。
    { event: { type: 'persistence_capability_degraded', method: 'appendRecoveryRow', detail: 'store does not implement' },
      must: ['appendRecoveryRow', 'skipped for this run'] },
    // ⚠ 0.33.0 文案重写（#530）：旧句「the next resume relies on the run snapshot」已成假话
    //   （run snapshot 已退役，恢复只靠账本）。下面钉的是**新句的两个关键字**：
    //   「后一次恢复看不到它们」与「账本是唯一恢复来源」。拆了任一个 = 把假话又装回来。
    { event: { type: 'resume_journal_skipped', round: 4, count: 3, reason: 'crash_round_assistant_not_in_ledger' },
      must: ['3 tool result(s)', 'round 4', 'crash_round_assistant_not_in_ledger',
        'lost to later resumes', 'the ledger is the only recovery source'] },
  ];
  for (const { event, must } of cases) {
    const n = engineDiagnosticNotice(event);
    assert.ok(n, `${event.type} 必须接出一条（接不出就等于运维看不见）`);
    assert.equal(n.level, 'warn', `${event.type} 是告警，不是 info`);
    for (const m of must) assert.ok(n.msg.includes(m), `${event.type} 文案里必须有「${m}」，实得：${n.msg}`);
  }
});

test('E2b issue #438 切片 B：0.29 新增的三类各有一条嘴，级别按「每轮都有 ⇒ info / 异常才 warn」判', () => {
  // 载荷逐条对着引擎发射点写：orchestrator.js:4884 / :4056 / :1271
  const deferred = engineDiagnosticNotice({ type: 'compaction_deferred', round: 3, reason: 'pending_tool_use' });
  assert.ok(deferred, 'compaction_deferred 必须接出一条');
  assert.equal(deferred.level, 'info', '推迟折叠是正常形态（每轮最多一条）⇒ info，不许占 warn 面');
  assert.match(deferred.msg, /round 3/);
  assert.match(deferred.msg, /pending_tool_use/);

  const budget = engineDiagnosticNotice({
    type: 'budget_below_working_set', round: 5, budgetTokens: 9000, workingSetTokens: 15000,
    suggestedBudgetTokens: 24000, attempts: 3, repeatStreak: 2, foldLayersOverBudget: 1,
  });
  assert.ok(budget);
  assert.equal(budget.level, 'warn', '预算装不下工作集 ⇒ run 提前收尾，是异常，必须 warn');
  for (const needle of ['15000', '9000', '3', '24000']) {
    assert.ok(budget.msg.includes(needle), `文案里必须有「${needle}」，实得：${budget.msg}`);
  }

  const conflict = engineDiagnosticNotice({
    type: 'config_override_conflict', conflicts: [{ path: 'run.maxRounds', key: 'maxRounds' }],
  });
  assert.ok(conflict);
  assert.equal(conflict.level, 'warn', '配置冲突 = 宿主代码 bug ⇒ warn');
  assert.match(conflict.msg, /run\.maxRounds/);
  // 数组缺席 ≠ 零条冲突（引擎只在 >0 时才发）⇒ 写 ?，不拿 0 冒充（#283）
  assert.match(engineDiagnosticNotice({ type: 'config_override_conflict' }).msg, /conflict: \?/);
  // 脏 path 过形状闸（#261）
  const dirtyPath = engineDiagnosticNotice({ type: 'config_override_conflict', conflicts: [{ path: { x: 1 } }] });
  assert.doesNotMatch(dirtyPath.msg, /\[object Object\]/);
  assert.match(dirtyPath.msg, /\(\?\)/);
});

test('E2c issue #442（0.30.0）：27 类里新接的运维嘴（0.35.0 起 4 条），级别按「结构上不该发生 ⇒ warn / 正常形态 ⇒ info」判', () => {
  // 载荷逐条对着引擎发射点写（不凭记忆造键）：
  //   final_guard_extend     orchestrator.js:4744 / :4849
  //   context_unknown_option assembly.js:999
  //   tool_output_aggregate  run-snapshot-executor.js:218
  //   user_turn_guard_unrecoverable orchestrator.js:2716
  // （原第五条 `continuity_write_failed` 已随 erix-agent 0.35.0 摘除：引擎不再发，理由见 lib/engine-notices.js 头）
  const guardExtend = engineDiagnosticNotice({
    type: 'final_guard_extend', round: 4, from_max_rounds: 12, to_max_rounds: 16, guard_extension: true,
  });
  assert.ok(guardExtend, 'final_guard_extend 必须接出一条');
  assert.equal(guardExtend.level, 'warn', '本站不传 finalGuard ⇒ 一响就是配置面变了，必须 warn');
  for (const needle of ['round 4', '12 -> 16', 'guard_revise', 'never passes finalGuard']) {
    assert.ok(guardExtend.msg.includes(needle), `文案里必须有「${needle}」，实得：${guardExtend.msg}`);
  }
  // 交付物补齐那一支复用同一个事件名，但 `guard_extension: false` + `reason: 'deliverables_failed'`
  const gap = engineDiagnosticNotice({
    type: 'final_guard_extend', round: 4, from_max_rounds: 12, to_max_rounds: 13,
    guard_extension: false, reason: 'deliverables_failed', deliverables_failed: 2,
  });
  assert.match(gap.msg, /trigger=deliverables_failed/);

  const unknownOption = engineDiagnosticNotice({ type: 'context_unknown_option', keys: ['budgetTokens', 'foo'] });
  assert.ok(unknownOption);
  assert.equal(unknownOption.level, 'warn');
  assert.match(unknownOption.msg, /budgetTokens, foo/);
  assert.match(unknownOption.msg, /2 key\(s\)/);
  // `keys` 缺席 ≠ 零个（引擎只在 >0 时才发）⇒ 写 ?，不拿 0 冒充（#283）
  assert.match(engineDiagnosticNotice({ type: 'context_unknown_option' }).msg, /\? key\(s\)/);

  const aggregate = engineDiagnosticNotice({
    type: 'tool_output_aggregate', round: 6, toolUseId: 'call_1', name: 'bash', action: 'archived',
    reason: 'round_budget_exceeded', budgetTokens: 8000, inlineTokens: 9100, costTokens: 4000,
    projectedTokens: 13100, contentLength: 51200, archivedBytes: 51200,
  });
  assert.ok(aggregate);
  assert.equal(aggregate.level, 'info', '聚合是正常形态（每轮可多条）⇒ info，不许占 warn 面');
  for (const needle of ['round 6', 'archived', 'round_budget_exceeded', 'bash', '51200', 'contentLength=51200', 'inline=9100/budget=8000']) {
    assert.ok(aggregate.msg.includes(needle), `文案里必须有「${needle}」，实得：${aggregate.msg}`);
  }

  const unrecoverable = engineDiagnosticNotice({
    type: 'user_turn_guard_unrecoverable', round: 3, channel: 'request', reason: 'no_user_turn',
  });
  assert.ok(unrecoverable);
  assert.equal(unrecoverable.level, 'warn', '请求会原样发出、上游多半 400 ⇒ 必须 warn');
  assert.match(unrecoverable.msg, /round 3/);
  assert.match(unrecoverable.msg, /channel=request/);
  assert.match(unrecoverable.msg, /no_user_turn/);

  // 明确豁免：`continuity_written` / `continuity_injection_skipped` 是展示类事实，不是告警 ⇒ 不接。
  // 这条反向断言把「不接」钉成**决定**，而不是将来某次新增时的手滑。
  for (const type of ['continuity_written', 'continuity_injection_skipped']) {
    assert.equal(engineDiagnosticNotice({ type, round: 1 }), null,
      `${type} 不该出 LOG 文案（它是展示类事实，豁免理由在 portal/test/event-surface-contract.test.js）`);
  }
});

test('E2 run_outcome 每轮都有 ⇒ 走 info，不许刷成 warn（否则 warn 面被淹）', () => {
  const n = engineDiagnosticNotice({
    type: 'run_outcome', rounds: 12, judgeRecordCount: 3,
    termination: { reason: 'end_turn' }, verification: { done: true },
  });
  assert.ok(n);
  assert.equal(n.level, 'info');
  assert.match(n.msg, /reason=end_turn/);
  assert.match(n.msg, /rounds=12/);
  assert.match(n.msg, /judgeRecords=3/);
});

test('E3 数字没给就写 ?，绝不拿 0 冒充（#283 口径）', () => {
  const a = engineDiagnosticNotice({ type: 'resume_journal_skipped' });
  assert.ok(a);
  assert.match(a.msg, /\? tool result\(s\)/);
  assert.match(a.msg, /crash round \?/);
  assert.doesNotMatch(a.msg, /0 tool result|round 0\b/, '缺失必须显式成 ?，写成 0 就是编数据');
  const c = engineDiagnosticNotice({ type: 'run_outcome' });
  assert.match(c.msg, /reason=\? rounds=\? judgeRecords=\?/);
});

test('E4 外来标识符过形状闸：不给字符串就退 ?，绝不 [object Object]（#261 口径）', () => {
  const dirty = [{ method: { toString: () => 'x' } }, { method: 'a b;rm -rf' }, { method: '' }, { method: null }];
  for (const event of dirty) {
    const n = engineDiagnosticNotice({ type: 'persistence_capability_degraded', ...event });
    assert.ok(n);
    assert.match(n.msg, /does not implement "\?"/, `脏 method ${JSON.stringify(event.method)} 必须退成 ?`);
    assert.doesNotMatch(n.msg, /\[object Object\]/);
  }
  // 合法形状（含下划线/点号）照原样保留——闸不能把真值也刷掉
  const ok = engineDiagnosticNotice({ type: 'persistence_capability_degraded', method: 'append_checkpoint' });
  assert.match(ok.msg, /"append_checkpoint"/);
});

// E5（issue #530 / erix-agent 0.33.0）：`resume_journal_skipped` 的文案**不许再拿快照当兜底承诺**。
// 上面 E1 钉的是「关键字在」，这里钉的是「旧假话不在」：它一旦回来，运维就会继续信
// 「丢了也没事，有快照兜」——而 0.33.0 起没有快照，这个信念会直接导成错判障。
test('E5 resume_journal_skipped 不得再宣称「靠 run snapshot 兜底」（0.33.0 起快照已退役）', () => {
  const n = engineDiagnosticNotice({
    type: 'resume_journal_skipped', round: 4, count: 3, reason: 'crash_round_assistant_not_in_ledger',
  });
  assert.ok(n);
  assert.doesNotMatch(n.msg, /relies on the run snapshot/,
    '这句在 0.33.0 是假话：引擎不再读写 run snapshot，恢复只靠账本（orchestrator.js:3221）');
  assert.match(n.msg, /no run snapshot since 0\.33\.0/, '要说清「没有快照兜底」这个事实及其版本边界');
});

// ── S1 issue #442（erix-agent 0.30.0 / 上游 #661）：**折叠失败 ⇒ run 失败**的运维嘴 ─────────
//
// 这不是一条事件（那条失败路径一个 compaction 事件都不发），所以它不住在 `engineDiagnosticNotice`
// 的 switch 里，而是吃 worker 的失败终态片段。判据口径与工单 §M3.2 一致：模拟该终局 ⇒ 有 LOG。
test('S1 摘要器失败的终局 ⇒ 一条 warn（说清「这是失败，不是降级」）；别的失败 ⇒ null', () => {
  // 真终态形状（0.30.0 实测：`termination.errorCode` 与宿主 `error.code` 是同一份码的两个挂载点）
  const notice = summarizerFailureNotice({
    termination: { reason: 'failed', errorCode: 'summarizer_failed' },
    error: { code: 'summarizer_failed', message: 'summarizer timed out', details: { kind: 'timeout' } },
  });
  assert.ok(notice, '摘要器失败的终局必须接出一条（接不出就等于运维只看到裸 failed）');
  assert.equal(notice.level, 'warn');
  for (const needle of ['THIS RUN FAILED', 'not a degraded statistical summary', 'kind=timeout',
    'reason=failed', 'errorCode=summarizer_failed', 'NOT compacted']) {
    assert.ok(notice.msg.includes(needle), `文案里必须有「${needle}」，实得：${notice.msg}`);
  }
  // 两个挂载点各自都能单独命中（引擎改了挂载点时不会静默漏）
  assert.ok(summarizerFailureNotice({ termination: { reason: 'failed', errorCode: 'summarizer_failed' } }));
  assert.ok(summarizerFailureNotice({ error: { code: 'summarizer_failed' } }));
  // 归因分类缺失/脏值 ⇒ `?`，不拿假值冒充（#283 / #261）
  const bare = summarizerFailureNotice({ error: { code: 'summarizer_failed', details: { kind: { x: 1 } } } });
  assert.match(bare.msg, /kind=\?/);
  assert.doesNotMatch(bare.msg, /\[object Object\]/);
  // 反向：别的失败/中止/空入参一个都不许被这条嘴吞掉（否则每类失败都变成「摘要器失败」）
  for (const input of [
    { termination: { reason: 'failed' }, error: { code: 'llm_error', message: 'boom' } },
    { termination: { reason: 'aborted' }, error: { code: 'aborted' } },
    { termination: { reason: 'persistence_failed' }, error: { code: 'persistence_failed' } },
    {}, undefined, null,
  ]) {
    assert.equal(summarizerFailureNotice(input), null, `${JSON.stringify(input)} 不该出「摘要器失败」告警`);
  }
});

test('S2 worker 的失败路径真接着这条嘴（删掉那两行就红，不靠注释自觉）', () => {
  const src = fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8');
  const at = src.indexOf('const summarizerFailure = summarizerFailureNotice({');
  assert.ok(at > 0, 'worker.js 的 catch 里没有 summarizerFailureNotice 调用 ⇒ 折叠失败又变回裸 failed');
  const block = src.slice(at, at + 400);
  assert.match(block, /sendIpc\(process, \{ type: MSG\.LOG, run_id: runId, level: summarizerFailure\.level/,
    '接出来了却没发 LOG ⇒ 等于没接');
  // 红线：它**只记日志**，不许改终态、不许改事件（终态是引擎判的）
  const around = src.slice(Math.max(0, at - 800), at + 800);
  assert.doesNotMatch(around, /termination\s*=\s*\{/,
    '这段不许改 termination（终态由引擎判；把摘要器失败改写成别的 reason 就是伪造终态）');
});

test('E5 非诊断类型返回 null（本模块不许什么都接，否则每轮多一条噪声）', () => {
  for (const event of [
    { type: 'round_start', round: 1 }, { type: 'compaction', foldedRounds: 2 },
    { type: 'tool_result' }, { type: 'usage' }, undefined, null, 'compaction_strategy_fallback',
  ]) {
    assert.equal(engineDiagnosticNotice(event), null, `${JSON.stringify(event)} 不该出文案`);
  }
});

test('E6 【防推测键】本模块接的 11 类，已安装引擎必须真发（源码对账）', (t) => {
  const root = engineRootOrNull();
  if (!root) return t.skip('未安装 erix-agent，无从对账');
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const loop = read('src/loop/orchestrator.js');
  const records = read('src/loop/judge-record.js');
  // 发射点逐条对：上游哪天不发这类事件，本站这条嘴就该跟着删（留着 = 永不触发的死支）。
  for (const kind of ['model_metadata_missing',
    'persistence_capability_degraded', 'resume_journal_skipped',
    // issue #438 切片 B（0.29.0 的 LoopEvent 新增三类）
    'compaction_deferred', 'budget_below_working_set', 'config_override_conflict',
    // issue #442（0.30.0）：这四条住在 `orchestrator.js`
    'final_guard_extend', 'user_turn_guard_unrecoverable']) {
    assert.match(loop, new RegExp(`type: "${kind}"`),
      `引擎源码里已找不到 type: "${kind}" 的发射点：本站这条嘴该删`);
  }
  // 剩下两条不在 orchestrator.js：聚合层在 `loop/run-snapshot-executor.js`，装配口在 `assembly.js`。
  assert.match(read('src/loop/run-snapshot-executor.js'), /type: "tool_output_aggregate"/,
    '引擎不再发 tool_output_aggregate ⇒ 本站那条 info 是死支');
  assert.match(read('src/assembly.js'), /"context_unknown_option"/,
    '引擎不再发 context_unknown_option ⇒ 本站那条 warn 是死支');
  // `run_outcome` 的记录体在 judge-record.js（orchestrator 里那处只是观察者报错标签），
  // 本模块读的 `judgeRecordCount` 也必须在那儿真存在。
  assert.match(records, /type: "run_outcome"/, '引擎不再造 run_outcome 记录 ⇒ 本站那条 info 是死支');
  assert.match(records, /judgeRecordCount/, '引擎不再给 judgeRecordCount ⇒ 文案里的 judgeRecords 会永远成 ?');
  // 反向：本模块**代码面**不许出现历史上栽过的推测键名（注释里提到它们是允许的，所以先剖注释）。
  const mine = fs.readFileSync(path.join(RUNNER_DIR, 'lib/engine-notices.js'), 'utf8')
    .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  for (const fake of ['unshrinkable', 'chars']) {
    assert.equal(mine.includes(fake), false, `本站代码面又引入了「${fake}」这类推测键`);
  }
});

test('#442 已退役的 degradeKind 不许在代码里复活（注释可以提，可执行代码读它就是回归）', () => {
  // 主 agent 亲跑变异发现的真覆盖缺口：往 `engine-notices.js` 里加一个读 `stat.degradeKind` 的函数，
  // 原有用例 10/10 全绿 —— 因为 0.30 起引擎**不再生产**这个键（`fold-llm.js:266` 的「降级为统计摘要」
  // 那条路径已删，run 直接 `failed` + `errorCode='summarizer_failed'`），所以行为级用例永远喂不出它。
  // ⇒ 用源码级判据钉住：剥掉注释后不许出现 `degradeKind`。
  const src = fs.readFileSync(new URL('../lib/engine-notices.js', import.meta.url), 'utf8');
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')   // 块注释
    .replace(/^\s*\/\/.*$/gm, '')        // 整行注释
    .replace(/\s\/\/.*$/gm, '');         // 行尾注释
  assert.ok(!/degradeKind/.test(code),
    '`engine-notices.js` 的可执行代码里不许再读 `degradeKind`（0.30 起引擎不生产它；'
    + '摘要器失败是终局错误，由 `summarizerFailureNotice` 承接）');
});

// issue #1128：`max_rounds_cap`（撞轮数硬上限）在 runner 侧原本**一个字都不记**：父 run 只剩
// `runs.termination` + 界面一行红字，子 run 连库里那一行都没有 ⇒「撞在第几轮 / 预算多少」无从回答。
// 本族测钉两件事：① 纯函数只给这一类终局出一条 warn，且轮数/预算逐字进文案；
// ② worker.js 的**接线形状**（worker 进程内跑不起来，本仓既有先例是钉源码形状，
//    同 `model-metadata.test.js`）：两路都接、且轮预算只有一本账。
test('#1128 撞轮数上限出一条 warn，轮数与预算逐字进文案', () => {
  const notice = maxRoundsCapNotice({ termination: { reason: 'max_rounds_cap' }, rounds: 16, maxRounds: 24 });
  assert.ok(notice, '撞墙必须出一条 notice，不能静默');
  assert.equal(notice.level, 'warn');
  for (const must of ['rounds=16', 'maxRounds=24', 'max_rounds_cap']) {
    assert.ok(notice.msg.includes(must), `文案缺逐字片段「${must}」：${notice.msg}`);
  }
});

test('#1128 非撞墙终局返回 null（不许把别的终局报成撞墙）', () => {
  for (const termination of [{ reason: 'end_turn' }, { reason: 'failed' }, undefined, null, 'max_rounds_cap']) {
    assert.equal(maxRoundsCapNotice({ termination, rounds: 3, maxRounds: 16 }), null,
      `不该出告警的输入被报成撞墙：${JSON.stringify(termination) ?? String(termination)}`);
  }
  // 整个入参缺席（旧调用点形状）也不能抛。
  assert.equal(maxRoundsCapNotice(), null);
});

test('#1128 worker.js 接线形状：成功/失败两路都接，且轮预算只有一本账', () => {
  const src = fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8');
  const calls = src.match(/maxRoundsCapNotice\(\{/g) ?? [];
  assert.equal(calls.length, 2,
    `worker.js 里 maxRoundsCapNotice({ 出现 ${calls.length} 次，应为 2（成功路径 + 失败路径各一处）`);
  assert.ok(src.includes('maxRounds: maxRoundsBudget,'),
    'config.run.maxRounds 必须读那唯一一份预算快照，否则告警里的 maxRounds 不是引擎真的预算');
  // ⚠ 上面那条 `includes` 本身**拦不住**回潮：告警那两处调用也含同样的片段。真正钉住「引擎入参
  // 读的是快照」的是下面这条——全文件只允许出现一次 `parseMaxRounds(process.env.ERIX_MAX_ROUNDS)`
  // （声明处）；写回 config 里就是第二次，两本账当场变红。
  const reads = src.match(/parseMaxRounds\(process\.env\.ERIX_MAX_ROUNDS\)/g) ?? [];
  assert.equal(reads.length, 1,
    `\`parseMaxRounds(process.env.ERIX_MAX_ROUNDS)\` 在 worker.js 里出现 ${reads.length} 次，`
    + '只允许 1 次（那唯一一份 maxRoundsBudget 的声明）；第二处 = 告警与引擎预算可能分叉');
});
