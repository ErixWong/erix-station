import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COACH_DEFAULT_INTERVAL_MS,
  COACH_ESCALATE_AT,
  COACH_VERDICT_RE,
  effectiveIntervalMs,
  parseCoachVerdict,
  nextAction,
  formatNudge,
  shouldTick,
  deriveCoachState,
  tz8Date,
} from '../src/coach.js';

// ---------- effectiveIntervalMs：退避封顶 4×，取 nudge/fail 较大者（不相乘） ----------
test('effectiveIntervalMs：nudge_count 退避 1×/2×/4×/4×', () => {
  assert.equal(effectiveIntervalMs({ interval_ms: 1_200_000, nudge_count: 0, fail_count: 0 }), 1_200_000);
  assert.equal(effectiveIntervalMs({ interval_ms: 1_200_000, nudge_count: 1, fail_count: 0 }), 2_400_000);
  assert.equal(effectiveIntervalMs({ interval_ms: 1_200_000, nudge_count: 2, fail_count: 0 }), 4_800_000);
  assert.equal(effectiveIntervalMs({ interval_ms: 1_200_000, nudge_count: 5, fail_count: 0 }), 4_800_000);
});

test('effectiveIntervalMs：fail_count 退避、取两者较大而非相乘、非正整数用默认', () => {
  assert.equal(effectiveIntervalMs({ interval_ms: 1_200_000, nudge_count: 0, fail_count: 3 }), 4_800_000);
  // nudge=2(→4×) 与 fail=1(→2×) 取较大 4×，**不是** 4×2=8×
  assert.equal(effectiveIntervalMs({ interval_ms: 1_200_000, nudge_count: 2, fail_count: 1 }), 4_800_000);
  assert.equal(effectiveIntervalMs({ interval_ms: 0, nudge_count: 0, fail_count: 0 }), COACH_DEFAULT_INTERVAL_MS);
});

// ---------- parseCoachVerdict：末行 + 紧邻空行 + 三档机械解析 ----------
test('parseCoachVerdict 正常例 ⇒ verdict + advice', () => {
  assert.deepEqual(
    parseCoachVerdict('建议一句话\n\nCOACH_VERDICT: CONTINUE'),
    { verdict: 'continue', advice: '建议一句话' });
});

test('parseCoachVerdict 缺空行 ⇒ null（第 0 行豁免，此处协议行不在第 0 行）', () => {
  assert.deepEqual(parseCoachVerdict('建议\nCOACH_VERDICT: DONE'), { verdict: null, advice: '' });
});

test('parseCoachVerdict 无协议行 ⇒ null', () => {
  assert.deepEqual(parseCoachVerdict('随便说说'), { verdict: null, advice: '' });
});

test('parseCoachVerdict 两条协议行取最后一条', () => {
  const r = parseCoachVerdict('前一条建议\n\nCOACH_VERDICT: CONTINUE\n\nCOACH_VERDICT: BLOCKED');
  assert.equal(r.verdict, 'blocked');
});

test('parseCoachVerdict 协议行后有页脚仍成立', () => {
  assert.deepEqual(
    parseCoachVerdict('a\n\nCOACH_VERDICT: DONE\n\nSession file: x'),
    { verdict: 'done', advice: 'a' });
});

test('parseCoachVerdict CRLF + 行尾空白仍成立（模型输出常态）', () => {
  assert.deepEqual(
    parseCoachVerdict('建议\r\n\r\nCOACH_VERDICT: DONE  \r\n'),
    { verdict: 'done', advice: '建议' });
});

test('parseCoachVerdict 协议行前有空行但行内带缩进 ⇒ 仍成立（只 trim 首尾）', () => {
  assert.deepEqual(
    parseCoachVerdict('建议\n\n  COACH_VERDICT: BLOCKED'),
    { verdict: 'blocked', advice: '建议' });
});

test('parseCoachVerdict 小写不匹配（大小写敏感）⇒ null', () => {
  assert.equal(parseCoachVerdict('x\n\ncoach_verdict: done').verdict, null);
});

test('parseCoachVerdict advice 超 500 字截到 500', () => {
  const long = '字'.repeat(600);
  const r = parseCoachVerdict(`${long}\n\nCOACH_VERDICT: CONTINUE`);
  assert.equal(r.verdict, 'continue');
  assert.equal(r.advice.length, 500);
});

test('COACH_VERDICT_RE 严格整行（锚定 + 仅三档）', () => {
  assert.ok(COACH_VERDICT_RE.test('COACH_VERDICT: DONE'));
  assert.ok(!COACH_VERDICT_RE.test(' COACH_VERDICT: DONE'));   // 前导空格
  assert.ok(!COACH_VERDICT_RE.test('COACH_VERDICT: DONE 尾注')); // 后缀
  assert.ok(!COACH_VERDICT_RE.test('COACH_VERDICT: UNKNOWN'));
});

// ---------- nextAction：先判后说的动作决策 ----------
test('nextAction：sleep / blocked / nudge / escalate 四路', () => {
  assert.equal(nextAction({ verdict: 'done' }), 'sleep');
  assert.equal(nextAction({ verdict: 'blocked' }), 'blocked');
  assert.equal(nextAction({ verdict: 'continue', nudgeCount: 5 }), 'nudge');
  assert.equal(nextAction({ verdict: 'continue', nudgeCount: 6 }), 'escalate');
});

test('nextAction：null 判定未达阈值 nudge、达阈值 escalate', () => {
  assert.equal(nextAction({ verdict: null, nudgeCount: 0 }), 'nudge');
  assert.equal(nextAction({ verdict: null, nudgeCount: 6 }), 'escalate');
  assert.equal(COACH_ESCALATE_AT, 6);
});

// ---------- formatNudge：§6.2 整段逐字 + advice 为空退化 ----------
test('formatNudge：有 advice 整段逐字', () => {
  assert.equal(
    formatNudge({ minutes: 12, advice: '把 A 文件的 B 函数补完' }),
    '【教练·自动】本会话已空闲 12 分钟。判定：还有未完成项——把 A 文件的 B 函数补完\n'
    + '请直接推进这一项（改文件 / 跑命令），不要只复述计划。若这一步需要人定，说明卡点并停下。');
});

test('formatNudge：advice 为空退化为「还有未完成项。」且不含协议串', () => {
  const both = [
    formatNudge({ minutes: 12, advice: '把 A 文件的 B 函数补完' }),
    formatNudge({ minutes: 7, advice: '' }),
  ];
  assert.equal(
    both[1],
    '【教练·自动】本会话已空闲 7 分钟。判定：还有未完成项。\n'
    + '请直接推进这一项（改文件 / 跑命令），不要只复述计划。若这一步需要人定，说明卡点并停下。');
  for (const s of both) assert.ok(!s.includes('COACH_VERDICT'));
});

// ---------- shouldTick：全过基线 + 逐条破坏（12 条） ----------
function baseCtx(over = {}) {
  const now = Date.UTC(2026, 10, 30, 12, 0, 0);
  const coach = {
    enabled: true, interval_ms: 1_200_000, nudge_count: 0, fail_count: 0,
    nudged_day: null, nudged_day_count: 0,
  };
  return {
    now,
    coach,
    lastRunEndedAt: now - 1_200_000, // 恰好到点
    hasActiveRun: false,
    hasQueuedInput: false,
    hasContainer: true,
    sessionActive: true,
    userActive: true,
    isHumanSession: true,
    judgingAt: null,
    userNudgesToday: 0,
    ...over,
  };
}

test('shouldTick：全过基线 ⇒ true', () => {
  assert.equal(shouldTick(baseCtx()), true);
});

test('shouldTick：逐条破坏 ⇒ 各 false（12 条）', () => {
  assert.equal(shouldTick(baseCtx({ coach: { ...baseCtx().coach, enabled: false } })), false); // 关着
  assert.equal(shouldTick(baseCtx({ sessionActive: false })), false);
  assert.equal(shouldTick(baseCtx({ userActive: false })), false);
  assert.equal(shouldTick(baseCtx({ isHumanSession: false })), false);
  assert.equal(shouldTick(baseCtx({ hasContainer: false })), false);
  assert.equal(shouldTick(baseCtx({ hasActiveRun: true })), false);
  assert.equal(shouldTick(baseCtx({ hasActiveChildRun: true })), false); // #1303 T10：活跃子 run 也算忙
  assert.equal(shouldTick(baseCtx({ hasQueuedInput: true })), false);
  assert.equal(shouldTick(baseCtx({ judgingAt: baseCtx().now - 1_000 })), false); // 租约内
  assert.equal(shouldTick(baseCtx({ lastRunEndedAt: null })), false);
  assert.equal(shouldTick(baseCtx({ lastRunEndedAt: baseCtx().now - 1_199_999 })), false); // 差 1ms
  assert.equal(
    shouldTick(baseCtx({ coach: { ...baseCtx().coach, nudged_day: tz8Date(baseCtx().now), nudged_day_count: 20 } })),
    false); // 会话当日 20 次
  assert.equal(shouldTick(baseCtx({ userNudgesToday: 60 })), false); // 用户当日 60 次
});

// ---------- deriveCoachState：§11 优先级逐条 ----------
test('deriveCoachState：off 的两种输入', () => {
  assert.equal(deriveCoachState({ coach: null, now: 1, nextCheckAt: 1 }), 'off');
  assert.equal(
    deriveCoachState({ coach: { enabled: false, disabled_reason: 'user_off' }, now: 1, nextCheckAt: 1 }), 'off');
});

test('deriveCoachState：disabled_reason 六个自动关原因（优先于 checking/degraded）', () => {
  const now = Date.UTC(2026, 10, 30, 12, 0, 0);
  for (const r of ['done', 'blocked', 'escalated', 'user_stop', 'archived', 'degraded']) {
    // 即使 judging_at 很新，disabled_reason 仍先命中（步骤 2 在步骤 3 前）
    assert.equal(
      deriveCoachState({ coach: { enabled: false, disabled_reason: r, judging_at: now - 1 }, now, nextCheckAt: now }),
      r);
  }
});

test('deriveCoachState：刚建的行（从没 tick 过）⇒ waiting，不是 degraded（开关一开就显示"判定不可用"是说谎）', () => {
  const now = 1_000_000;
  assert.equal(deriveCoachState({
    coach: { enabled: true, disabled_reason: null, ticked_at: null, created_at: now - 5_000 },
    now, nextCheckAt: now + 600_000,
  }), 'waiting');
  // 建了超过 3 分钟仍没 tick ⇒ 循环没在跑
  assert.equal(deriveCoachState({
    coach: { enabled: true, disabled_reason: null, ticked_at: null, created_at: now - 600_000 },
    now, nextCheckAt: now + 600_000,
  }), 'degraded');
});

test('deriveCoachState：enabled=false 且原因缺失（脏行）⇒ off，不显示成已武装', () => {
  assert.equal(deriveCoachState({ coach: { enabled: false, disabled_reason: null }, now: 1_000_000, nextCheckAt: 2_000_000 }), 'off');
});

test('deriveCoachState：enabled 分支 checking / degraded / waiting / due', () => {
  const now = Date.UTC(2026, 10, 30, 12, 0, 0);
  assert.equal(
    deriveCoachState({ coach: { enabled: true, judging_at: now - 1_000, ticked_at: now }, now, nextCheckAt: now }),
    'checking');
  assert.equal(
    deriveCoachState({ coach: { enabled: true, ticked_at: now - 181_000 }, now, nextCheckAt: now }), 'degraded');
  assert.equal(
    deriveCoachState({ coach: { enabled: true, ticked_at: null }, now, nextCheckAt: now }), 'degraded');
  assert.equal(
    deriveCoachState({ coach: { enabled: true, ticked_at: now }, now, nextCheckAt: now + 60_000 }), 'waiting');
  assert.equal(
    deriveCoachState({ coach: { enabled: true, ticked_at: now }, now, nextCheckAt: now - 1 }), 'due');
  // issue #1157：还没有终态 run（nextCheckAt=null）⇒ waiting，不是 due（Number(null)===0 会落进 due）
  assert.equal(
    deriveCoachState({ coach: { enabled: true, ticked_at: now }, now, nextCheckAt: null }), 'waiting');
  assert.equal(
    deriveCoachState({ coach: { enabled: true, ticked_at: now }, now, nextCheckAt: undefined }), 'waiting');
});

// ---------- tz8Date：UTC+8 日桶 ----------
test('tz8Date：跨 UTC+8 零点的边界', () => {
  assert.equal(tz8Date(Date.UTC(2026, 10, 30, 16, 0, 0)), '2026-12-01'); // = UTC+8 的 12-01 00:00
  assert.equal(tz8Date(Date.UTC(2026, 10, 30, 15, 59, 0)), '2026-11-30');
});
