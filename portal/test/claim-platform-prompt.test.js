// issue #261214-21（判据 · portal 侧）：claim ticket 必须把**渲染好的平台提示词正文**随 ticket 下行。
//
// 钉的三件事：
//   1. `ticket.run.agents_md` **逐字等于** portal 那份渲染函数的输出（`materializer.js#renderHomeAgentsMd`
//      经由 `platform-prompts.js#resolveEffectiveAgentsMd`）——「同一份函数，不另造模板」是这单的红线：
//      如果 claim 侧自己抄了一份模板，这条断言立刻红（抄的那份和 renderHomeAgentsMd 不会逐字节相同）。
//   2. DB 里的 `agents_md_override` / `agents_md_addendum` 非空时，注入的就是**带那两档的渲染结果**
//      ⇒ 证明注入真的走 DB 正文，而不是硬编码内置模板。
//   3. 降级面：读不到行 ⇒ 退回内置正文（仍是那份函数）；渲染抛 ⇒ **不阻断 claim**、整个键不出现；
//      容器没有 `fde_name` ⇒ 不注入（不给一份署名错的正文）。
//
// 假 pool（`fake-internal-pool.js`）+ 一层 `platform_prompts` 拦截，不碰真库（docs/testing.md §2.1）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { authenticateContainer, claimRun } from '../src/internal.js';
import { renderHomeAgentsMd } from '../src/materializer.js';
import { seedClaimable } from './fake-internal-pool.js';

const FDE = 'alice';

/** 在 FakeInternalPool 外面拦 `platform_prompts` 那条 SELECT；其余 SQL 原样转给内层。 */
function withPlatformPrompts(pool, { row = null, throws = false }) {
  const seen = [];
  return {
    seen,
    async query(sql, params) {
      const norm = String(sql).replace(/\s+/g, ' ').trim();
      if (/\bFROM platform_prompts\b/i.test(norm)) {
        seen.push(norm);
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

/** 走完整 claim 路径（authenticate → claimRun），返回 ticket。 */
async function claimTicket(pool, token = 'tok_plain') {
  const auth = await authenticateContainer(pool, token);
  const warns = [];
  const log = { warn: (m) => warns.push(String(m)), info: () => {}, debug: () => {}, error: () => {} };
  const ticket = await claimRun(pool, {
    container: auth.container, user: auth.user, holdMs: 1, now: new Date(),
    baseDomain: 'example.test', log,
  });
  return { ticket, auth, warns };
}

test('#261214-21 claim ticket 的 run.agents_md 逐字等于 renderHomeAgentsMd 的输出（同一份函数，不另造）', async () => {
  const { pool } = seedClaimable();
  const wrapped = withPlatformPrompts(pool, { row: { agents_md_addendum: '', agents_md_override: '', title_prompt: '' } });
  const { ticket } = await claimTicket(wrapped);

  assert.ok(ticket, 'claim 必须拿到 ticket');
  const expected = renderHomeAgentsMd({ fdeName: FDE, addendum: '', override: '', locale: 'zh-CN' });
  assert.equal(ticket.run.agents_md, expected, '注入正文必须逐字等于渲染函数的输出（含标识行与末尾换行）');
  assert.ok(ticket.run.agents_md.includes(`（FDE 标识：${FDE}）`), '标识行按**本工位**名渲染，不是示例名');
});

test('#261214-21 DB 正文非空 ⇒ 注入逐字等于「带 DB 正文」的渲染结果（证明走 DB，不是硬编码模板）', async () => {
  const { pool } = seedClaimable();
  const override = '# 平台约定（管理员覆写的正文）\n\n- 只准用中文回答\n';
  const addendum = '本机额外约定：交付前跑 npm test';
  const wrapped = withPlatformPrompts(pool, {
    row: { agents_md_addendum: addendum, agents_md_override: override, title_prompt: '' },
  });
  const { ticket } = await claimTicket(wrapped);

  assert.equal(ticket.run.agents_md, renderHomeAgentsMd({ fdeName: FDE, addendum, override, locale: 'zh-CN' }));
  assert.ok(ticket.run.agents_md.startsWith(override), 'DB 正文原样在开头，没有被模板盖掉');
  assert.ok(ticket.run.agents_md.includes(addendum), '追加节原样在场');
  assert.ok(!ticket.run.agents_md.includes('# FDE 工位约定'), 'override 非空时内置正文不该再出现');
});

test('#261214-21 平台提示词按工位属主的 users.locale 渲染（en 属主拿到英文标识行）', async () => {
  const seeded = seedClaimable();
  seeded.pool.users[0].locale = 'en';
  const wrapped = withPlatformPrompts(seeded.pool, {
    row: { agents_md_addendum: '', agents_md_override: '', title_prompt: '' },
  });
  const { ticket } = await claimTicket(wrapped);

  assert.equal(ticket.run.agents_md, renderHomeAgentsMd({ fdeName: FDE, addendum: '', override: '', locale: 'en' }));
});

test('#261214-21 读不到 platform_prompts 行 ⇒ 退回内置那份（仍是同一个函数，不阻断 claim）', async () => {
  const { pool } = seedClaimable();
  const wrapped = withPlatformPrompts(pool, { row: null });
  const { ticket } = await claimTicket(wrapped);

  assert.equal(ticket.run.agents_md, renderHomeAgentsMd({ fdeName: FDE }));
});

test('#261214-21 DB 读抛 ⇒ claim 照常成功、注入退回内置那一份（读侧永不抛，平台段不会是空）', async () => {
  const { pool } = seedClaimable();
  const wrapped = withPlatformPrompts(pool, { throws: true });
  const { ticket, warns } = await claimTicket(wrapped);

  assert.ok(ticket?.run, '读库失败绝不能让 claim 失败');
  assert.equal(ticket.run.agents_md, renderHomeAgentsMd({ fdeName: FDE }),
    '读不到 ⇒ 退回内置正文（仍是同一个渲染函数），不注入半个正文');
  assert.ok(warns.length > 0, '读失败要留痕');
});

test('#261214-21 渲染那一段整体抛 ⇒ ticket 不带 agents_md 键、留一条能定位的 warn（claim 不受影响）', async () => {
  const { pool } = seedClaimable();
  const wrapped = withPlatformPrompts(pool, {
    row: { agents_md_addendum: '', agents_md_override: '', title_prompt: '' },
  });
  const auth = await authenticateContainer(wrapped, 'tok_plain');
  // 把「渲染那一段的入口」变成会抛（`container.fde_name` 取值就抛）：验证 try/catch 包住的是整段
  // （取工位名 → 读库 → 渲染），而不是只包住其中某一句。`assembleTicket` 不读这个字段，
  // 故招到的异常只能由那一段自己的兜底接住。
  Object.defineProperty(auth.container, 'fde_name', { get() { throw new Error('fde_name getter exploded'); }, configurable: true });
  const warns = [];
  const log = { warn: (m) => warns.push(String(m)), info: () => {}, debug: () => {}, error: () => {} };
  const ticket = await claimRun(wrapped, {
    container: auth.container, user: auth.user, holdMs: 1, now: new Date(),
    baseDomain: 'example.test', log,
  });

  assert.ok(ticket?.run, '渲染抛出去也要拿到 ticket');
  assert.ok(!('agents_md' in ticket.run), '渲染不出来 ⇒ 整个键不出现（既有 ticket 形状逐字节不变）');
  assert.ok(warns.some((w) => w.includes('agents_md')), `要留一条能定位的 warn，实际：${JSON.stringify(warns)}`);
});

test('#261214-21 容器没有 fde_name ⇒ 不注入（宁缺毋滥：不给一份署名示例名的正文）', async () => {
  const { pool } = seedClaimable();
  pool.containers[0].fde_name = '';
  const wrapped = withPlatformPrompts(pool, { row: { agents_md_addendum: '', agents_md_override: '', title_prompt: '' } });
  const { ticket, warns } = await claimTicket(wrapped);

  assert.ok(ticket?.run, '缺工位名也不许让 claim 失败');
  assert.ok(!('agents_md' in ticket.run));
  assert.ok(warns.some((w) => w.includes('fde_name')));
});
