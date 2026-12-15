// issue #1177 第二片（portal 侧）：教练**判官建议正文**跟随会话属主的 `users.locale`。
//
// 钉两件事（缺一不可，理由同 `runner/test/engine-locale-knobs.test.js` 的 #693-5）：
//   ① 纯函数 `coachJudgeLocaleSection` 的三档取值 + 文案三要素（少了第 ② 条就是**翻译判决行**，
//      `coach.js:21` 的 `COACH_VERDICT_RE` 逐字匹配 ⇒ 判一次失败一次，且失败长得很像「模型乱答」）；
//   ② 调用点（`coach-loop.js` 的默认 judge）真的按 `candidate.user_id` 现查 locale，并把该段
//      拼在 `systemPrompt`（含管理台覆写正文）**之后**——拼在前面就没有覆盖力。
//
// 纪律：全部走注入（假 pool + 假 fetch），不打 DB / 真模型。
// 跑法：`node --test portal/test/coach-locale.test.js`。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { coachJudgeLocaleSection } from '../src/coach-locale.js';
import { JUDGE_SYSTEM_PROMPT } from '../src/coach-judge.js';
import { COACH_VERDICT_RE, parseCoachVerdict } from '../src/coach.js';
import { makeDefaultDeps } from '../src/coach-loop.js';

const ADMIN_BODY = '【管理台覆写正文】你是判定器……（这段可配，今天通篇中文）';
const MODEL_REPLY = '下一步：把 runner 的单测补上\n\nCOACH_VERDICT: CONTINUE';

// ────────────── ① 纯函数三档 ──────────────

test('#1177-P1 zh-CN / en ⇒ 以 \\n\\n 起头的一段；未设 / 脏值 ⇒ 空串（不注入）', () => {
  for (const locale of ['zh-CN', 'en']) {
    const sec = coachJudgeLocaleSection(locale);
    assert.ok(sec.startsWith('\n\n'), `${locale}：必须以 \\n\\n 起头，才能排在覆写正文之后`);
    assert.ok(sec.length > 40, `${locale}：不能是一句空话`);
  }
  for (const v of [null, undefined, '', 'fr', 'ZH-cn', 'en-GB', 42, {}, []]) {
    assert.equal(coachJudgeLocaleSection(v), '', `locale=${JSON.stringify(v)} 必须不追加（逐字节等于今天）`);
  }
});

test('#1177-P2 文案三要素逐条在场（第一行 only / 判决行一字不变 / 优先声明）', () => {
  const zh = coachJudgeLocaleSection('zh-CN');
  assert.ok(zh.includes('第一行建议正文'), 'zh：必须说清只改第一行建议正文');
  assert.ok(zh.includes('判决行') && zh.includes('空行') && zh.includes('输出格式'), 'zh：判决行/空行/格式一字不变要说全');
  assert.ok(zh.includes('优先于'), 'zh：必须有「优先于上文任何语言措辞」的声明');

  const en = coachJudgeLocaleSection('en');
  assert.ok(/first line/i.test(en), 'en：必须说清只改第一行（advice body）');
  assert.ok(/verdict line/i.test(en) && /blank line/i.test(en) && /format/i.test(en), 'en：三条都得说全');
  assert.ok(/precedence|overrides/i.test(en), 'en：必须有优先级声明');

  // 判决行字面串两段都**逐字**引用（这是防翻译的核心钉子）。
  for (const [name, sec] of [['zh', zh], ['en', en]]) {
    assert.ok(sec.includes('COACH_VERDICT: DONE|CONTINUE|BLOCKED'), `${name}：必须逐字引用判决行格式`);
  }
});

test('#1177-P3 追加段自己不会被逐字解析器误当成判决行；拼接后的契约照旧可解析', () => {
  for (const locale of ['zh-CN', 'en']) {
    const sec = coachJudgeLocaleSection(locale);
    for (const line of sec.split('\n')) {
      assert.equal(COACH_VERDICT_RE.test(line), false, `追加段里有整行长得像判决行，会被机械解析吃掉：${line}`);
    }
    // 判官照契约答 ⇒ 解析结果不受这段影响（语言段只碰第一行的语言，不碰契约）。
    const got = parseCoachVerdict(MODEL_REPLY);
    assert.equal(got.verdict, 'continue');
    assert.ok(got.advice.includes('runner'));
    // 内置默认提示词的最后一行（契约句）在拼接后仍在原文位置、没被盖掉。
    const joined = JUDGE_SYSTEM_PROMPT + sec;
    assert.ok(joined.startsWith(JUDGE_SYSTEM_PROMPT), '必须是追加，不是替换/插入');
  }
});

// ────────────── ② 调用点：默认 judge 的拼装 ──────────────

function makePool({ locale, failLocale = false, judgeBody = ADMIN_BODY } = {}) {
  const seen = [];
  return {
    seen,
    async query(sql, params) {
      seen.push(sql);
      if (sql.includes('FROM fde_llm_bindings')) {
        return {
          rowCount: 1,
          rows: [{
            provider_id: 'p1', api_key: 'sk-test-key-012345', gateway: 'litellm', state: 'active',
            gateway_user_id: null, key_id: null, key_alias: 'k',
            main_model_id: 'm1', main_model_name: 'gpt-x',
            embedding_model_id: null, embedding_model_name: null,
            vision_model_id: null, vision_model_name: null,
            budget_usd: null, budget_period: null,
          }],
        };
      }
      if (sql.includes('FROM platform_prompts')) {
        // 管理台覆写过的判官正文（语言段必须排在**它**之后才有覆盖力）。
        return { rowCount: 1, rows: [{ agents_md_override: null, title_prompt: null, coach_judge_prompt: judgeBody, updated_at: null, updated_by: null }] };
      }
      if (sql.includes('SELECT locale FROM users')) {
        if (failLocale) throw new Error('db is down');
        return { rowCount: 1, rows: [{ locale }] };
      }
      throw new Error(`测试没准备的 SQL：${sql.slice(0, 80)}`);
    },
  };
}

function withStubbedFetch(content) {
  const sent = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return {
      ok: true, status: 200, url,
      text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
    };
  };
  return { sent, restore: () => { globalThis.fetch = original; } };
}

const QUIET_LOG = { debug() {}, info() {}, warn() {}, error() {} };

async function runDefaultJudge({ locale, failLocale = false, judgeBody = ADMIN_BODY } = {}) {
  // 桩门：判定路径上 judgeOnce 读的是 process.env，测试里必须确认没被桩劫持（劫持了就看不到真提示词）。
  const savedStub = process.env.COACH_JUDGE_STUB;
  const savedAllow = process.env.ERIX_COACH_ALLOW_STUB;
  delete process.env.COACH_JUDGE_STUB;
  delete process.env.ERIX_COACH_ALLOW_STUB;
  const pool = makePool({ locale, failLocale, judgeBody });
  const stub = withStubbedFetch(MODEL_REPLY);
  try {
    const deps = makeDefaultDeps(pool, { llmGatewayUrl: 'http://gw.invalid:4000' }, QUIET_LOG, () => Date.now());
    const result = await deps.judge({ candidate: { user_id: 'user-1', session_id: 's-1' }, evidence: '事实：改动未提交' });
    return { pool, result, systemPrompt: stub.sent[0]?.messages?.[0]?.content };
  } finally {
    stub.restore();
    if (savedStub === undefined) delete process.env.COACH_JUDGE_STUB; else process.env.COACH_JUDGE_STUB = savedStub;
    if (savedAllow === undefined) delete process.env.ERIX_COACH_ALLOW_STUB; else process.env.ERIX_COACH_ALLOW_STUB = savedAllow;
  }
}

test('#1177-P4 en 账号：传给模型的 system = 覆写正文 + 语言段（段在**末尾**）', async () => {
  const { systemPrompt, result } = await runDefaultJudge({ locale: 'en' });
  const sec = coachJudgeLocaleSection('en');
  assert.ok(systemPrompt.endsWith(sec), '语言段必须是 system 的最后一段（排在覆写正文之后才有覆盖力）');
  assert.ok(systemPrompt.startsWith(ADMIN_BODY), '覆写正文仍在最前（语言段是追加，不是替换）');
  assert.equal(systemPrompt, ADMIN_BODY + sec, '逐字节：只能是这两段的首尾相接');
  assert.equal(result.verdict, 'continue', '判定结果不受影响');
});

test('#1177-P5 zh-CN 账号：同样追加（中文段），且判定照旧', async () => {
  const { systemPrompt } = await runDefaultJudge({ locale: 'zh-CN' });
  assert.ok(systemPrompt.endsWith(coachJudgeLocaleSection('zh-CN')));
});

test('#1177-P6 未设 locale（NULL / 无行 / 读侧归一不认的值）⇒ system 逐字节等于今天', async () => {
  // 这一档的值是**读侧口径**选出来的（`db.js:normalizeUserLocale`：非字符串 / 空串 / 空白 /
  // 非 zh*・en* 前缀 ⇒ 非法 ⇒ null ⇒ 不注入）。注意 `ZH-cn` / `en-GB` 不在这里：它们被归一成合法值
  // （归一是 `normalizeUserLocale` 的活，不是纯函数的），纯函数只负责「已经归一的值 → 文案」。
  for (const locale of [null, undefined, '', '   ', 'fr', 'fr-FR', 'ja-JP', 'cn']) {
    const { systemPrompt } = await runDefaultJudge({ locale });
    assert.equal(systemPrompt, ADMIN_BODY, `locale=${JSON.stringify(locale)}：一个字节都不许多`);
  }
});

test('#1177-P7 读 locale 失败 ⇒ 不追加、判定不被打死（沿用「读不到 ⇒ null」口径）', async () => {
  const { systemPrompt, result } = await runDefaultJudge({ failLocale: true });
  assert.equal(systemPrompt, ADMIN_BODY, '读失败 ⇒ 不注入，行为等于今天');
  assert.equal(result.verdict, 'continue', '语言读不到不该让一次判定失败');
});

test('#1177-P8 确实按 candidate.user_id 现查（不是猜的、也不是复制 SQL）', async () => {
  const { pool } = await runDefaultJudge({ locale: 'en' });
  assert.ok(pool.seen.some((sql) => sql === 'SELECT locale FROM users WHERE id = $1'),
    '必须走 platform-prompts 那份 SQL（归一与读失败口径只该有一份真相）');

  const loop = fs.readFileSync(new URL('../src/coach-loop.js', import.meta.url), 'utf8');
  assert.match(loop, /ownerLocaleOfUser\(pool, candidate\.user_id/, '调用点必须按会话属主现查');
  assert.match(loop, /systemPrompt: renderLanguageToken\(systemPrompt, userLocale\) \+ coachJudgeLocaleSection\(/,
    '必须先对 base 跑 `renderLanguageToken`、再把语言段追加在最后（拼在前面会被覆写正文压掉）；'
    + '工单 261215-01 把 `systemPrompt` 改成先过占位符渲染再拼接 ⇒ 正则同步收紧，不是放宽');
  assert.equal(/SELECT locale FROM users/.test(loop.split('makeDefaultDeps')[0]), false,
    'coach-loop 里不许自己抄一份 locale SQL');
});

// 工单 261215-01（issue #1177 片 A）：教练判官渲染点的 `{{language}}` 替换。P4–P6 的 ADMIN_BODY 不含
// 占位符 ⇒ 只证明「无占位符时逐字节不变」；本条用带占位符的覆写正文，真正驱动「先替换、语言段仍排末尾」。
test('#1177-P9 覆写正文里的 `{{language}}` 按属主语言替换，语言段仍排末尾', async () => {
  const BODY = '请用 {{language}} 给出判定。';
  const en = await runDefaultJudge({ locale: 'en', judgeBody: BODY });
  assert.ok(!en.systemPrompt.includes('{{language}}'), '占位符必须被替换掉，不能原样进模型');
  assert.equal(en.systemPrompt, '请用 English 给出判定。' + coachJudgeLocaleSection('en'),
    'en ⇒ English；语言段追加在替换后的正文之后（先替换后拼接）');

  const zh = await runDefaultJudge({ locale: 'zh-CN', judgeBody: BODY });
  assert.ok(zh.systemPrompt.startsWith('请用 中文 给出判定。'), 'zh-CN ⇒ 中文');

  // null ⇒ 占位符落第三档「跟随用户消息的语言」（读侧把脏值/没设归一成 null，见 #1177-P6）。
  const nul = await runDefaultJudge({ locale: null, judgeBody: BODY });
  assert.ok(!nul.systemPrompt.includes('{{language}}'), 'null 也要把占位符换掉');
  assert.ok(nul.systemPrompt.startsWith('请用 跟随用户消息的语言 给出判定。'), 'null ⇒ 第三档兜底文案');
});
