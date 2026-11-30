// portal/test/coach-loop.test.js —— 进度教练判定器 + 循环的用例（issue #974，设计稿 §13.1）。
//
// 纪律：全部用**注入的 deps**，不碰 DB / 网络 / 真模型。判定用桩（`COACH_JUDGE_STUB` / 注入的 `judge`），
// 不许靠"让模型恰好判 CONTINUE"。跑法：`node --test portal/test/coach-loop.test.js`。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COACH_MAX_BRIEF_BYTES,
  JUDGE_SYSTEM_PROMPT,
  buildEvidencePack,
  buildJudgePrompt,
  resolveJudgeStub,
  judgeOnce,
} from '../src/coach-judge.js';

// ---------- §3.1 判定器提示词钉子串（四句，逐字） ----------
test('JUDGE_SYSTEM_PROMPT 含 §3.1 四句钉子串（逐字）', () => {
  for (const s of [
    '你是判定器，不干活，只判定。',
    '默认判 DONE：找不出具体的未完成项就判 DONE。「可以更好」「建议补测试」「还能优化」一律不算活。',
    '判 CONTINUE 必须能说出证据：哪个文件 / 哪条命令 / 哪一项。说不出就判 DONE。',
    '最后一行必须是 COACH_VERDICT: 加空格加 DONE|CONTINUE|BLOCKED 之一，且紧邻前一行必须是空行；这一行之后不许再写东西。',
  ]) {
    assert.ok(JUDGE_SYSTEM_PROMPT.includes(s), `缺少钉子串：${s}`);
  }
});

// ---------- resolveJudgeStub：仅非 production 读桩；production 恒 null；非法值 ⇒ null ----------
test('resolveJudgeStub：production 恒 null（即便设了桩）', () => {
  assert.equal(resolveJudgeStub({ NODE_ENV: 'production', COACH_JUDGE_STUB: 'done' }), null);
  assert.equal(resolveJudgeStub({ NODE_ENV: 'production', COACH_JUDGE_STUB: 'garbage' }), null);
});

test('resolveJudgeStub：COACH_JUDGE_STUB=garbage ⇒ "garbage"；四值合法、其它 ⇒ null', () => {
  assert.equal(resolveJudgeStub({ NODE_ENV: 'test', COACH_JUDGE_STUB: 'garbage' }), 'garbage');
  for (const v of ['done', 'continue', 'blocked', 'garbage']) {
    assert.equal(resolveJudgeStub({ NODE_ENV: 'test', COACH_JUDGE_STUB: v }), v);
  }
  assert.equal(resolveJudgeStub({ NODE_ENV: 'test', COACH_JUDGE_STUB: 'nope' }), null);
  assert.equal(resolveJudgeStub({ NODE_ENV: 'test' }), null);
});

// ---------- 桩命中：judgeOnce 不调模型（provider=null 也不抛），garbage ⇒ verdict null ----------
test('judgeOnce 桩命中：不调模型（provider 为 null），done ⇒ verdict "done"、raw "stub"', async () => {
  const r = await judgeOnce({ provider: null, evidence: 'x', env: { COACH_JUDGE_STUB: 'done' } });
  assert.equal(r.verdict, 'done');
  assert.equal(r.raw, 'stub');
  assert.match(r.advice, /（stub）/);
});

test('judgeOnce 桩 garbage ⇒ verdict null、advice 非空、error 空', async () => {
  const r = await judgeOnce({ provider: null, evidence: 'x', env: { COACH_JUDGE_STUB: 'garbage' } });
  assert.equal(r.verdict, null);
  assert.ok(r.advice.length > 0);
  assert.equal(r.error, null);
});

// ---------- 判官调用失败 ⇒ 不抛，收敛成 {verdict:null, error} ----------
test('judgeOnce：无 provider（非桩）⇒ 不抛，error 记 llm_not_configured', async () => {
  const r = await judgeOnce({ provider: null, evidence: 'x', env: {} });
  assert.equal(r.verdict, null);
  assert.equal(r.raw, '');
  assert.match(String(r.error), /llm_not_configured/);
});

test('judgeOnce：模型输出合协议 ⇒ 解析出 verdict/advice；fetch 注入假实现', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content: '继续跑测试。\n\nCOACH_VERDICT: CONTINUE' } }] }),
  });
  const r = await judgeOnce({
    provider: { base_url: 'http://x/v1', api_key: 'sk-aaaaaaaaaaaa', model: 'm' },
    evidence: 'e', fetchImpl, env: {},
  });
  assert.equal(r.verdict, 'continue');
  assert.equal(r.advice, '继续跑测试。');
});

// ---------- 证据包：总量 ≤ 8 KiB；超限截断并标注 ----------
test('buildEvidencePack：小输入含全部证据字段；git=null ⇒ 写"无 git 证据"', () => {
  const ev = buildEvidencePack({
    title: 't', cwd: '/w', userTurns: ['a', 'b', 'c'], assistantText: 'A',
    lastRun: { termination: { reason: 'completed' }, ended_at: '2026-01-01T00:00:00Z' },
    gitLight: null, coach: { nudged_day: '2026-01-01', nudged_day_count: 3, last_verdict: 'continue', last_advice: 'x' },
  });
  assert.ok(ev.includes('t') && ev.includes('/w') && ev.includes('A'));
  assert.ok(ev.includes('completed') && ev.includes('无 git 证据'));
  assert.ok(ev.includes('3') && ev.includes('上次判定=continue'));
});

test('buildEvidencePack：git 两形状皆可表达（light/repos/partial 透传）', () => {
  const ev = buildEvidencePack({
    cwd: '/w', gitLight: { light: 'red', partial: true, repos: [{ name: 'r1', dirty: 2, untracked: 1 }] },
  });
  assert.ok(ev.includes('red') && ev.includes('partial') && ev.includes('r1') && ev.includes('dirty=2'));
});

test('buildEvidencePack：超 8 KiB 截断并在尾部标注（且不超过上限）', () => {
  const big = '字'.repeat(6000); // 每字 3 字节 ⇒ ~18 KiB 正文
  const ev = buildEvidencePack({ assistantText: big, userTurns: [big] });
  assert.ok(Buffer.byteLength(ev, 'utf8') <= COACH_MAX_BRIEF_BYTES, '证据包必须 ≤ 8 KiB');
  assert.ok(ev.endsWith('…（已截断）'), '尾部必须标注已截断');
});

test('buildJudgePrompt：含证据 + 末行输出契约', () => {
  const p = buildJudgePrompt('EVIDENCE_BODY');
  assert.ok(p.includes('EVIDENCE_BODY'));
  assert.ok(p.includes('COACH_VERDICT: DONE|CONTINUE|BLOCKED'));
});
