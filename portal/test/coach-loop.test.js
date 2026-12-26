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
import { COACH_CANDIDATE_SQL, COACH_HEARTBEAT_SQL, startCoachLoop } from '../src/coach-loop.js';
import { formatNudge, tz8Date } from '../src/coach.js';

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

// ---------- resolveJudgeStub：两把门同开才桩（不靠 NODE_ENV） ----------
test('resolveJudgeStub：缺 allow 旗标 ⇒ null（即便给了合法桩值）', () => {
  assert.equal(resolveJudgeStub({ COACH_JUDGE_STUB: 'done' }), null);
});

test('resolveJudgeStub：两把门同开 ⇒ 返回桩值（done / garbage）', () => {
  assert.equal(resolveJudgeStub({ COACH_JUDGE_STUB: 'done', ERIX_COACH_ALLOW_STUB: '1' }), 'done');
  assert.equal(resolveJudgeStub({ COACH_JUDGE_STUB: 'garbage', ERIX_COACH_ALLOW_STUB: '1' }), 'garbage');
});

test('resolveJudgeStub：只开 allow 旗标但没给桩值 ⇒ null；非法桩值 ⇒ null', () => {
  assert.equal(resolveJudgeStub({ ERIX_COACH_ALLOW_STUB: '1' }), null);
  assert.equal(resolveJudgeStub({ COACH_JUDGE_STUB: 'nope', ERIX_COACH_ALLOW_STUB: '1' }), null);
});

test('resolveJudgeStub：NODE_ENV=production 不再是门（有 allow 旗标照样能桩）', () => {
  assert.equal(resolveJudgeStub({ NODE_ENV: 'production', COACH_JUDGE_STUB: 'blocked', ERIX_COACH_ALLOW_STUB: '1' }), 'blocked');
  assert.equal(resolveJudgeStub({ NODE_ENV: 'production', COACH_JUDGE_STUB: 'done' }), null); // 缺 allow
});

// ---------- 桩命中：judgeOnce 不调模型（provider=null 也不抛），garbage ⇒ verdict null ----------
test('judgeOnce 桩命中：不调模型（provider 为 null），done ⇒ verdict "done"、raw "stub"', async () => {
  const r = await judgeOnce({ provider: null, evidence: 'x', env: { COACH_JUDGE_STUB: 'done', ERIX_COACH_ALLOW_STUB: '1' } });
  assert.equal(r.verdict, 'done');
  assert.equal(r.raw, 'stub');
  assert.match(r.advice, /（stub）/);
});

test('judgeOnce 桩 garbage ⇒ verdict null、advice 非空、error 空', async () => {
  const r = await judgeOnce({ provider: null, evidence: 'x', env: { COACH_JUDGE_STUB: 'garbage', ERIX_COACH_ALLOW_STUB: '1' } });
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

// ---------- #1162：system 提示词可注入，但只影响 messages[0]，不改输出契约 ----------
test('#1162 judgeOnce 注入 systemPrompt ⇒ 作为 system 消息发给模型（messages[0].content）', async () => {
  const seen = [];
  const fetchImpl = async (_url, opts) => {
    seen.push(JSON.parse(opts.body));
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '继续。\n\nCOACH_VERDICT: CONTINUE' } }] }),
    };
  };
  const custom = '自定义判官：只看测试与 git。';
  const r = await judgeOnce({
    provider: { base_url: 'http://x/v1', api_key: 'sk-aaaaaaaaaaaa', model: 'm' },
    evidence: 'e', fetchImpl, env: {}, systemPrompt: custom,
  });
  assert.equal(r.verdict, 'continue');
  assert.ok(seen.length >= 1, 'fetch 应被调用');
  assert.equal(seen[0].messages[0].role, 'system');
  assert.equal(seen[0].messages[0].content, custom, '注入的 systemPrompt 逐字进了 messages[0]');
  // 契约不因 system 换了而变：user 消息里仍有末行协议
  assert.ok(seen[0].messages[1].content.includes('COACH_VERDICT: DONE|CONTINUE|BLOCKED'));
});

test('#1162 judgeOnce 不传 systemPrompt ⇒ messages[0].content 逐字等于 JUDGE_SYSTEM_PROMPT（内置默认不变）', async () => {
  const seen = [];
  const fetchImpl = async (_url, opts) => {
    seen.push(JSON.parse(opts.body));
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: 'COACH_VERDICT: DONE' } }] }),
    };
  };
  const r = await judgeOnce({
    provider: { base_url: 'http://x/v1', api_key: 'sk-aaaaaaaaaaaa', model: 'm' },
    evidence: 'e', fetchImpl, env: {},
  });
  assert.equal(r.verdict, 'done');
  assert.equal(seen[0].messages[0].content, JUDGE_SYSTEM_PROMPT, '缺省 system 逐字等于内置默认（四句钉子串）');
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

// ============================================================================
// 循环状态机（工单 §6 的 13 格 + 形状钉）：全部用注入 deps，不碰 DB / 网络 / 真模型。
// ============================================================================
const SILENT = { log() {}, info() {}, warn() {}, error() {} };
const NOW = Date.parse('2026-01-01T00:00:00.000Z'); // 固定「现在」

// 一条「到点、闸门全过」的候选行（ended_at = 1h 前 > 20min 生效间隔 ⇒ 应判）。
function candidate(over = {}) {
  return {
    session_id: 's1', user_id: 'u1', cwd: '/w', title: '会话T',
    interval_ms: 1_200_000, nudge_count: 0, fail_count: 0,
    nudged_day: null, nudged_day_count: 0, judging_at: null, ticked_at: null,
    ended_at: NOW - 3_600_000, termination: { reason: 'completed' },
    ...over,
  };
}

// 假 deps 工厂：所有 DB/模型效应改一个 state 镜像 + 记录调用，逐格断言。
function harness({ cand = candidate(), judgeResult, judgeThrows, userNudgesToday = 0, casGuard = true, casNudge = true, acquireLease = true, postMessageThrows } = {}) {
  const calls = { ticked: [], tickedAll: 0, disabled: [], fails: [], nudges: [], notifications: [], checked: [], releases: 0, posts: [], judgeCalls: 0 };
  const state = { nudge_count: cand.nudge_count, fail_count: cand.fail_count };
  const deps = {
    log: SILENT,
    now: () => NOW,
    loadCandidates: async () => [cand],
    loadUserNudgesToday: async () => new Map([[cand.user_id, userNudgesToday]]),
    loadEvidence: async () => ({ userTurns: ['u1轮'], assistantText: '助手正文', lastRun: { termination: cand.termination, ended_at: cand.ended_at }, gitLight: null }),
    judge: async () => {
      calls.judgeCalls += 1;
      if (judgeThrows) throw judgeThrows;
      return judgeResult ?? { verdict: 'continue', advice: '去跑那条测试', raw: '', error: null };
    },
    postMessage: async (a) => {
      calls.posts.push(a);
      if (postMessageThrows) throw postMessageThrows;
    },
    notify: async (a) => { calls.notifications.push(a); },
    acquireLease: async () => acquireLease,
    releaseLease: async () => { calls.releases += 1; },
    markTicked: async (id) => { calls.ticked.push(id); },
    markAllTicked: async () => { calls.tickedAll += 1; },
    casGuard: async () => casGuard,
    casNudge: async (_c, { today, advice }) => { calls.nudges.push({ today, advice }); if (casNudge) { state.nudge_count += 1; state.fail_count = 0; } return casNudge; },
    disableCoach: async (id, reason) => { calls.disabled.push({ id, reason }); },
    recordJudgeFail: async ({ sessionId, lastError, lastVerdict }) => { calls.fails.push({ sessionId, lastError, lastVerdict }); state.fail_count += 1; },
    markChecked: async (id) => { calls.checked.push(id); },
  };
  return { calls, state, deps, run: () => startCoachLoop(null, {}, deps).tick() };
}

// 1 —— 空闲到点 ⇒ 投一条、nudge_count=1、fail_count=0、formatNudge 正文进 postMessage
test('1 空闲到点 ⇒ 投督促、nudge_count=1、fail_count=0', async () => {
  const h = harness();
  await h.run();
  assert.equal(h.calls.posts.length, 1, '应投一条');
  assert.equal(h.state.nudge_count, 1);
  assert.equal(h.state.fail_count, 0);
  const minutes = Math.max(1, Math.floor((NOW - (NOW - 3_600_000)) / 60_000));
  assert.equal(h.calls.posts[0].content, formatNudge({ minutes, advice: '去跑那条测试' }));
  assert.equal(h.calls.posts[0].triggerKind, 'synthetic');
  assert.equal(h.calls.posts[0].synthetic, true);
  assert.ok(h.calls.checked.includes('s1'), '判出结果后写 checked_at');
  assert.equal(h.calls.releases, 1, '释放租约');
});

// 2 —— 有活跃 run ⇒ 不投，但 markTicked 被调
test('2 有活跃 run ⇒ 不投（judge 不调），但 markTicked 被调', async () => {
  const h = harness({ cand: candidate({ has_active_run: true }) });
  await h.run();
  assert.equal(h.calls.posts.length, 0);
  assert.equal(h.calls.judgeCalls, 0);
  assert.deepEqual(h.calls.ticked, ['s1']);
});

// 3 —— 有排队输入 ⇒ 不投
test('3 有排队输入 ⇒ 不投', async () => {
  const h = harness({ cand: candidate({ has_queued_input: true }) });
  await h.run();
  assert.equal(h.calls.posts.length, 0);
});

// 4 —— DONE ⇒ 关 + disabled_reason='done' + 通知（titleKey 钉字面）
test('4 DONE ⇒ 关 done + 通知 notifications.coachDone（不投）', async () => {
  const h = harness({ judgeResult: { verdict: 'done', advice: '', raw: '', error: null } });
  await h.run();
  assert.equal(h.calls.posts.length, 0);
  assert.deepEqual(h.calls.disabled, [{ id: 's1', reason: 'done' }]);
  assert.equal(h.calls.notifications[0].titleKey, 'notifications.coachDone');
});

// 5 —— BLOCKED ⇒ 关 + blocked + 通知
test('5 BLOCKED ⇒ 关 blocked + 通知 notifications.coachBlocked', async () => {
  const h = harness({ judgeResult: { verdict: 'blocked', advice: '等人定', raw: '', error: null } });
  await h.run();
  assert.deepEqual(h.calls.disabled, [{ id: 's1', reason: 'blocked' }]);
  assert.equal(h.calls.notifications[0].titleKey, 'notifications.coachBlocked');
});

// 6 —— 判官抛错 ⇒ 不投 + fail_count=1 + last_error（首次失败不关）
test('6 判官抛错 ⇒ 不投、fail_count=1、记 last_error、不关', async () => {
  const h = harness({ judgeThrows: Object.assign(new Error('boom'), { code: 'llm_upstream_failed' }) });
  await h.run();
  assert.equal(h.calls.posts.length, 0);
  assert.equal(h.state.fail_count, 1);
  assert.equal(h.calls.fails[0].lastError, 'llm_upstream_failed');
  assert.equal(h.calls.fails[0].lastVerdict, 'unclassified');
  assert.equal(h.calls.disabled.length, 0);
});

// 7 —— 连续 2 次失败 ⇒ 关 + degraded + 通知
test('7 连续 2 次失败（fail_count=1 再失败）⇒ 关 degraded + 通知', async () => {
  const h = harness({ cand: candidate({ fail_count: 1 }), judgeThrows: new Error('up') });
  await h.run();
  assert.deepEqual(h.calls.disabled, [{ id: 's1', reason: 'degraded' }]);
  assert.equal(h.calls.notifications[0].titleKey, 'notifications.coachDegraded');
});

// 8 —— postMessage 抛 409 run_in_progress ⇒ 静默跳过、fail_count 与 nudge_count 都不变
test('8 postMessage 409 run_in_progress ⇒ 静默跳过、fail/nudge 都不变、不关', async () => {
  const h = harness({ postMessageThrows: Object.assign(new Error('active run'), { code: 'run_in_progress' }) });
  await h.run();
  assert.equal(h.state.nudge_count, 0);
  assert.equal(h.state.fail_count, 0);
  assert.equal(h.calls.nudges.length, 0, 'CAS 记账未跑');
  assert.equal(h.calls.fails.length, 0, '不计失败');
  assert.equal(h.calls.disabled.length, 0);
});

// 9 —— 会话日上限 ⇒ 不投且不关
test('9 会话日上限（nudged_day=今天 且 =20）⇒ 不投且不关', async () => {
  const h = harness({ cand: candidate({ nudged_day: tz8Date(NOW), nudged_day_count: 20 }) });
  await h.run();
  assert.equal(h.calls.posts.length, 0);
  assert.equal(h.calls.disabled.length, 0);
  assert.equal(h.calls.judgeCalls, 0);
});

// 10 —— 用户日上限 ⇒ 不投且不关
test('10 用户日上限（loadUserNudgesToday=60）⇒ 不投且不关', async () => {
  const h = harness({ userNudgesToday: 60 });
  await h.run();
  assert.equal(h.calls.posts.length, 0);
  assert.equal(h.calls.disabled.length, 0);
  assert.equal(h.calls.judgeCalls, 0);
});

// 11 —— 连续 6 次 CONTINUE（nudge_count=6）⇒ 关 + escalated + 通知
test('11 nudge_count=6 ⇒ 关 escalated + 通知 notifications.coachEscalated', async () => {
  const h = harness({ cand: candidate({ nudge_count: 6, ended_at: NOW - 5_000_000 }) }); // nudge_count=6 → 退避 80min，故 ended_at 拉远到 ~83min
  await h.run();
  assert.equal(h.calls.posts.length, 0);
  assert.deepEqual(h.calls.disabled, [{ id: 's1', reason: 'escalated' }]);
  assert.equal(h.calls.notifications[0].titleKey, 'notifications.coachEscalated');
});

// 12 —— 抢租约失败 ⇒ 不判、不投（judge 一次都没被调）
test('12 抢租约失败 ⇒ 不判不投（judge 未被调），仍写 ticked_at', async () => {
  const h = harness({ acquireLease: false });
  await h.run();
  assert.equal(h.calls.judgeCalls, 0);
  assert.equal(h.calls.posts.length, 0);
  assert.equal(h.calls.releases, 0, '没抢到就不该释放');
  assert.deepEqual(h.calls.ticked, ['s1']);
});

// 13 —— 投递前 CAS 失败（返回 0 行）⇒ 不投、不计账
test('13 投递前 CAS 失败 ⇒ 不投、不计账、不关', async () => {
  const h = harness({ casGuard: false });
  await h.run();
  assert.equal(h.calls.posts.length, 0, 'CAS 挡下 ⇒ 不投');
  assert.equal(h.calls.nudges.length, 0);
  assert.equal(h.state.nudge_count, 0);
  assert.equal(h.calls.disabled.length, 0);
});

// 形状钉 —— COACH_CANDIDATE_SQL 必含 8 个关键片段（含 #1299 的 s.kind = 'main'：子会话不进教练候选）
test('COACH_CANDIDATE_SQL 形状钉（8 个关键片段齐备）', () => {
  for (const frag of [
    "u.status = 'active'", "s.origin = 'human'", "s.kind = 'main'", 'FROM containers ct',
    'queued_inputs', "interval '5 minutes'", 'ORDER BY r.ended_at ASC', 'LIMIT 5',
  ]) {
    assert.ok(COACH_CANDIDATE_SQL.includes(frag), `候选 SQL 缺片段：${frag}`);
  }
});

// 14 —— issue #1157 缺陷 B：心跳与候选筛选解耦——候选为空的一拍也要写 ticked_at
// （候选 SQL 带间隔闸 + LIMIT 5，只靠 per-session 的 markTicked 会让没到点的会话永远 NULL
//   ⇒ 3 分钟后健康槽必判 degraded；设计稿 §3：ticked_at 每拍都写，被闸挡下的也算）
// 14b —— 心跳 SQL 形状钉 + 候选查询挂了就不算「循环看过」（issue #1157）
test('14b COACH_HEARTBEAT_SQL 形状钉：只刷 enabled 行的 ticked_at / updated_at', () => {
  for (const frag of ['UPDATE session_coach SET ticked_at = now()', 'updated_at = now()', 'WHERE enabled']) {
    assert.ok(COACH_HEARTBEAT_SQL.includes(frag), `心跳 SQL 缺片段：${frag}`);
  }
});

test('14c 候选查询抛错 ⇒ 本轮不写心跳（循环没看成，不算健康）', async () => {
  const h = harness();
  h.deps.loadCandidates = async () => { throw new Error('db down'); };
  await h.run();
  assert.equal(h.calls.tickedAll, 0, '候选查询挂了就不该刷心跳（否则真故障被心跳掩盖）');
});

test('14 候选为空（没到点）的一拍 ⇒ 仍写心跳（markAllTicked 被调一次），不判定、不投', async () => {
  const h = harness();
  h.deps.loadCandidates = async () => [];
  await h.run();
  assert.equal(h.calls.tickedAll, 1, '每拍必须刷一次心跳，与有没有候选无关');
  assert.equal(h.calls.judgeCalls, 0);
  assert.equal(h.calls.posts.length, 0);
  assert.equal(h.calls.ticked.length, 0);
});

// 评审 #1 回归钉：证据包必须吃**真实返回形状**（`{messageId,seq,text,source}`），不是 `{content}`。
// 这两条红过：读侧取 `t.content` ⇒ 用户轮全空；助手正文传对象 ⇒ 渲染成 `[object Object]`，判官等于瞎判。
test('buildEvidencePack：吃真实返回形状（{text} / 字符串），不得出现 [object Object] 或空用户轮', () => {
  const pack = buildEvidencePack({
    title: 'Chat', cwd: '~/projects/demo',
    userTurns: [
      { messageId: 'm1', seq: 1, text: '第一条用户话', source: 'transcript' },
      { messageId: 'm2', seq: 3, text: '第二条用户话', source: 'transcript' },
    ],
    assistantText: '助手最后一句正文',
    lastRun: { termination: { reason: 'end_turn' }, ended_at: '2026-11-30T00:00:00Z' },
    gitLight: null,
    coach: { nudge_count: 1, nudged_day: '2026-11-30', nudged_day_count: 1 },
  });
  assert.ok(pack.includes('第一条用户话') && pack.includes('第二条用户话'), '用户轮正文必须在证据包里');
  assert.ok(pack.includes('助手最后一句正文'), '助手正文必须在证据包里');
  assert.equal(pack.includes('[object Object]'), false, '不许把对象渲染进证据包');
  assert.equal(pack.includes('【最近用户轮】无'), false, '有用户轮时不许写「无」');
});
