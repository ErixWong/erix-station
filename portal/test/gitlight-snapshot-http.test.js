// issue #1276（方案 B 第 3 张）：`GET /api/git-light` **读快照**的端到端行为。
//
// 与另两个文件的分工：
//   * `gitlight-projection.test.js` —— 纯投影的档位判据（D9 / #494 的逐条钉子）；
//   * `gitlight-fail-closed.test.js` —— 源码级红线（不许有子进程）+ 400/404 + 无快照灰；
//   * 本文件 —— HTTP 层的**行为**：有新鲜快照就出彩色，stale / 容器不在 / 无行 / 未来时间就出灰。
//
// 形状照 `gitlight-fail-closed.test.js`：`createServer` + FakePool（叠 `git_light_snapshots`
// 与 `containers`），装置在 `git-light-harness.js`（coach-loop 的用例共用同一份，别复制两份 boot）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { GIT_LIGHT_CONTAINER_DEAD_MS } from '../src/gitlight-snapshot.js';
import {
  aliveContainer, facts, getGitLightPayload, mkProject, repoFact, snapRow, withGitLightPortal,
  GIT_LIGHT_TEST_CWD as CWD,
} from './git-light-harness.js';

// ---------------------------------------------------------------------------
// 有新鲜快照 ⇒ 彩色 DTO
// ---------------------------------------------------------------------------

test('新鲜快照（有未提交改动）⇒ 200 🔴，DTO 带 primary/counts/repos/checked_at', async () => {
  const receivedAt = new Date(Date.now() - 2_000); // 新鲜（30s 上报周期内）；不能用固定时刻——真「现在」会推进到它之先
  const snaps = [snapRow({
    received_at: receivedAt,
    facts: facts({
      repos: [
        repoFact({ rel: '', tracked_count: 2 }),
        repoFact({ rel: 'backend', untracked_count: 3 }),
        repoFact({ rel: 'frontend', push_state: 'synced' }),
      ],
    }),
  })];
  const r = await withGitLightPortal({ snapshots: snaps, containers: [aliveContainer()] },
    async (app) => getGitLightPayload(app));
  assert.equal(r.res.status, 200);
  assert.equal(r.body.light, 'red');
  assert.equal(r.body.reason, 'uncommitted');
  assert.deepEqual(r.body.primary, { rel: '', repo: 'p1' });
  assert.deepEqual(r.body.counts, { red: 2, yellow: 0, grey: 0, green: 1 },
    '未提交与未跟踪**同罪** ⇒ 两行都是红（只有已同步的那行是绿）');
  assert.equal(r.body.repos.length, 3);
  assert.equal(r.body.cwd, CWD);
  assert.equal(r.body.snapshot_available, true);
  assert.equal(r.body.partial, false);
  assert.equal(r.body.git_available, true);
  assert.equal(r.body.checked_at, receivedAt.toISOString(),
    'checked_at 必须是快照的 received_at（服务端时刻），不是响应生成时刻');
});

test('新鲜快照（干净已推送）⇒ 🟢 synced——本单恢复的就是这一格（#1272 之后一直恒灰）', async () => {
  const r = await withGitLightPortal({
    snapshots: [snapRow({ facts: facts({ repos: [repoFact({ rel: '', push_state: 'synced' })] }) })],
    containers: [aliveContainer()],
  }, async (app) => getGitLightPayload(app));
  assert.equal(r.body.light, 'green');
  assert.equal(r.body.reason, 'synced');
});

test('新鲜快照但 push_state=unknown ⇒ 🟡，**不是绿**（D9：拿不到 upstream 就不许承诺）', async () => {
  const r = await withGitLightPortal({
    snapshots: [snapRow({ facts: facts({ repos: [repoFact({ rel: '', push_state: 'unknown' })] }) })],
    containers: [aliveContainer()],
  }, async (app) => getGitLightPayload(app));
  assert.equal(r.body.light, 'yellow');
  assert.equal(r.body.reason, 'unknown');
});

test('新鲜快照 + 采集没扫完 ⇒ 绿压灰 unchecked_partial（#494 在 HTTP 层也成立）', async () => {
  const r = await withGitLightPortal({
    snapshots: [snapRow({ facts: facts({ partial: true, repos: [repoFact({ rel: '', push_state: 'synced' })] }) })],
    containers: [aliveContainer()],
  }, async (app) => getGitLightPayload(app));
  assert.equal(r.body.light, 'grey');
  assert.equal(r.body.reason, 'unchecked_partial');
  assert.equal(r.body.partial, true);
});

test('读侧只发两条 SELECT（快照 + 容器），零子进程、零多余查询', async () => {
  await withGitLightPortal({ snapshots: [snapRow()], containers: [aliveContainer()] }, async (app) => {
    await getGitLightPayload(app);
    const sql = app.pool.gitLightSql.map((x) => x.sql.replace(/\s+/g, ' '));
    assert.equal(sql.length, 2, `应当只查这两条，实际 ${sql.length} 条：${sql.join(' | ')}`);
    assert.match(sql[0], /FROM git_light_snapshots WHERE fde_id = \$1 AND cwd = \$2/);
    assert.match(sql[1], /FROM containers/);
    assert.deepEqual(app.pool.gitLightSql[0].params, [app.pool.users[0].id, CWD],
      'fde_id 取**会话用户**、cwd 取校验后的值：客户端不能自称是谁');
  });
});

// ---------------------------------------------------------------------------
// 灰门：stale / 容器不在 / 无行 / 未来时间
// ---------------------------------------------------------------------------

test('快照过期（> freshMs）⇒ ⚪ stale，且不带旧事实的仓库行', async () => {
  const r = await withGitLightPortal({
    snapshots: [snapRow({ received_at: new Date(Date.now() - 10 * 60_000) })],
    containers: [aliveContainer()],
  }, async (app) => getGitLightPayload(app));
  assert.equal(r.res.status, 200);
  assert.equal(r.body.light, 'grey');
  assert.equal(r.body.reason, 'stale');
  assert.equal(r.body.snapshot_available, false);
  assert.deepEqual(r.body.repos, []);
  assert.deepEqual(r.body.counts, { red: 0, yellow: 0, grey: 0, green: 0 });
});

test('received_at 在未来 ⇒ ⚪ stale（时钟回拨不许让旧快照显得永远新鲜）', async () => {
  const r = await withGitLightPortal({
    snapshots: [snapRow({ received_at: new Date(Date.now() + 10 * 60_000) })],
    containers: [aliveContainer()],
  }, async (app) => getGitLightPayload(app));
  assert.equal(r.body.light, 'grey');
  assert.equal(r.body.reason, 'stale');
});

test('容器 stopped ⇒ ⚪ container_unavailable（即便快照还是新的）', async () => {
  const r = await withGitLightPortal({
    snapshots: [snapRow()],
    containers: [aliveContainer({ status: 'stopped' })],
  }, async (app) => getGitLightPayload(app));
  assert.equal(r.body.light, 'grey');
  assert.equal(r.body.reason, 'container_unavailable');
  assert.equal(r.body.snapshot_available, false);
});

test('容器在册但心跳断了（> 3×15s）⇒ ⚪ container_unavailable', async () => {
  const r = await withGitLightPortal({
    snapshots: [snapRow()],
    containers: [aliveContainer({ last_heartbeat: new Date(Date.now() - GIT_LIGHT_CONTAINER_DEAD_MS - 1_000) })],
  }, async (app) => getGitLightPayload(app));
  assert.equal(r.body.reason, 'container_unavailable');
});

test('容器从未心跳（last_heartbeat 为 null）⇒ ⚪：没证据就当不在，不按"刚建好"猜活', async () => {
  const r = await withGitLightPortal({
    snapshots: [snapRow()],
    containers: [aliveContainer({ last_heartbeat: null })],
  }, async (app) => getGitLightPayload(app));
  assert.equal(r.body.reason, 'container_unavailable');
});

test('已被吊销的容器不算活（revoked_at 非空 ⇒ 谓词与 postMessage 那条一致）', async () => {
  const r = await withGitLightPortal({
    snapshots: [snapRow()],
    containers: [aliveContainer({ revoked_at: new Date() })],
  }, async (app) => getGitLightPayload(app));
  assert.equal(r.body.reason, 'container_unavailable');
});

test('无快照行 ⇒ ⚪ no_snapshot（不是 red，也不是 green：没判就没资格承诺）', async () => {
  const r = await withGitLightPortal({ containers: [aliveContainer()] },
    async (app) => getGitLightPayload(app));
  assert.equal(r.res.status, 200);
  assert.equal(r.body.light, 'grey');
  assert.equal(r.body.reason, 'no_snapshot');
  assert.equal(r.body.snapshot_available, false);
});

test('只有另一颗 (fde,cwd) 的快照 ⇒ 本目录仍 no_snapshot（主键作用域不许漂）', async () => {
  const r = await withGitLightPortal({
    snapshots: [snapRow({ cwd: '~/projects/other' })],
    containers: [aliveContainer()],
  }, async (app) => getGitLightPayload(app));
  assert.equal(r.body.reason, 'no_snapshot');
});

// ---------------------------------------------------------------------------
// 输入校验语义不变（400/404 的完整矩阵在 `gitlight-fail-closed.test.js`）
// ---------------------------------------------------------------------------

test('cwd 非法 ⇒ 400、目录不存在 ⇒ 404：读了快照也不放走这两类', async () => {
  await withGitLightPortal({ snapshots: [snapRow()], containers: [aliveContainer()] }, async (app) => {
    const bad = await getGitLightPayload(app, '/etc');
    assert.equal(bad.res.status, 400);
    assert.equal(bad.body.error.code, 'validation_failed');

    const missing = await getGitLightPayload(app, '~/projects/nope');
    assert.equal(missing.res.status, 404);
    assert.equal(missing.body.error.code, 'not_found');
  });
});

test('目录是 symlink ⇒ 404 也不退化成灰灯（读侧不参与决定状态码）', async () => {
  await withGitLightPortal({ snapshots: [snapRow()], containers: [aliveContainer()] }, async (app) => {
    const real = mkProject(app.userSpaceRoot, 'real');
    const fs = await import('node:fs');
    const path = await import('node:path');
    fs.symlinkSync(real, path.join(app.userSpaceRoot, 'alice', 'projects', 'linked'), 'dir');
    const res = await getGitLightPayload(app, '~/projects/linked');
    assert.equal(res.res.status, 404);
  });
});
