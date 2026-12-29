// issue #1339 / #1324 切片 0a：`authenticateContainer` 的「双认」（expand 期新旧两条认证路都通）。
// 判据：
//   ① api_tokens 命中（kind='container'）→ 成功，返回形状逐字段不变；
//   ② 旧列回落（只种子 containers.runner_token_hash、api_tokens 无行）→ 仍成功；
//   ③ api_tokens 令牌已吊销 / 容器 revoked_at / 容器 removed / 用户停用 ⇒ 401 token_revoked；
//   ④ 未知 token / 空 token ⇒ 401 token_invalid；
//   ⑤ kind='agent_api' 的 api_tokens 行**不**被容器通道认（#1340：hash 命中 agent_api 行 ⇒ 不是容器令牌 ⇒ 403 forbidden）。
// 隔离：注入 FakeInternalPool，不碰真实 DB。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authenticateContainer, InternalError } from '../src/internal.js';
import { hashToken } from '../src/auth.js';
import { FakeInternalPool } from './fake-internal-pool.js';

const TOKEN = 'tok_container_plain';
const TH = hashToken(TOKEN);

/** 一套最小现场：容器 + 用户 + 可选 api_tokens/roles；apiTokens 默认空（走回落）。 */
function seed({ apiTokens = [], container = {}, user = {} } = {}) {
  const userId = 'u1';
  const containerId = 'c1';
  const pool = new FakeInternalPool({
    users: [{
      id: userId, login: 'alice', display_name: 'Alice', email: 'alice@example.test',
      status: 'active', locale: 'zh-CN', role_id: 'r1', ...user,
    }],
    roles: [{ id: 'r1', name: 'fde', description: 'FDE 角色' }],
    containers: [{
      id: containerId, user_id: userId, runner_token_hash: 'legacy-unused-hash',
      status: 'running', fde_name: 'alice', container_name: 'fde-alice', token_generation: 1,
      ...container,
    }],
    apiTokens,
  });
  return { pool, userId, containerId };
}

const containerTokenRow = (overrides = {}) => ({
  id: 'at1', user_id: 'u1', container_id: 'c1', token_hash: TH, kind: 'container', revoked_at: null,
  ...overrides,
});

test('authenticateContainer：api_tokens(kind=container) 命中 → 成功，返回形状逐字段不变', async () => {
  const { pool, userId, containerId } = seed({ apiTokens: [containerTokenRow()] });
  const ok = await authenticateContainer(pool, TOKEN);
  assert.deepEqual(Object.keys(ok.container).sort(), ['container_name', 'fde_name', 'id', 'user_id']);
  assert.equal(ok.container.id, containerId);
  assert.equal(ok.container.user_id, userId);
  assert.equal(ok.container.fde_name, 'alice');
  assert.equal(ok.container.container_name, 'fde-alice');
  assert.equal(ok.user.id, userId);
  assert.equal(ok.user.login, 'alice');
  assert.equal(ok.user.display_name, 'Alice');
  assert.equal(ok.user.email, 'alice@example.test');
  assert.equal(ok.user.locale, 'zh-CN');
  assert.equal(ok.user.role_name, 'fde');
  assert.equal(ok.user.role_description, 'FDE 角色');
});

test('authenticateContainer：旧列回落（api_tokens 无行、只有 containers.runner_token_hash）→ 成功', async () => {
  const { pool, userId, containerId } = seed({
    container: { runner_token_hash: TH }, // 只有旧列命中，api_tokens 空 ⇒ 走回落分支
  });
  const ok = await authenticateContainer(pool, TOKEN);
  assert.equal(ok.container.id, containerId);
  assert.equal(ok.user.id, userId);
});

test('authenticateContainer：api_tokens 令牌已吊销（容器未吊销）→ 401 token_revoked', async () => {
  const { pool } = seed({ apiTokens: [containerTokenRow({ revoked_at: new Date() })] });
  await assert.rejects(
    () => authenticateContainer(pool, TOKEN),
    (e) => e instanceof InternalError && e.status === 401 && e.code === 'token_revoked',
  );
});

test('authenticateContainer：容器 revoked_at 非空（api_tokens 命中）→ 401 token_revoked', async () => {
  const { pool } = seed({ apiTokens: [containerTokenRow()], container: { revoked_at: new Date() } });
  await assert.rejects(() => authenticateContainer(pool, TOKEN), (e) => e.code === 'token_revoked');
});

test('authenticateContainer：容器 status=removed（api_tokens 命中）→ 401 token_revoked', async () => {
  const { pool } = seed({ apiTokens: [containerTokenRow()], container: { status: 'removed' } });
  await assert.rejects(() => authenticateContainer(pool, TOKEN), (e) => e.code === 'token_revoked');
});

test('authenticateContainer：用户非 active（api_tokens 命中）→ 401 token_revoked', async () => {
  const { pool } = seed({ apiTokens: [containerTokenRow()], user: { status: 'disabled' } });
  await assert.rejects(() => authenticateContainer(pool, TOKEN), (e) => e.code === 'token_revoked');
});

test('authenticateContainer：未知 token（api_tokens 与旧列都不命中）→ 401 token_invalid', async () => {
  const { pool } = seed({ apiTokens: [containerTokenRow()] }); // api_tokens 装的是 TH，但用别的 token 去认证
  await assert.rejects(
    () => authenticateContainer(pool, 'totally_unknown'),
    (e) => e instanceof InternalError && e.status === 401 && e.code === 'token_invalid',
  );
});

test('authenticateContainer：空 token → 401 token_invalid（不查库）', async () => {
  const { pool } = seed({ apiTokens: [containerTokenRow()] });
  await assert.rejects(() => authenticateContainer(pool, ''), (e) => e.code === 'token_invalid');
  await assert.rejects(() => authenticateContainer(pool, undefined), (e) => e.code === 'token_invalid');
});

test('authenticateContainer：api_tokens 行 kind=agent_api 不被容器通道当容器认证（#1340）→ 403 forbidden', async () => {
  // agent_api 令牌 hash 命中，但 kind 不是 container ⇒ 主路径（kind='container'）过滤掉；
  // #1340：此时统一查询 miss 后的 agent 探测命中 ⇒ 403 forbidden（有效令牌打错面），
  // 既不退化成 401「无效」、也不当容器认证。
  const { pool } = seed({ apiTokens: [containerTokenRow({ kind: 'agent_api' })] });
  await assert.rejects(
    () => authenticateContainer(pool, TOKEN),
    (e) => e instanceof InternalError && e.status === 403 && e.code === 'forbidden',
  );
});

// 已吊销 / 属主停用的 agent_api 令牌不是「有效令牌打错面」⇒ 不返 403，落回 401（与未知/吊销同口径）。
test('authenticateContainer：已吊销的 agent_api 令牌不被探测当成 403 ⇒ 401 token_invalid（#1340）', async () => {
  const { pool } = seed({ apiTokens: [containerTokenRow({ kind: 'agent_api', revoked_at: new Date() })] });
  await assert.rejects(
    () => authenticateContainer(pool, TOKEN),
    (e) => e instanceof InternalError && e.status === 401 && e.code === 'token_invalid',
  );
});

test('authenticateContainer：属主已停用的 agent_api 令牌不被探测当成 403 ⇒ 401 token_invalid（#1340）', async () => {
  const { pool } = seed({ apiTokens: [containerTokenRow({ kind: 'agent_api' })], user: { status: 'disabled' } });
  await assert.rejects(
    () => authenticateContainer(pool, TOKEN),
    (e) => e instanceof InternalError && e.status === 401 && e.code === 'token_invalid',
  );
});

// #1339 评审阻断项 3：假库现在**按 SQL 文本决定语义**（含 `kind = 'container'` 才筛 kind、含
// `COALESCE(t.revoked_at` 才合并容器吊销）。若生产 SQL 漏了这两个谓词，假库会“按 SQL 说的做”
// ⇒ 上面③（容器吊销⇒token_revoked）/⑤（agent_api 不被认）都会变红。下面两道钉住：
//   (a) 假库自身确实“缺谓词就放宽”（否则红不了，只是自说自话）；
//   (b) 源码锁：生产 authenticateContainer 的统一查询必须真带这两个谓词。
test('#1339 阻断项3：假库按 SQL 说的做——SQL 缺 kind 谓词时任意 kind 都命中（fake 有判别力）', async () => {
  const { pool } = seed({ apiTokens: [containerTokenRow({ kind: 'agent_api' })] });
  // 含 `kind = 'container'` 谓词⇒ agent_api 行被排除（空行）。
  const withPred = await pool.query(
    `SELECT c.id FROM api_tokens t JOIN containers c ON c.id = t.container_id
      WHERE t.token_hash = $1 AND t.kind = 'container'`,
    [TH],
  );
  assert.equal(withPred.rows.length, 0, '含 kind 谓词时 agent_api 不应命中');
  // 去掉谓词⇒同一行命中（证明 fake 不再在 JS 里硬筛 kind）。
  const noPred = await pool.query(
    `SELECT c.id FROM api_tokens t JOIN containers c ON c.id = t.container_id
      WHERE t.token_hash = $1`,
    [TH],
  );
  assert.equal(noPred.rows.length, 1, '去谓词后 agent_api 行应命中（fake 按 SQL 说的做）');
});

test('#1339 阻断项3：源码锁——authenticateContainer 统一查询必含 kind=\'container\' 与 COALESCE(t.revoked_at', async () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'internal.js'), 'utf8');
  // 钉住 authenticateContainer 函数体（下一个 `export` 之前）。
  const start = src.indexOf('export async function authenticateContainer');
  assert.ok(start > 0, '找到 authenticateContainer');
  const end = src.indexOf('\nexport ', start + 1);
  const block = src.slice(start, end > 0 ? end : undefined);
  assert.match(block, /FROM api_tokens t/, '统一查询仍从 api_tokens 取行');
  assert.match(block, /kind\s*=\s*'container'/, "生产 WHERE 必须限定 kind = 'container'（否则假库不再筛 kind ⇒ 泄露）");
  assert.match(block, /COALESCE\(\s*t\.revoked_at\s*,\s*c\.revoked_at\s*\)/, '生产必须 COALESCE 合并令牌/容器吊销标记');
});

test('#1340：源码锁——agent_api 探测必须排除已吊销/属主停用（否则已吊销令牌被错判 403）', async () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'internal.js'), 'utf8');
  const start = src.indexOf('export async function authenticateContainer');
  const end = src.indexOf('\nexport ', start + 1);
  const block = src.slice(start, end > 0 ? end : undefined);
  assert.match(block, /kind\s*=\s*'agent_api'/, "agent 探测必须限定 kind = 'agent_api'");
  assert.match(block, /t\.revoked_at\s+IS\s+NULL/i, 'agent 探测必须排除已吊销行（吊销 ⇒ 401）');
  assert.match(block, /u\.status\s*=\s*'active'/, "agent 探测必须要求属主 status = 'active'（停用 ⇒ 401）");
});
