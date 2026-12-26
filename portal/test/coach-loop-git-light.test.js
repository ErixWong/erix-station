// issue #1276（方案 B 第 3 张）：coach-loop 的 **git 证据**读同一份快照。
//
// 既有口径（设计稿 §5.1）：**null = 「无 git 证据」**，不是「干净」。本单只是把"恒 null"换成
// 「有可用快照就带投影」，所以判据全在**什么时候给 null**：
//   无行 / 快照过期 / 容器不在 / 读库失败 ⇒ null；新鲜快照 ⇒ `projectGitLightFacts` 的 DTO。
// ⚠ 无论哪种情况都**不许**回退到宿主 git（#1272 的止血口径，见文件末尾的源码级钉子）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { buildEvidencePack } from '../src/coach-judge.js';
import { makeDefaultDeps } from '../src/coach-loop.js';
import {
  QUIET_LOG, aliveContainer, coachCandidate, facts, repoFact, snapRow, withGitLightPortal,
  GIT_LIGHT_TEST_CWD as CWD,
} from './git-light-harness.js';

const depsFor = (app, now = () => Date.now()) => makeDefaultDeps(app.pool, {}, QUIET_LOG, now);

test('新鲜快照 ⇒ 证据带投影（判官看得见颜色与原因，不再恒 null）', async () => {
  await withGitLightPortal({
    snapshots: [snapRow({ facts: facts({ repos: [repoFact({ rel: '', untracked_count: 4 })] }) })],
    containers: [aliveContainer()],
  }, async (app) => {
    const parts = await depsFor(app).loadEvidence(coachCandidate());
    assert.equal(parts.gitLight.light, 'red');
    assert.equal(parts.gitLight.reason, 'untracked');
    assert.equal(parts.gitLight.snapshot_available, true);
    const pack = buildEvidencePack({ cwd: CWD, gitLight: parts.gitLight, coach: {} });
    assert.match(pack, /git: light=red/);
    assert.match(pack, /原因: untracked/, '判官要看到原因，不然只知道红不知道为什么');
    assert.match(pack, /dirty=0 untracked=4/, '仓库行要用 DTO 的列名渲染出来（不是 `?: dirty=?`）');
  });
});

test('无快照 ⇒ null（"没查到"不是"干净"）', async () => {
  await withGitLightPortal({ containers: [aliveContainer()] }, async (app) => {
    const parts = await depsFor(app).loadEvidence(coachCandidate());
    assert.equal(parts.gitLight, null);
    assert.match(buildEvidencePack({ cwd: CWD, gitLight: parts.gitLight, coach: {} }), /无 git 证据/);
  });
});

test('快照过期 ⇒ null（判官拿到的旧事实比没有更坏：它会把旧状态当现状）', async () => {
  await withGitLightPortal({
    snapshots: [snapRow({ received_at: new Date(Date.now() - 30 * 60_000) })],
    containers: [aliveContainer()],
  }, async (app) => {
    const parts = await depsFor(app).loadEvidence(coachCandidate());
    assert.equal(parts.gitLight, null);
  });
});

test('容器不在 ⇒ null（哪怕快照新鲜）', async () => {
  await withGitLightPortal({ snapshots: [snapRow()], containers: [aliveContainer({ status: 'stopped' })] },
    async (app) => {
      const parts = await depsFor(app).loadEvidence(coachCandidate());
      assert.equal(parts.gitLight, null);
    });
});

test('灰结论也照实给（`no_repo` 是"判过了、这里没仓库"，不是"没判" ⇒ 不折成 null）', async () => {
  await withGitLightPortal({
    snapshots: [snapRow({ facts: facts({ repos: [], outer_repo_covered: false }) })],
    containers: [aliveContainer()],
  }, async (app) => {
    const parts = await depsFor(app).loadEvidence(coachCandidate());
    assert.equal(parts.gitLight.reason, 'no_repo');
    assert.equal(parts.gitLight.snapshot_available, true);
  });
});

test('候选行没有 user_id / cwd ⇒ 不发查询、证据 null（不给全表扫的机会）', async () => {
  await withGitLightPortal({ snapshots: [snapRow()], containers: [aliveContainer()] }, async (app) => {
    for (const over of [{ user_id: null }, { cwd: null }]) {
      const before = app.pool.gitLightSql.length;
      const parts = await depsFor(app).loadEvidence(coachCandidate(over));
      assert.equal(parts.gitLight, null);
      assert.equal(app.pool.gitLightSql.length, before, `缺 ${Object.keys(over)[0]} 时不该查快照`);
    }
  });
});

test('读库失败 ⇒ 证据退 null，不抛（判官少一份依据 ≠ 整次判定失败）', async () => {
  const broken = { query: async (sql) => { throw new Error(`boom ${String(sql).slice(0, 20)}`); } };
  const parts = await makeDefaultDeps(broken, {}, QUIET_LOG, () => Date.now()).loadEvidence(coachCandidate());
  assert.equal(parts.gitLight, null);
});

test('源码级：coach-loop 不再有宿主 git，也不许把证据硬写回 null', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '../src/coach-loop.js'), 'utf8');
  assert.doesNotMatch(src, /node:child_process/, 'coach-loop 不许有子进程');
  assert.doesNotMatch(src, /getGitLight\s*\(/, '旧执行入口不许复活');
  assert.match(src, /readGitLightSnapshot\s*\(/, 'git 证据必须走读侧（与 GET /api/git-light 同一条通路）');
  assert.match(src, /snapshot_available/, 'null 的判据必须是"快照不可用"，不是硬编码 null');
  assert.doesNotMatch(src, /const gitLight = null;/, '#1272 的恒 null 止血形状不该回来');
});
