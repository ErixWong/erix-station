// issue #212 防漂移测试：termination reason / 可重试码的**单一常量 ↔ 文档枚举表**逐项一致。
//
// 背景：erix-agent 0.18.0 的失败/中止走 fail() 抛异常，上抛错误挂着完整 termination
// （reason 可能是 persistence_failed，并带 operation/phase/sideEffect）。station 曾把它拍平成
// failed，且文档/前端的 reason 集合漏值。本文件钉住四件事：
//   ① 代码单一常量（portal/frontend/src/lib/terminationReasons.ts）自洽且可被 node 直读；
//   ② 文档里那份枚举表（docs/data/model.md §1.7、docs/api/portal.md §4.1/§5.3）与常量逐项一致；
//   ③ runner 侧运行时镜像常量（runner/lib/termination.js）与前端码集逐项一致；
//   ④ 直接读 erix-agent 包源码交叉核对（typedef 的 9 值 + persistence_failed 字面量 + 上游
//      RETRYABLE_CODES），升级引擎时这里是 tripwire。
//
// 文档侧锚点格式（唯一被本测试承认的机器可读形状）：
//   <!-- DRIFT:<name>:begin --> ... `xxx ∈ {a, b, c}` ... <!-- DRIFT:<name>:end -->
//   取块内**第一对花括号**里的逗号分隔项作为枚举项。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ENGINE_VERSION_FOR_TERMINATION_REASONS,
  LEGACY_TERMINATION_REASONS,
  PERSISTENCE_TERMINATION_REASON,
  RUN_END_LABEL_REASONS,
  RUN_FAIL_REASON_LIST,
  RUN_FAIL_REASONS,
  RUN_RETRYABLE_ERROR_CODES,
  RUN_TERMINATION_SYSERR_REASONS,
  TERMINATION_REASONS,
  USER_STOP_TERMINATION_REASON,
} from '../frontend/src/lib/terminationReasons.ts'; // node 22 类型剥离：直读前端 .ts（无运行时依赖）
import { RETRYABLE_ERROR_CODES as RUNNER_RETRYABLE_CODES } from '../../runner/lib/termination.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '../..');

const DOCS = {
  'docs/data/model.md': 'model.md',
  'docs/api/portal.md': 'portal.md',
};

/** 抽取 `<!-- DRIFT:<name>:begin --> … <!-- DRIFT:<name>:end -->` 块内第一对花括号的枚举项。 */
function driftBlocks(file, name) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const re = new RegExp(`<!--\\s*DRIFT:${name}:begin\\s*-->([\\s\\S]*?)<!--\\s*DRIFT:${name}:end\\s*-->`, 'g');
  const found = [...text.matchAll(re)];
  return found.map((m, i) => {
    const braces = /\{([^{}]*)\}/.exec(m[1]);
    assert.ok(braces, `${file}#${i}：${name} 锚点块内缺少 \`xxx ∈ {a, b}\` 形式的枚举`);
    return braces[1].split(',').map((t) => t.trim()).filter((t) => t.length > 0);
  });
}

function assertSameItems(actual, expected, where) {
  assert.ok(Array.isArray(actual) && actual.length > 0, `${where}：空枚举`);
  for (const item of actual) {
    assert.match(item, /^[a-z][a-z_]{2,}$/, `${where}：非法枚举项 ${JSON.stringify(item)}`);
  }
  const a = [...new Set(actual)].sort();
  const e = [...new Set(expected)].sort();
  assert.deepEqual(a, e, `${where}：与常量不一致（缺：${e.filter((x) => !a.includes(x))}；多：${a.filter((x) => !e.includes(x))}）`);
  assert.equal(actual.length, a.length, `${where}：枚举项重复`);
}

test('常量自洽：reason 全集 10 值、红色子集是真子集、legacy 值不在全集内', () => {
  assert.equal(TERMINATION_REASONS.length, 10);
  // issue #212 补进来的两值必须在全集里（引擎 0.17.0 实际产出）
  assert.ok(TERMINATION_REASONS.includes('persistence_failed'));
  assert.ok(TERMINATION_REASONS.includes('final_guard_unverified'));
  // 旧文档残留值不得再当枚举值
  for (const legacy of LEGACY_TERMINATION_REASONS) assert.ok(!TERMINATION_REASONS.includes(legacy), legacy);
  // 红色子集逐项属于全集，且含 #212 的两值（决策：两者语义都要求用户看见）
  for (const r of RUN_FAIL_REASON_LIST) assert.ok(TERMINATION_REASONS.includes(r), `红色子集含未知值 ${r}`);
  for (const r of ['failed', 'max_rounds_cap', 'aborted', 'persistence_failed', 'final_guard_unverified']) {
    assert.ok(RUN_FAIL_REASON_LIST.includes(r), `红色子集缺 ${r}`);
  }
  // 正常/中性 reason 绝不允许进红色集合（否则灰色分隔条语义丢失）
  for (const r of ['end_turn', 'no_tool', 'judge_done']) {
    assert.ok(!RUN_FAIL_REASON_LIST.includes(r), `${r} 不该是红色告警`);
  }
  assert.equal(PERSISTENCE_TERMINATION_REASON, 'persistence_failed');
  // issue #236：双语标签覆盖「除 end_turn 外的每个 reason」（end_turn 走 runEndNormal）
  for (const r of RUN_END_LABEL_REASONS) assert.ok(TERMINATION_REASONS.includes(r), `标签表含未知值 ${r}`);
  assert.deepEqual(
    [...RUN_END_LABEL_REASONS].sort(),
    TERMINATION_REASONS.filter((r) => r !== 'end_turn').sort(),
    '标签表 = 全集减 end_turn（#236 的覆盖面：任何 reason 都不许裸英文上屏）',
  );
  // issue #236：界面刷红集合 = 红色集合减掉「用户主动停止」（派生，不手抄）
  assert.equal(USER_STOP_TERMINATION_REASON, 'aborted');
  assert.ok(RUN_FAIL_REASONS.has(USER_STOP_TERMINATION_REASON), 'aborted 仍属功能面集合（#261B 重试 / #306 补拉）');
  assert.deepEqual(
    [...RUN_TERMINATION_SYSERR_REASONS].sort(),
    [...RUN_FAIL_REASONS].filter((r) => r !== USER_STOP_TERMINATION_REASON).sort(),
    '界面刷红集合必须由红色集合派生（减 aborted）',
  );
  assert.ok(!RUN_TERMINATION_SYSERR_REASONS.has(USER_STOP_TERMINATION_REASON), 'aborted 不得再刷红');
});

test('常量落点可被 node --test 直读：前端 .ts 零 import、零非 erasable 语法', () => {
  const src = fs.readFileSync(path.join(ROOT, 'portal/frontend/src/lib/terminationReasons.ts'), 'utf8');
  assert.doesNotMatch(src, /^\s*import\s/m, '常量文件必须零 import（后端测试直读依赖这一点）');
  assert.doesNotMatch(src, /^\s*(export\s+)?(enum|namespace)\s/m, '禁止 enum/namespace（非 erasable，node 直读会挂）');
  // 前端运行时确实从这份常量取红色集合（不存在第二份枚举字面量）
  const stream = fs.readFileSync(path.join(ROOT, 'portal/frontend/src/composables/useEventStream.ts'), 'utf8');
  assert.match(stream, /from '\.\.\/lib\/terminationReasons'/);
  assert.doesNotMatch(stream, /new Set\(\[[^\]]*'persistence_failed'/, '红色集合不得在前端另抄一份字面量');
});

test('文档枚举表与常量逐项一致（DRIFT 锚点）', () => {
  // reason 全集：model.md §1.7 与 portal.md §4.1/§5.3 三处都必须在，且都等于常量
  const perFile = { 'docs/data/model.md': 1, 'docs/api/portal.md': 2 };
  for (const [file, expectedBlocks] of Object.entries(perFile)) {
    const blocks = driftBlocks(file, 'termination-reason');
    assert.equal(blocks.length, expectedBlocks, `${file}：termination-reason 锚点块数量不符`);
    blocks.forEach((items, i) => assertSameItems(items, TERMINATION_REASONS, `${file}#${i} termination-reason`));
  }
  // 旧值不得出现在任何锚点块里（文档别把它当枚举值列回去）
  for (const file of Object.keys(DOCS)) {
    for (const items of driftBlocks(file, 'termination-reason')) {
      for (const legacy of LEGACY_TERMINATION_REASONS) {
        assert.ok(!items.includes(legacy), `${file}：锚点块里出现了 legacy 值 ${legacy}`);
      }
    }
  }
});

test('文档写明 schema.sql 注释不作真值来源（baseline 冻结，方案 A：一个字节都不改）', () => {
  const model = fs.readFileSync(path.join(ROOT, 'docs/data/model.md'), 'utf8');
  // #1027：docs/data/model.md 已转英文，中文关键词锁改钉 ZH 镜像（两份的对齐由 check:doc-lang-pairs 守）。
  const modelZh = fs.readFileSync(path.join(ROOT, 'docs/data/model.zh.md'), 'utf8');
  assert.match(modelZh, /schema\.sql[^\n]*注释[^\n]*不作为真值来源/,
    'docs/data/model.zh.md 必须保留该句');
  assert.match(model, /The comments on this column inside `docs\/data\/schema\.sql` are not a truth source/,
    'docs/data/model.md（英文正文）必须有对应英文口径');
  assert.match(modelZh, /baseline 冻结/,
    'docs/data/model.zh.md 必须保留 baseline 冻结');
  // #1027：正文已转英文，中文口径由同文件对镜像的断言守
  assert.match(model, /the baseline is frozen/);
  assert.match(model, /refusing to start/);
  // 红线本身：schema.sql 里那段历史注释（v0.3.5 + reflection_stop）必须还在，说明它没被改过
  const schema = fs.readFileSync(path.join(ROOT, 'docs/data/schema.sql'), 'utf8');
  assert.match(schema, /reflection_stop/);
  assert.match(schema, /erix-agent v0\.3\.5/);
});

test('runner 运行时镜像与前端码集、文档 §6.4 锚点逐项一致；worker 不再手写半截清单', () => {
  const canonical = [...RUN_RETRYABLE_ERROR_CODES].sort();
  assert.deepEqual([...RUNNER_RETRYABLE_CODES].sort(), canonical);
  driftBlocks('docs/api/portal.md', 'run-retryable-error-code')
    .forEach((items, i) => assertSameItems(items, canonical, `portal.md#${i} run-retryable-error-code`));
  assert.deepEqual(canonical, ['checkpoint_failed', 'disconnect', 'rate_limited', 'server', 'timeout']);

  const worker = fs.readFileSync(path.join(ROOT, 'runner/worker.js'), 'utf8');
  // 入参表被 issue #370 扩到三参数（新增 `steered`，只往 termination.detail 补 'steered'，不改 reason），
  // 又被 issue #802 扩到四参数（新增 `noLlmBinding`，同样只往 detail 补一个 'no_llm_binding'）。
  // 本断言的原意不变：worker 的 catch 必须**只有这一处**信封构造、没有第二份手写实现——所以仍是精确
  // 匹配调用形状而不是放宽成 /buildFailureEnvelope\(/（放宽就测不出「有人另写了一份」）。
  assert.match(worker, /buildFailureEnvelope\(\{ err, aborted, steered, noLlmBinding \}\)/);
  assert.doesNotMatch(worker, /code === 'checkpoint_failed'/, 'worker 里的手写半截清单必须删掉');
  assert.doesNotMatch(worker, /termination: \{ reason: aborted \? 'aborted' : 'failed' \}/,
    'worker 不得再把引擎 termination 拍平成 {reason: failed}');
});

test('引擎源码交叉核对（升级 erix-agent 时的 tripwire）', async () => {
  // 本文件**自己不带版本常量**：版本单一真相是 `terminationReasons.ts` 的
  // `ENGINE_VERSION_FOR_TERMINATION_REASONS`（下面第一句断言就是把它与装着的包、两处 pin 对账）。
  // 0.31.0 → **0.32.0**（#499 升级片）抬号时的复核现场（2026-11-13 本 worktree 现跑，两份包都是
  // `npm pack` 解包 `/tmp/ea31/package` / `/tmp/ea32/package`）：
  //   · `diff -u <0.31>/src/loop/termination.js <0.32>/src/loop/termination.js` **无输出**（rc=0）；
  //   · 两份包各自取 `src/loop/termination.js` 的 reason 字面值（`grep -oE '\"(aborted|end_turn|failed|…)\"' | sort -u`）
  //     两侧逐字相同（十个值）；
  //   · 两份包的 `src/loop/orchestrator.js` 各跑一次本文件的 typedef 抽取正则：两侧都是同一组九值、
  //     同一声明顺序（`end_turn,no_tool,stall,max_rounds_cap,judge_done,continuation_exhausted,
  //     final_guard_unverified,aborted,failed`）；
  //   · `diff -rq <0.31>/src/providers <0.32>/src/providers` 报四个文件，但 `timeout.js` / `errors.js` /
  //     `anthropic.js` 逐字节相同，新增只有 #785 的实发参数观测（`payload.js` +74/-0 的
  //     `observeSentReasoningParams` + `openai.js` 给响应挂 `sentRequestParams`）⇒ timeout / 可重试码零变更。
  // ⇒ 本文件引用的**文档锚全部无需改动**：`docs/data/model.md` §1.7 与 `docs/api/portal.md` §4.1/§5.3
  //   的 `<!-- DRIFT:termination-reason -->` 枚举（十值）、§6.4 的 `run-retryable-error-code` 枚举（五值）
  //   在 0.32.0 上逐项仍与常量一致（由上面两条文档断言当场跑绿，不是口头承诺）。
  //
  // 0.32.0 → **0.33.0**（issue #530 / 工单 feat-261115-08）抬号时的复核现场（261115 本 worktree 现跑，
  // 对照面 = `npm pack` 解包的 `/tmp/ea32x/package` 与 `/tmp/ea33x/package`；先确认装着的包 == npm
  // 发布包：`diff -rq <装着的>/src /tmp/ea33x/package/src` 过滤 `.d.ts` 后**无输出**）：
  //   · `diff -u <0.32>/src/loop/termination.js <0.33>/src/loop/termination.js` 只有三处实体：
  //     ① 一行**注释**把 `checkpoint_failed` 从错误码例子里拿掉并明写「已退役」；
  //     ② 新增 `isFileWritesBlind()` 与 `payload.fileWritesBlind`（additive，不碰 reason）；
  //     ③ `answerPendingTailToolUse` 多传一个 `executedToolIds` 参数（不碰 reason）
  //     ⇒ **reason 值域零变化**。
  //   · 两份包各自取 `src/loop/termination.js` 的 reason 字面值（同一 grep 口径）两侧**逐字相同**
  //     （九个值：`aborted` / `continuation_exhausted` / `end_turn` / `failed` / `final_guard_unverified`
  //     / `judge_done` / `max_rounds_cap` / `no_tool` / `stall`；`persistence_failed` 在 `orchestrator.js`）。
  //   · 在**装着的 0.33.0** 上现跑本文件的 typedef 抽取正则：仍是同一组**九值**、同一声明顺序
  //     （`end_turn,no_tool,stall,max_rounds_cap,judge_done,continuation_exhausted,final_guard_unverified,
  //     aborted,failed`）；`?\s*"failed"\s*:\s*"persistence_failed"` 定值三元、`const reason = signal?.aborted`
  //     与 `operation: persistenceFailure.operation` 透传三句断言**全部仍在**。
  //   · 上游可重试码：`diff -q <0.32>/src/providers/errors.js <0.33>/src/providers/errors.js` **rc=0**
  //     （逐字节相同，且本版 `src/providers/` **整目录零变更**）⇒ `RETRYABLE_CODES` 仍是 `timeout` /
  //     `rate_limited` / `server` / `disconnect`，下面那条「剔掉 `checkpoint_failed` 后与上游相等」的断言
  //     一字未改。⚠ `checkpoint_failed` 在 0.33 已**不再产出**（引擎注释已明写），但**旧档案的历史错误码
  //     仍要判可重试** ⇒ 本站 `RETRYABLE_ERROR_CODES` 里那一项**保留不动**（只改注释，值域本单不动）。
  // ⇒ 本文件引用的**文档锚全部无需改动**：`docs/data/model.md` §1.7 与 `docs/api/portal.md` §4.1/§5.3
  //   的 `<!-- DRIFT:termination-reason -->` 枚举（十值）、§6.4 的 `run-retryable-error-code` 枚举（五值）
  //   在 0.33.0 上逐项仍与常量一致（同样由上面两条文档断言当场跑绿，不是口头承诺）。
  // 0.40.1 → **0.44.0**（工单 261231-01 / issue #1347 切片 A）抬号时的复核现场（2026-12-31 本 worktree 现跑，
  // 对照面 = `npm pack erix-agent@0.40.1` 解包的 `/tmp/ea0401/package`，tarball `shasum` =
  // `b2afe6f339401e9e33e1d0377866e79eea427f3b`）：
  //   · `diff -u <0.40.1>/src/loop/termination.js <装着的 0.44.0>/src/loop/termination.js` 只有
  //     `finish()` 删「把终态写进状态槽」那一句（上游 #1261 随快照通道退场）⇒ **reason 字面值零变化**
  //     （同一 grep 口径两侧都是九值：`aborted`/`continuation_exhausted`/`end_turn`/`failed`/
  //     `final_guard_unverified`/`judge_done`/`max_rounds_cap`/`no_tool`/`stall`）；
  //   · 同一 typedef 抽取正则现跑：0.40.1 = 九值，0.44.0 = **十一值**（多 `run_id_not_fresh` /
  //     `run_id_occupancy_unknown`，上游 #1263 `run-start-guard.js` 真产出）⇒ 下面不再要求「恰好 9」，
  //     而是**逐名**钉：已登记九值同序 + 多出的恰好是这两个（第三个新值仍红）；
  //   · `diff -rq <0.40.1>/src/providers <装着的>/src/providers` **无输出** ⇒ `RETRYABLE_CODES` 零变化。
  // ⇒ 文档锚（model.md §1.7 / portal.md §4.1・§5.3 的十值枚举与 §6.4 的五值枚举）**本片不动**：本站
  //   `TERMINATION_REASONS` 仍是十值（未收录上述两个），上面两条文档断言当场跑绿。
  const engineEntry = import.meta.resolve('erix-agent'); // …/erix-agent/src/index.js
  const engineRoot = path.resolve(fileURLToPath(engineEntry), '..', '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(engineRoot, 'package.json'), 'utf8'));
  // 常量声明对齐的引擎版本 = 实际安装的引擎版本 = 两处 package.json 的 pin
  assert.equal(pkg.version, ENGINE_VERSION_FOR_TERMINATION_REASONS,
    'erix-agent 版本变了：必须重开 issue 复核 reason 全集，再改常量与文档');
  for (const rel of ['package.json', 'runner/package.json']) {
    const root = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    assert.equal(root.dependencies['erix-agent'], ENGINE_VERSION_FOR_TERMINATION_REASONS, `${rel} 的 pin 与常量不符`);
  }

  const orchestrator = fs.readFileSync(path.join(engineRoot, 'src/loop/orchestrator.js'), 'utf8');
  // typedef 的值必须全部落在常量里。⚠ 0.19.0 起 typedef 从单行（0.18.0 `:511`）改成了多行块
  // （`termination:{` 换行 `* reason:"end_turn"|…`，0.19.0 `:443-444`），所以这里的正则必须容忍
  // `termination:{` 与 `reason:` 之间的换行与 JSDoc 前导 `*`。**断言强度未变**：仍要求逐值落在常量里。
  const typedef = /termination:\{\s*(?:\*\s*)?reason:((?:"[a-z_]+"?\|?)+)/.exec(orchestrator);
  assert.ok(typedef, '引擎 termination typedef 形状变了：重开 issue 复核 reason 全集');
  const jsDocValues = [...typedef[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
  // 0.40.1 上是 9 值；**0.41–0.44 上游 #1263 加了 run-start-guard 的两个拒绝 reason**（现量 11 值）。
  // 本站值域本片**不收录这两个**（接进来要同时动前端双语标签表 + 6 处 DRIFT 文档枚举 + runner 镜像
  // ⇒ 另开一张单），但此处**逐名钉住** ⇒ 出现第三个新值照样红（不靠「放宽到 ≥ 9」糊过去）。
  const STATION_REGISTERED = jsDocValues.filter((v) => TERMINATION_REASONS.includes(v));
  assert.deepEqual(STATION_REGISTERED, [
    'end_turn', 'no_tool', 'stall', 'max_rounds_cap', 'judge_done',
    'continuation_exhausted', 'final_guard_unverified', 'aborted', 'failed',
  ], `typedef 里已登记的那批值与常量/顺序不符：${jsDocValues.join(',')}`);
  assert.deepEqual(jsDocValues.filter((v) => !TERMINATION_REASONS.includes(v)),
    ['run_id_not_fresh', 'run_id_occupancy_unknown'],
    `typedef 多出的 reason 不再是已知那两个（上游 #1263）：${jsDocValues.join(',')}\n`
    + '要么把它们接进本站值域（同时改双语标签 + `docs/data/model.md` §1.7 + `docs/api/portal.md` §4.1/§5.3 + `runner/lib/termination.js`），要么重开 issue 拿掉本行豁免——两种都要写清楚，不许默默放宽。');
  for (const v of STATION_REGISTERED) assert.ok(TERMINATION_REASONS.includes(v), `typedef 值 ${v} 不在常量里`);
  // 未写进 typedef 但会实际产出的 persistence_failed（fail() 里定值 + 挂落盘细节）
  // fail() 里的定值三元：signal.aborted ? "aborted" : persistenceFailure === undefined ? "failed" : "persistence_failed"
  assert.match(orchestrator, /\?\s*"failed"\s*:\s*"persistence_failed"/, '引擎不再产出 persistence_failed？复核常量');
  assert.match(orchestrator, /const reason = signal\?\.aborted/, 'fail() 的 reason 判定形状变了？复核透传口径');
  assert.match(orchestrator, /operation:\s*persistenceFailure\.operation/, '引擎不再挂 operation/phase/sideEffect？复核透传');

  // 上游可重试码集（provider 层）。⚠ 0.33.0 复核（#530 升级片，261115 现查两份 `npm pack` 解包）：
  // `diff -q <0.32>/src/providers/errors.js <0.33>/src/providers/errors.js` **rc=0**（逐字节相同，
  // 本版 `src/providers/` 是**整目录零变更**）
  // ⇒ `RETRYABLE_CODES` 仍是 `timeout` / `rate_limited` / `server` / `disconnect`，本断言一字未改。
  const errors = fs.readFileSync(path.join(engineRoot, 'src/providers/errors.js'), 'utf8');
  const upstream = /RETRYABLE_CODES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(errors);
  assert.ok(upstream, '上游 RETRYABLE_CODES 形状变了：复核 runner 的 retryable 判据');
  const upstreamCodes = [...upstream[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...RUNNER_RETRYABLE_CODES].filter((c) => c !== 'checkpoint_failed').sort(),
    upstreamCodes.sort(), 'runner 可重试码与上游 provider 层不一致');
});
