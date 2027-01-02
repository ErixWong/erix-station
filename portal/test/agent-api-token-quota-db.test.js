// portal/test/agent-api-token-quota-db.test.js —— 工单 270102-25 的**真库腿**。
//
// 为什么要有这一腿（假库够不到的三件事）：
//   ① 「同一令牌的并发建 run 在**真** advisory 锁 + **真**事务计数下不会双双越过每令牌上限」——
//      内存 fake pool 只按 SQL 文本裁决，锁与快照隔离它模拟不出来；
//   ② 每令牌那条计数 SQL 在 postgres 上**真的能执行**（join `chat_sessions` + `status IN
//      ('queued','running','cancelling')` + `executor='portal'`），且活跃/终态的差别真的由状态决定；
//   ③ 上限走的是**真** `runtime_settings` 表：管理台写侧（`updateRuntimeSettingAdmin`）改完之后
//      下一个请求真的吃新值（数据层 `saveRuntimeSetting` 里调 `HOT_READ_INVALIDATORS`）；DB 里是坏值
//      或没有那一行时，真的回落到默认 4，而不是「读不到 = 不设防」。
//
// 夹具口径逐字照 `agent-api-db.test.js`：`TEST_DATABASE_URL` 未设 ⇒ 整文件 skip（文案单点在
// `pg-fixture.js` 的 `SKIP_WITHOUT_PG`）；每条用例自建自删库，绝不碰真库 station-db。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { routeAgentApi, __resetAgentRateLimitsForTests } from '../src/agent-api.js';
import { generateApiToken, hashApiToken, mintToken } from '../src/api-tokens.js';
import {
  AGENT_API_MAX_ACTIVE_RUNS_PER_TOKEN_KEY, invalidateAgentApiMaxActiveRunsPerTokenCache,
  readAgentApiMaxActiveRunsPerToken, updateRuntimeSettingAdmin,
} from '../src/runtime-settings.js';
import { createPgFixture, SKIP_WITHOUT_PG } from './pg-fixture.js';

const URL_VALUE = (process.env.TEST_DATABASE_URL || '').trim();
const SKIP = URL_VALUE ? false : SKIP_WITHOUT_PG;
const fixture = URL_VALUE ? createPgFixture(URL_VALUE, { prefix: 'agtq' }) : null;

const PASSWORD = 'correct horse battery staple';
const QUIET_LOG = { warn() {}, error() {}, info() {} };
let passwordHashCache = null;
async function passwordHash() {
  if (!passwordHashCache) passwordHashCache = await (await import('../src/auth.js')).hashPassword(PASSWORD);
  return passwordHashCache;
}

async function withFreshDb(fn) {
  return fixture.withFreshDatabase((ctx) => fn(ctx.pool, ctx), { log: () => {} });
}

/** 种子：fde 角色账号 + active litellm 绑定（过 `assertFdeLlmReady`）+ **两枚** agent_api 令牌。 */
async function seedStack(pool, { login, tokens = 2 }) {
  const roleRow = await pool.query('SELECT id FROM roles WHERE name = $1', ['fde']);
  const roleId = roleRow.rows[0]?.id;
  if (!roleId) throw new Error('seedStack: role fde not found（0064 roles seed 缺失）');
  const userId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO users
       (id, login, password_hash, status, role_id, email,
        must_change_password, file_upload_enabled, mail_otp_enabled, totp_login_enabled)
     VALUES ($1, $2, $3, 'active', $4, NULL, false, true, false, false)`,
    [userId, login, await passwordHash(), roleId],
  );
  await pool.query(
    `INSERT INTO fde_llm_bindings
       (fde_id, gateway, key_id, key_alias, state, generation, provider_id, api_key, main_model_id)
     VALUES ($1, 'litellm', 'key-1', $2, 'active', 1, 'litellm-cred', 'sk-test-virtual-key', 'gpt-test-main')`,
    [userId, `alias-${login}`],
  );
  const tokenIds = [];
  for (let i = 0; i < tokens; i += 1) {
    const row = await mintToken(pool, {
      userId, name: `ci-${login}-${i}`, tokenHash: hashApiToken(generateApiToken()),
    });
    if (!row?.id) throw new Error('seedStack: mintToken 未返回 api_tokens 行');
    tokenIds.push(row.id);
  }
  return { userId, tokenId: tokenIds[0], tokenIds };
}

/** 建会话并起 run（create 带 text）；返回 `{status, body}` 或抛出 429 错误对象。 */
function createRun(pool, { userId, tokenId, key, text }) {
  return routeAgentApi({
    method: 'POST', pathname: '/api/agent/sessions', query: new URLSearchParams(),
    headers: { 'idempotency-key': key }, body: { text, tools: [] },
    pool, session: { user: { id: userId }, token: { id: tokenId } }, ctx: {},
  });
}

/** 429 的形状：`rate_limited` + 可重试；`scope` 传 'token' 时钉 details 三件套，传 null 时钉 owner 原形状。 */
async function expect429(promise, { scope, limit }) {
  const err = await promise.then(() => null, (e) => e);
  assert.ok(err, '应当被拒（不是 202）');
  assert.equal(err.httpStatus, 429, '应当是 429');
  assert.equal(err.code, 'rate_limited', '错误码');
  assert.equal(err.retryable, true, '应当可重试');
  if (scope === 'token') {
    assert.equal(err.details?.scope, 'token', '令牌那道闸要标出 scope');
    assert.equal(err.details?.limit, limit, 'details.limit = 生效上限');
    assert.equal(typeof err.details?.active, 'number', 'details.active 是活跃数');
  } else {
    assert.equal(err.details?.scope, undefined, 'owner 那道闸的 details 形状保持不变（无 scope）');
    assert.equal(err.details?.limit, limit, 'owner details.limit');
  }
  return err;
}

const runStatus = async (pool, runId) =>
  (await pool.query('SELECT status, executor FROM runs WHERE id = $1', [runId])).rows[0];
const activeCount = async (pool, tokenId) => (await pool.query(
  `SELECT count(*)::int AS n
     FROM runs r JOIN chat_sessions s ON s.id = r.session_id
    WHERE s.subject_type = 'agent_api' AND s.subject_id = $1
      AND r.executor = 'portal'
      AND r.status IN ('queued', 'running', 'cancelling')`,
  [tokenId],
)).rows[0].n;

// ── ① 上限来自真表：同一令牌第 2 个 run 被拦，别的令牌不受影响 ──────────────────────────
test('真库：上限=1（写进 runtime_settings）⇒ 同令牌第二个 run 429(scope=token)，别的令牌仍可建',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const { userId, tokenIds } = await seedStack(pool, { login: 'ag-tq-a' });
      const [tokenA, tokenB] = tokenIds;
      __resetAgentRateLimitsForTests();
      await updateRuntimeSettingAdmin({
        pool, key: AGENT_API_MAX_ACTIVE_RUNS_PER_TOKEN_KEY, value: 1, log: QUIET_LOG,
      });
      // 真表里确实有这一行、值就是 1（管理台写侧走的是 `runtime_settings`）
      const row = (await pool.query('SELECT value FROM runtime_settings WHERE key = $1',
        [AGENT_API_MAX_ACTIVE_RUNS_PER_TOKEN_KEY])).rows[0];
      assert.ok(row, 'runtime_settings 有这一行');
      const saved = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
      assert.equal(saved, 1);

      const first = await createRun(pool, { userId, tokenId: tokenA, key: 'k-a1', text: '第一句' });
      assert.equal(first.status, 202);
      assert.equal(await activeCount(pool, tokenA), 1, '第一个 run 处于 queued ⇒ 算活跃');

      await expect429(
        createRun(pool, { userId, tokenId: tokenA, key: 'k-a2', text: '第二句' }),
        { scope: 'token', limit: 1 },
      );
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM idempotency_keys WHERE key = $1',
        ['k-a2'])).rows[0].n, 0, '被拒的请求不留下已完成的幂等行（占位被释放）');
      assert.equal(await activeCount(pool, tokenA), 1, '被拒不新增 run');

      // 同一 owner 的**另一枚令牌**不受该闸影响（owner 只用了 2 个额度，上限 4）
      const other = await createRun(pool, { userId, tokenId: tokenB, key: 'k-b1', text: '另一令牌' });
      assert.equal(other.status, 202, '别的令牌的活跃 run 不占本令牌的额度');
      assert.equal(await activeCount(pool, tokenB), 1);
    });
  });

// ── ② 并发：真锁 + 真计数下不双双越限 ─────────────────────────────────────────────
test('真库：同令牌两个并发建 run 请求在 owner advisory 锁下只有一个成功（上限=1）',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const { userId, tokenId } = await seedStack(pool, { login: 'ag-tq-c' });
      __resetAgentRateLimitsForTests();
      await updateRuntimeSettingAdmin({
        pool, key: AGENT_API_MAX_ACTIVE_RUNS_PER_TOKEN_KEY, value: 1, log: QUIET_LOG,
      });
      const settled = await Promise.allSettled([
        createRun(pool, { userId, tokenId, key: 'k-r1', text: '并发一' }),
        createRun(pool, { userId, tokenId, key: 'k-r2', text: '并发二' }),
      ]);
      const ok = settled.filter((r) => r.status === 'fulfilled');
      const rejected = settled.filter((r) => r.status === 'rejected');
      assert.equal(ok.length, 1, '并发两请求恰好一个成功（另一个被锁内的计数拦住）');
      assert.equal(ok[0].value.status, 202);
      assert.equal(rejected.length, 1, '另一个被拒');
      const err = rejected[0].reason;
      assert.equal(err.httpStatus, 429);
      assert.equal(err.details?.scope, 'token', '拒因是每令牌那道闸');
      const runs = (await pool.query('SELECT count(*)::int AS n FROM runs')).rows[0].n;
      assert.equal(runs, 1, '真库里只多出一个 run ⇒ 上限没被并发穿过');
    });
  });

// ── ③ 活跃集合：queued/running/cancelling 都算，终态不算，非 portal 执行器不算 ─────────
test('真库：活跃三态都占额度，终态释放额度，非 portal 执行器不占额度（上限=1）',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const { userId, tokenId } = await seedStack(pool, { login: 'ag-tq-s' });
      __resetAgentRateLimitsForTests();
      await updateRuntimeSettingAdmin({
        pool, key: AGENT_API_MAX_ACTIVE_RUNS_PER_TOKEN_KEY, value: 1, log: QUIET_LOG,
      });
      const first = await createRun(pool, { userId, tokenId, key: 'k-s1', text: '排队中' });
      assert.equal(first.status, 202);

      // running 也算活跃
      await pool.query(`UPDATE runs SET status = 'running' WHERE id = $1`, [first.body.run_id]);
      await expect429(createRun(pool, { userId, tokenId, key: 'k-s2', text: 'running 期' }),
        { scope: 'token', limit: 1 });

      // cancelling 也算活跃（cancel 端点真的把行推到 cancelling）
      await pool.query(`UPDATE runs SET status = 'running' WHERE id = $1`, [first.body.run_id]);
      const cancel = await routeAgentApi({
        method: 'POST', pathname: `/api/agent/sessions/${first.body.session_id}/cancel`,
        query: new URLSearchParams(), headers: { 'idempotency-key': 'k-s-cancel' }, body: {},
        pool, session: { user: { id: userId }, token: { id: tokenId } }, ctx: {},
      });
      assert.equal(cancel.status, 202);
      assert.equal((await runStatus(pool, first.body.run_id)).status, 'cancelling');
      await expect429(createRun(pool, { userId, tokenId, key: 'k-s3', text: 'cancelling 期' }),
        { scope: 'token', limit: 1 });

      // 终态 ⇒ 释放额度
      await pool.query(`UPDATE runs SET status = 'finished' WHERE id = $1`, [first.body.run_id]);
      assert.equal(await activeCount(pool, tokenId), 0, 'finished 不算活跃');
      const next = await createRun(pool, { userId, tokenId, key: 'k-s4', text: '终态之后再建' });
      assert.equal(next.status, 202, '终态不占额度');

      // 同一个令牌的 run，但执行器不是 portal ⇒ 不占这道闸的额度
      await pool.query(`UPDATE runs SET executor = 'container' WHERE id = $1`, [next.body.run_id]);
      assert.equal(await activeCount(pool, tokenId), 0, 'executor != portal 不算活跃');
      const after = await createRun(pool, { userId, tokenId, key: 'k-s5', text: '非 portal 之后' });
      assert.equal(after.status, 202);
    });
  });

// ── ④ 改值热生效 + 坏值/无行回落默认 4 ────────────────────────────────────────────
test('真库：管理台改上限后下一个请求就吃新值；DB 坏值/无行 ⇒ 回落默认 4',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const { userId, tokenId } = await seedStack(pool, { login: 'ag-tq-h' });
      __resetAgentRateLimitsForTests();
      await updateRuntimeSettingAdmin({
        pool, key: AGENT_API_MAX_ACTIVE_RUNS_PER_TOKEN_KEY, value: 1, log: QUIET_LOG,
      });
      const first = await createRun(pool, { userId, tokenId, key: 'k-h1', text: '第一句' });
      assert.equal(first.status, 202);
      await expect429(createRun(pool, { userId, tokenId, key: 'k-h2', text: '上限 1 期' }),
        { scope: 'token', limit: 1 });

      // 管理台改成 2 ⇒ **同一进程不重启**，下一个请求就吃新值（失效钩子在数据层）
      await updateRuntimeSettingAdmin({
        pool, key: AGENT_API_MAX_ACTIVE_RUNS_PER_TOKEN_KEY, value: 2, log: QUIET_LOG,
      });
      const second = await createRun(pool, { userId, tokenId, key: 'k-h3', text: '上限 2 期' });
      assert.equal(second.status, 202, '改完立刻生效（不必重启）');
      await expect429(createRun(pool, { userId, tokenId, key: 'k-h4', text: '仍在 2 之内？' }),
        { scope: 'token', limit: 2 });

      // 直接把真表那一行写成越界值 ⇒ 读侧回落默认 4（坏配置不许把闸调到天上，也不许调成不设防）
      await pool.query(
        `UPDATE runtime_settings SET value = '999'::jsonb WHERE key = $1`,
        [AGENT_API_MAX_ACTIVE_RUNS_PER_TOKEN_KEY],
      );
      // 绕开管理台写侧直接改表 ⇒ 数据层那句失效钩子没人调，这里替它调一次（否则读到的是 5s 缓存里的旧值）。
      invalidateAgentApiMaxActiveRunsPerTokenCache();
      assert.equal(
        await readAgentApiMaxActiveRunsPerToken({ pool, config: {}, log: QUIET_LOG }),
        4, 'DB 越界值 ⇒ 默认 4',
      );
      const third = await createRun(pool, { userId, tokenId, key: 'k-h5', text: '默认 4 期' });
      assert.equal(third.status, 202, '3 个活跃 < 默认 4 ⇒ 放行');

      // 删掉那一行 ⇒ 同样回落默认 4；此时第 4 个活跃仍在额度内，第 5 个才被拦
      await pool.query('DELETE FROM runtime_settings WHERE key = $1', [AGENT_API_MAX_ACTIVE_RUNS_PER_TOKEN_KEY]);
      invalidateAgentApiMaxActiveRunsPerTokenCache(); // 同上：直改表要自己失效，否则吃 5s 缓存
      assert.equal(
        await readAgentApiMaxActiveRunsPerToken({ pool, config: {}, log: QUIET_LOG }),
        4, '无该行 ⇒ 默认 4',
      );
      const fourth = await createRun(pool, { userId, tokenId, key: 'k-h6', text: '第四个活跃' });
      assert.equal(fourth.status, 202);
      assert.equal(await activeCount(pool, tokenId), 4);
      // 第 5 个被拦。⚠ 这里响的是 **owner** 那道闸：单令牌把两个上限同时打满（都是 4），
      // 而 owner 闸先查 ⇒ details 是 owner 的原形状（无 scope）。「读不到配置也按默认 4 拦、
      // 不是不设防」这一点由上面「第 4 个仍放行 + 读数恰为 4」与假库腿的 scope 断言合起来钉住。
      await expect429(createRun(pool, { userId, tokenId, key: 'k-h7', text: '第五个' }),
        { scope: null, limit: 4 });
    });
  });

// ── ⑤ owner 那道闸仍按原形状生效（四个令牌各占一个额度 ⇒ 第五枚被 owner 拦）──────────
test('真库：每 owner 上限（4）仍生效，details 保持原形状（无 scope）',
  { skip: SKIP }, async () => {
    await withFreshDb(async (pool) => {
      const { userId, tokenIds } = await seedStack(pool, { login: 'ag-tq-o', tokens: 5 });
      __resetAgentRateLimitsForTests();
      // 每令牌上限保持默认 4（不写 runtime_settings）⇒ 只有 owner 那道闸会先响
      for (let i = 0; i < 4; i += 1) {
        const out = await createRun(pool, { userId, tokenId: tokenIds[i], key: `k-o${i}`, text: `令牌 ${i}` });
        assert.equal(out.status, 202, `前四枚令牌各起一个 run（owner 额度 4 用满）`);
      }
      await expect429(createRun(pool, { userId, tokenId: tokenIds[4], key: 'k-o4', text: '第五枚令牌' }),
        { scope: null, limit: 4 });
      assert.equal(
        (await pool.query('SELECT count(*)::int AS n FROM runs')).rows[0].n, 4,
        'owner 满员时第五枚令牌不建 run（两个上限取更严者）',
      );
    });
  });
