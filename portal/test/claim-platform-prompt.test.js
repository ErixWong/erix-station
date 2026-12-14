// issue #261214-21（判据 · portal 侧）：claim ticket 必须把**平台提示词正文**随 ticket 下行。
//
// 口径（用户 2026-12-14 拍板后的形状）：注入的是**正文本身**——没有标识行、没有追加段，
// 因为管理台那个框「所见即所注入」，而 `~/AGENTS.md` 那份文件平台已不再物化。
//
// 钉的三件事：
//   1. `ticket.run.agents_md` **逐字等于** portal 那份正文（`platform-prompts.js#resolveEffectiveAgentsMd`
//      的 `body`：DB 有 `agents_md_override` 就是它，否则是 `materializer.js` 里按语言选的内置正文）
//      ——「同一处真相，不另造模板」是这单的红线。
//   2. DB 里的 `agents_md_override` 非空 ⇒ 注入的就是它（证明真的走 DB，而不是硬编码内置模板）。
//   3. 降级面：读不到行 ⇒ 退回内置正文；渲染抛 ⇒ **不阻断 claim**、整个键不出现；
//      容器没有 `fde_name` ⇒ 不注入（不给一份署错名的正文）。
//
// 假 pool（`fake-internal-pool.js`）+ 一层 `platform_prompts` 拦截，不碰真库（docs/testing.md §2.1）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { authenticateContainer, claimRun } from '../src/internal.js';
import { AGENTS_MD_TEMPLATE_BODY, AGENTS_MD_TEMPLATE_BODY_EN } from '../src/materializer.js';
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

test('#261214-21 claim ticket 的 run.agents_md 逐字等于内置正文（不另造模板、不带标识行）', async () => {
  const { pool } = seedClaimable();
  const wrapped = withPlatformPrompts(pool, { row: { agents_md_addendum: '', agents_md_override: '', title_prompt: '' } });
  const { ticket } = await claimTicket(wrapped);

  assert.ok(ticket, 'claim 必须拿到 ticket');
  assert.equal(ticket.run.agents_md, AGENTS_MD_TEMPLATE_BODY,
    '注入的是正文本身（逐字等于 materializer 的内置正文），没有标识行、没有追加段');
  assert.ok(!ticket.run.agents_md.includes('（FDE 标识：'), '标识行是「文件时代」的产物，已不再注入');
});

test('#261214-21 DB 正文非空 ⇒ 注入逐字等于「带 DB 正文」的渲染结果（证明走 DB，不是硬编码模板）', async () => {
  const { pool } = seedClaimable();
  const override = '# 平台约定（管理员覆写的正文）\n\n- 只准用中文回答\n';
  const addendum = '本机额外约定：交付前跑 npm test';
  const wrapped = withPlatformPrompts(pool, {
    row: { agents_md_addendum: addendum, agents_md_override: override, title_prompt: '' },
  });
  const { ticket } = await claimTicket(wrapped);

  assert.equal(ticket.run.agents_md, override, 'DB 正文逐字注入');
  assert.ok(!ticket.run.agents_md.includes('# FDE 工位约定'), 'override 非空时内置正文不该再出现');
  // 追加段那一档已退役（`users.locale` 必选后由 `replyLocaleSection()` 接管回复语言）⇒ 它不进 prompt。
  assert.ok(!ticket.run.agents_md.includes(addendum), '追加段不再注入（那一档已取消）');
});

test('#261214-21 平台提示词按工位属主的 users.locale 渲染（en 属主拿到英文标识行）', async () => {
  const seeded = seedClaimable();
  seeded.pool.users[0].locale = 'en';
  const wrapped = withPlatformPrompts(seeded.pool, {
    row: { agents_md_addendum: '', agents_md_override: '', title_prompt: '' },
  });
  const { ticket } = await claimTicket(wrapped);

  assert.equal(ticket.run.agents_md, AGENTS_MD_TEMPLATE_BODY_EN, 'en 属主拿到英文内置正文');
});

test('#261214-21 读不到 platform_prompts 行 ⇒ 退回内置那份（仍是同一个函数，不阻断 claim）', async () => {
  const { pool } = seedClaimable();
  const wrapped = withPlatformPrompts(pool, { row: null });
  const { ticket } = await claimTicket(wrapped);

  assert.equal(ticket.run.agents_md, AGENTS_MD_TEMPLATE_BODY, '读不到 ⇒ 退回内置正文');
});

test('#261214-21 DB 读抛 ⇒ claim 照常成功、注入退回内置那一份（读侧永不抛，平台段不会是空）', async () => {
  const { pool } = seedClaimable();
  const wrapped = withPlatformPrompts(pool, { throws: true });
  const { ticket, warns } = await claimTicket(wrapped);

  assert.ok(ticket?.run, '读库失败绝不能让 claim 失败');
  assert.equal(ticket.run.agents_md, AGENTS_MD_TEMPLATE_BODY,
    '读库抛 ⇒ 退回内置正文，不注入半个正文');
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
