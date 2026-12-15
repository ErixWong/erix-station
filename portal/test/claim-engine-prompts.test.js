// issue #1177 片 B（判据 · portal 侧）：claim ticket 必须把**引擎提示词**（judge 5 段 + 摘要器 2 段）
// 经 `ticket.run.engine_prompts` 下行；形状与 `agents_md` 同一纪律：**只含非空键**、空 ⇒ **整个键不出现**、
// 读失败 ⇒ 退回 `{}` 且**绝不阻断 claim**。值 = `platform-prompts.js#resolveEnginePrompts` 读侧渲染好的
// `{judge?,summarizer?}`，其中 `{{language}}` 按容器属主 `users.locale` 替换（同 `agents_md` 一个口径）。
//
// 假 pool（`fake-internal-pool.js`）+ 一层 `platform_prompts` 拦截，不碰真库（docs/testing.md §2.1）。
// 同一个拦截既喂 agents_md 那条 SELECT 也喂 engine_prompts 那条（都是 `FROM platform_prompts` 的一行），
// 所以我在行里一并放这 7 列即可，无重复 SQL。
import test from 'node:test';
import assert from 'node:assert/strict';

import { authenticateContainer, claimRun } from '../src/internal.js';
import { resolveEnginePrompts } from '../src/platform-prompts.js';
import { seedClaimable } from './fake-internal-pool.js';

/** 在 FakeInternalPool 外面拦 `platform_prompts` 那条 SELECT；其余 SQL 原样转给内层。 */
function withPlatformPrompts(pool, { row = null, throws = false }) {
  return {
    async query(sql, params) {
      const norm = String(sql).replace(/\s+/g, ' ').trim();
      if (/\bFROM platform_prompts\b/i.test(norm)) {
        if (throws) throw new Error('platform_prompts read exploded');
        return { rows: row ? [{ updated_at: null, updated_by: null, ...row }] : [] };
      }
      return pool.query(sql, params);
    },
    async connect() {
      const c = await pool.connect();
      return { query: (sql, p) => this.query(sql, p), release: () => c.release?.() };
    },
    async end() { return pool.end(); },
  };
}

/** 走完整 claim 路径（authenticate → claimRun），返回 ticket + warns。 */
async function claimTicket(pool, token = 'tok_plain') {
  const auth = await authenticateContainer(pool, token);
  const warns = [];
  const log = { warn: (m) => warns.push(String(m)), info: () => {}, debug: () => {}, error: () => {} };
  const ticket = await claimRun(pool, {
    container: auth.container, user: auth.user, holdMs: 1, now: new Date(),
    baseDomain: 'example.test', log,
  });
  return { ticket, warns };
}

const ALL_ENG = {
  agents_md_override: '', title_prompt: '',
  engine_judge_prompt_system: 'JUDGE_SYS',
  engine_judge_prompt_intro: 'JUDGE_INTRO',
  engine_judge_prompt_instruction: 'JUDGE_INSTR',
  engine_judge_prompt_direction: 'JUDGE_DIR',
  engine_judge_prompt_appendix: 'JUDGE_APPX',
  summarizer_prompt_system: 'SUM_SYS',
  summarizer_prompt_guide: 'SUM_GUIDE',
};

test('#1177B-1 有配置 ⇒ ticket.run.engine_prompts 带 judge 五键 + summarizer 两键（逐字）', async () => {
  const { pool } = seedClaimable();
  const wrapped = withPlatformPrompts(pool, { row: { ...ALL_ENG } });
  const { ticket } = await claimTicket(wrapped);

  assert.ok(ticket?.run, 'claim 必须拿到 ticket');
  assert.deepEqual(ticket.run.engine_prompts, {
    judge: {
      system: 'JUDGE_SYS', intro: 'JUDGE_INTRO', instruction: 'JUDGE_INSTR',
      direction: 'JUDGE_DIR', appendix: 'JUDGE_APPX',
    },
    summarizer: { system: 'SUM_SYS', promptGuide: 'SUM_GUIDE' },
  });
});

test('#1177B-2 只配了 summarizer 两键 ⇒ engine_prompts 只含 summarizer（judge 整组不出现）', async () => {
  const { pool } = seedClaimable();
  const wrapped = withPlatformPrompts(pool, {
    row: { agents_md_override: '', title_prompt: '', summarizer_prompt_system: 'S', summarizer_prompt_guide: 'G' },
  });
  const { ticket } = await claimTicket(wrapped);
  assert.deepEqual(ticket.run.engine_prompts, { summarizer: { system: 'S', promptGuide: 'G' } });
});

test('#1177B-3 七键全空（DB 一行但值都是空串）⇒ 整个 engine_prompts 键不出现', async () => {
  const { pool } = seedClaimable();
  const wrapped = withPlatformPrompts(pool, {
    row: {
      agents_md_override: '', title_prompt: '',
      engine_judge_prompt_system: '', engine_judge_prompt_intro: '', engine_judge_prompt_instruction: '',
      engine_judge_prompt_direction: '', engine_judge_prompt_appendix: '',
      summarizer_prompt_system: '', summarizer_prompt_guide: '',
    },
  });
  const { ticket } = await claimTicket(wrapped);
  assert.ok(ticket?.run, 'claim 照常成功');
  assert.ok(!('engine_prompts' in ticket.run), '两组都空 ⇒ 整个键不出现（ticket 形状逐字节不变）');
});

test('#1177B-4 读 platform_prompts 抛 ⇒ claim 不阻断、ticket 里没有 engine_prompts、仍有一条来自 readRow 的 warn', async () => {
  const { pool } = seedClaimable();
  const wrapped = withPlatformPrompts(pool, { throws: true });
  const { ticket, warns } = await claimTicket(wrapped);
  assert.ok(ticket?.run, '读库失败绝不能让 claim 失败');
  assert.ok(!('engine_prompts' in ticket.run), '读不到 ⇒ 整个键不出现');
  // issue #1182 优化 3：`resolveEnginePrompts` 不再自己 warn（readRow 已经按 reason 留痕）；
  //   claim 共用那一次 `loadResolved`→`readRow` 会在 read_failed 时 warn。新口径：**恰好一条**可定位的 warn。
  assert.equal(warns.filter((w) => /platform_prompts|platform prompt/i.test(w)).length, 1,
    `只允许一条来自 readRow 的可定位 warn，实际：${JSON.stringify(warns)}`);
  // 且不得是 resolveEnginePrompts / internal 自己重复的告警（中英文两条文案都拦）。
  assert.ok(!warns.some((w) => /engine prompt render failed|引擎提示词读不到/i.test(w)),
    `引擎提示词读侧不再自己 warn，实际：${JSON.stringify(warns)}`);
});

test('#1177B-7 一次 claim 只发一条 FROM platform_prompts（agents_md 与 engine_prompts 共用同一次读）', async () => {
  const { pool } = seedClaimable();
  let ppReads = 0;
  const counting = {
    async query(sql, params) {
      if (/\bFROM platform_prompts\b/i.test(String(sql).replace(/\s+/g, ' ').trim())) ppReads += 1;
      return pool.query(sql, params);
    },
    async connect() {
      const c = await pool.connect();
      return { query: (s, p) => counting.query(s, p), release: () => c.release?.() };
    },
    async end() { return pool.end(); },
  };
  const auth = await authenticateContainer(counting, 'tok_plain');
  await claimRun(counting, {
    container: auth.container, user: auth.user, holdMs: 1, now: new Date(),
    baseDomain: 'example.test', log: { warn() {}, info() {}, debug() {}, error() {} },
  });
  assert.equal(ppReads, 1, `一次 claim 必须只读一次 platform_prompts，实际 ${ppReads} 条`);
});

test('#1177B-5 {{language}} 按容器属主 locale 替换（en 属主 ⇒ English）', async () => {
  const seeded = seedClaimable();
  seeded.pool.users[0].locale = 'en';
  const wrapped = withPlatformPrompts(seeded.pool, {
    row: { agents_md_override: '', title_prompt: '', engine_judge_prompt_system: 'Answer in {{language}}.' },
  });
  const { ticket } = await claimTicket(wrapped);
  assert.equal(ticket.run.engine_prompts.judge.system, 'Answer in English.');
});

test('#1177B-6 resolveEnginePrompts 直接单测：只含非空键、两组空 ⇒ {}、读失败 ⇒ {} + warn', async () => {
  const log = { warn: () => {}, info: () => {}, debug: () => {} };
  // 只给 judge.system 一格非空 ⇒ 只有 system 进 judge，summarizer 整组缺席。
  const onePool = { async query() { return { rows: [{ engine_judge_prompt_system: 'X' }] }; } };
  assert.deepEqual(await resolveEnginePrompts({ pool: onePool, locale: null, log }), { judge: { system: 'X' } });

  // 一行都没有 ⇒ {}
  const noRow = { async query() { return { rows: [] }; } };
  assert.deepEqual(await resolveEnginePrompts({ pool: noRow, locale: null, log }), {});

  // 读抛 ⇒ {}（永不抛）+ warn
  let warned = 0;
  const boom = { async query() { throw new Error('boom'); } };
  const warnLog = { warn: () => { warned += 1; }, info: () => {}, debug: () => {} };
  assert.deepEqual(await resolveEnginePrompts({ pool: boom, locale: null, log: warnLog }), {});
  assert.ok(warned > 0, '读失败要 log.warn 留痕');
});
