// issue #1339/#1345 / #1324 切片 0a→ 0c：`authenticateContainer` 的认证面。
// 0c（#1345 contract）后旧列 containers.runner_token_hash 已由迁移 0079 删除 ⇒ 双认结束，只认 api_tokens。
// 判据：
//   ① api_tokens 命中（kind='container'）→ 成功，返回形状逐字段不变；
//   ② #1345：只种容器旧列数据、api_tokens 无行 → 401 token_invalid（旧列回落已结束，只有 api_tokens 能认证）；
//   ③ api_tokens 令牌已吊销 / 容器 revoked_at / 容器 removed / 用户停用 ⇒ 401 token_revoked；
//   ④ 未知 token / 空 token ⇒ 401 token_invalid；
//   ⑤ kind='agent_api' 的 api_tokens 行**不**被容器通道认（#1340：hash 命中 agent_api 行 ⇒ 不是容器令牌 ⇒ 403 forbidden）。
// #1345 旧列回落已删 ⇒ fake 不再扮旧列回落分支，无 api_tokens 行即认不了（另有一条去注释源码锁钉死）。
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

/** 一套最小现场：容器 + 用户 + 可选 api_tokens/roles；apiTokens 默认空（旧列已退役 ⇒ 无行即认证不了）。 */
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
      id: containerId, user_id: userId,
      status: 'running', fde_name: 'alice', container_name: 'fde-alice',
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

test('authenticateContainer（#1345）：旧列已退役——只有容器行、api_tokens 无行 → 401 token_invalid（无回落，只有 api_tokens 能认证）', async () => {
  // 旧列 containers.runner_token_hash 已由迁移 0079 删除 ⇒ 即使容器行在、令牌 hash 对得上旧列，
  // 只要 api_tokens 无 kind='container' 行就认不了（旧回落结束）。
  const { pool } = seed({ apiTokens: [] }); // 容器存在但没有任何 api_tokens 行
  await assert.rejects(
    () => authenticateContainer(pool, TOKEN),
    (e) => e instanceof InternalError && e.status === 401 && e.code === 'token_invalid',
  );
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

test('authenticateContainer：未知 token（api_tokens 无行）→ 401 token_invalid', async () => {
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

test('#1345 contract：源码锁——authenticateContainer 去注释后不再引用旧列/不查 containers（旧回落结束，只有 api_tokens 能认证）', async () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'internal.js'), 'utf8');
  const start = src.indexOf('export async function authenticateContainer');
  assert.ok(start > 0, '找到 authenticateContainer');
  const end = src.indexOf('\nexport ', start + 1);
  const block = src.slice(start, end > 0 ? end : undefined);
  // 去掉行注释与块注释，只留下可执行代码（旧列名只应出现在注释里，不应出现在任何 SQL/代码里）。
  const codeOnly = block
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.doesNotMatch(codeOnly, /runner_token_hash/, 'authenticateContainer 可执行代码不得再引用旧列 runner_token_hash（已由迁移 0079 删）');
  assert.doesNotMatch(codeOnly, /token_generation|rotated_at/, '不得再引用 token_generation / rotated_at');
  assert.doesNotMatch(codeOnly, /FROM\s+containers\s+c/, '不得再直接 FROM containers c 认证（回落查询已删）');
  assert.match(codeOnly, /FROM api_tokens t/, '唯一认证源仍是 api_tokens');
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
