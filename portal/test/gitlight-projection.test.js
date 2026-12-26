// issue #1276（方案 B 第 3 张）：`gitlight.js#projectGitLightFacts` 的**颜色聚合**逐条钉子。
//
// 这一片判据原本是 `git show 0c30da64:portal/test/gitlight.test.js` 里靠**真 git 造仓库**才能钉的
// 那些条目（uncommitted / untracked / no_commits / empty / shell / #494 压灰 / 取最差 / 无仓库）。
// 判定搬进容器（#1275）之后，portal 侧剩下的只有「事实 → 颜色」这一段 ⇒ 全部改成 **facts 夹具**，
// 于是每条 D9 档位都能脱离磁盘与 git 二进制被单独钉住（旧文件里这些判据是"造一个真仓库再看颜色"，
// 档位之间互相牵动，改一档要动好几个 fixture）。
//
// 新鲜度与容器存活是**本单新增**的读侧判据（旧实现在宿主现扫，没有"快照多旧"这个概念）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  projectGitLightFacts,
  GIT_LIGHT_FRESH_MS,
  GIT_LIGHT_UNAVAILABLE_REASONS,
  safeGitLightState,
} from '../src/gitlight.js';
import { GIT_LIGHT_CHECK_STATES, GIT_LIGHT_PUSH_STATES } from '../src/internal.js';

const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const now = () => NOW;
const fresh = NOW - 1_000; // 1s 前收到 ⇒ 新鲜

function repoFact(over = {}) {
  return {
    rel: '', branch: 'main', no_commits: false, has_content: false, nested_count: 0,
    tracked_count: 0, untracked_count: 0, status_truncated: false,
    check_state: 'ok', push_state: 'unknown',
    ...over,
  };
}

function factsOf(over = {}) {
  return {
    partial: false, git_available: true, outer_repo_covered: false, truncated_repos: 0,
    repos: [],
    ...over,
  };
}

/** 一份新鲜、容器活着的投影（绝大多数档位用例只看颜色，新鲜度另有专门一组用例）。 */
function project(facts, opts = {}) {
  return projectGitLightFacts(facts, {
    cwd: '~/projects/p1', receivedAt: fresh, now, containerAlive: true, ...opts,
  });
}

function one(...repos) {
  return factsOf({ repos: repos.map((r) => repoFact(r)) });
}

// ---------------------------------------------------------------------------
// 形状钉子：DTO 必须与 `portal/frontend/src/lib/gitLight.ts` 的消费面一致
// ---------------------------------------------------------------------------

test('DTO 形状与前端 GitLightPayload / GitLightRepoRow 对齐（少一格前端就显示"未检查"）', () => {
  const dto = project(one({ rel: '', tracked_count: 2, untracked_count: 1, branch: 'main' }));
  for (const key of ['light', 'reason', 'primary', 'cwd', 'outer_repo', 'repos', 'counts',
    'partial', 'git_available', 'truncated_repos', 'checked_at']) {
    assert.ok(key in dto, `顶层缺 ${key}`);
  }
  const row = dto.repos[0];
  for (const key of ['rel', 'repo', 'light', 'reason', 'shell', 'branch', 'no_commits',
    'tracked_count', 'untracked_count', 'truncated', 'push_state']) {
    assert.ok(key in row, `repos[] 缺 ${key}`);
  }
  assert.deepEqual(Object.keys(dto.counts).sort(), ['green', 'grey', 'red', 'yellow']);
  assert.deepEqual(dto.primary, { rel: '', repo: 'p1' }, '根仓库点名用目录名（旧实现同口径）');
  assert.equal(dto.cwd, '~/projects/p1', 'cwd 必须回显（前端拿它判是不是当前会话的目录）');
  assert.equal(dto.checked_at, new Date(fresh).toISOString(),
    'checked_at 取**服务端收到快照的时刻**，不是响应生成的时刻');
});

test('子仓库的 repo 名取路径末段（深度 2 的仓库也要点得出名）', () => {
  const dto = project(one({ rel: 'a/b', tracked_count: 1 }));
  assert.equal(dto.repos[0].repo, 'b');
  assert.equal(dto.primary.repo, 'b');
});

// ---------------------------------------------------------------------------
// 单仓库各档（旧 `gitlight.test.js` 里"造真仓库看颜色"的那些条目，语义逐条搬来）
// ---------------------------------------------------------------------------

test('已跟踪文件被改 ⇒ 🔴 uncommitted', () => {
  const r = project(one({ tracked_count: 3 }));
  assert.equal(r.light, 'red');
  assert.equal(r.reason, 'uncommitted');
  assert.equal(r.counts.red, 1);
});

test('只有未跟踪新文件 ⇒ 🔴 untracked（与未提交**同罪**，这正是 `-uno` 会抹掉的那一档）', () => {
  const r = project(one({ untracked_count: 2 }));
  assert.equal(r.light, 'red');
  assert.equal(r.reason, 'untracked');
});

test('两样都有 ⇒ 点名 uncommitted（tracked 排在前，但颜色一样是红）', () => {
  const r = project(one({ tracked_count: 1, untracked_count: 9 }));
  assert.equal(r.light, 'red');
  assert.equal(r.reason, 'uncommitted');
});

test('0 提交 + 有内容 ⇒ 🔴 no_commits（一点兜底都没有）', () => {
  const r = project(one({ no_commits: true, has_content: true }));
  assert.equal(r.light, 'red');
  assert.equal(r.reason, 'no_commits');
  assert.equal(r.repos[0].no_commits, true);
});

test('0 提交 + 空目录 ⇒ ⚪ empty（别把刚 init 的空目录染红）', () => {
  const r = project(one({ no_commits: true, has_content: false }));
  assert.equal(r.light, 'grey');
  assert.equal(r.reason, 'empty');
});

test('0 提交 + 有内容 + tracked>0 ⇒ 🔴 uncommitted（颜色不变，只是 reason 更准）', () => {
  const r = project(one({ no_commits: true, has_content: true, tracked_count: 1 }));
  assert.equal(r.light, 'red');
  assert.equal(r.reason, 'uncommitted', '有已跟踪改动就说"未提交"；旧实现先判 no_commits ⇒ 同色但说成 no_commits');
});

test('0 提交 + has_content=false + tracked>0（暂存后又删掉工作区文件）⇒ 🔴 uncommitted：**颜色变了**（保守侧）', () => {
  // ⚠ 这一格**不是**「颜色等价」：旧实现先判 no_commits 再看 has_content=false ⇒ 灰 `empty`；
  // 新实现把 tracked/untracked 提到最前 ⇒ 红。红是已见证据，不许被"看起来像空目录"洗掉。
  const r = project(one({ no_commits: true, has_content: false, tracked_count: 1 }));
  assert.equal(r.light, 'red');
  assert.equal(r.reason, 'uncommitted');
});

test('干净 + 已同步 ⇒ 🟢 synced（**唯一**给绿的形状）', () => {
  const r = project(one({ push_state: 'synced' }));
  assert.equal(r.light, 'green');
  assert.equal(r.reason, 'synced');
  assert.equal(r.counts.green, 1);
});

test('干净 + 有未推送/分叉 ⇒ 🟡 unpushed_or_diverged（不猜方向）', () => {
  const r = project(one({ push_state: 'unpushed_or_diverged' }));
  assert.equal(r.light, 'yellow');
  assert.equal(r.reason, 'unpushed_or_diverged');
});

test('干净但 push_state=unknown ⇒ 🟡 unknown，**绝不是绿**（旧 no_remote/no_upstream/never_fetched/detached 的归宿）', () => {
  for (const push_state of GIT_LIGHT_PUSH_STATES) {
    if (push_state === 'synced') continue;
    const r = project(one({ push_state }));
    assert.equal(r.light, 'yellow', `${push_state} 该黄`);
    assert.notEqual(r.light, 'green', `${push_state} 绝不许绿：拿不到 upstream 就没资格承诺已同步`);
  }
  assert.equal(project(one({ push_state: 'unknown' })).reason, 'unknown');
});

test('push_state 是枚举外的脏值 ⇒ 归 unknown（黄），不猜绿', () => {
  const r = project(one({ push_state: 'definitely-synced' }));
  assert.equal(r.light, 'yellow');
  assert.equal(r.reason, 'unknown');
});

test('status_truncated（没看全）且看不到脏 ⇒ ⚪ unchecked_partial', () => {
  const r = project(one({ status_truncated: true }));
  assert.equal(r.light, 'grey');
  assert.equal(r.reason, 'unchecked_partial');
  assert.equal(r.partial, true, '没判完要如实进 partial');
});

test('status_truncated 但已经看见脏 ⇒ 仍 🔴（截断不是"没判完"，红是证据）', () => {
  const r = project(one({ status_truncated: true, untracked_count: 500 }));
  assert.equal(r.light, 'red');
  assert.equal(r.reason, 'untracked');
  assert.equal(r.repos[0].truncated, true);
});

test('check_state 的四种"没判"各自保留成因名（灰，且界面要说清是哪一种）', () => {
  for (const state of ['unreadable', 'busy', 'git_unavailable', 'unchecked_partial']) {
    const r = project(one({ check_state: state, tracked_count: 7 }));
    assert.equal(r.light, 'grey', `${state} 必须灰`);
    assert.equal(r.reason, state, `${state} 的成因名不许被合并`);
    assert.equal(r.partial, true, `${state} 是一个未完成的判定 ⇒ partial`);
  }
});

test('check_state=git_unavailable ⇒ git_available=false（容器里没 git ⇒ 不许对外宣称有）', () => {
  const r = project(one({ check_state: 'git_unavailable' }));
  assert.equal(r.git_available, false);
});

test('check_state 是枚举外的脏值 ⇒ ⚪ unchecked_partial（不猜）', () => {
  const r = project(one({ check_state: 'ok-ish', tracked_count: 4 }));
  assert.equal(r.light, 'grey');
  assert.equal(r.reason, 'unchecked_partial');
});

test('枚举本身仍是那五档 / 三档（读侧按名分支，写侧改了值域就得同时改这里）', () => {
  assert.deepEqual([...GIT_LIGHT_CHECK_STATES], ['ok', 'busy', 'unreadable', 'unchecked_partial', 'git_unavailable']);
  assert.deepEqual([...GIT_LIGHT_PUSH_STATES], ['synced', 'unpushed_or_diverged', 'unknown']);
});

// ---------------------------------------------------------------------------
// 多仓库：取最差 + 空壳不拉高
// ---------------------------------------------------------------------------

test('多仓库取最差：🔴 压 🟡🟢，并点名第一个红的（预填给 AI 的话要指名目标）', () => {
  const r = project(
    repoFactish([
      { rel: 'frontend', push_state: 'synced' },
      { rel: 'infra', push_state: 'unpushed_or_diverged' },
      { rel: 'backend', tracked_count: 1 },
    ]),
  );
  assert.equal(r.light, 'red');
  assert.equal(r.primary.rel, 'backend');
  assert.deepEqual(r.counts, { red: 1, yellow: 1, grey: 0, green: 1 });
});

test('多仓库取最差：没有红时 🟡 压 🟢', () => {
  const r = project(repoFactish([
    { rel: 'a', push_state: 'synced' },
    { rel: 'b', push_state: 'unpushed_or_diverged' },
  ]));
  assert.equal(r.light, 'yellow');
  assert.equal(r.primary.rel, 'b');
});

test('没判完的仓库排在绿**之前**：busy + synced ⇒ ⚪（绿是承诺，同伴没判完就不给）', () => {
  const r = project(repoFactish([
    { rel: 'a', push_state: 'synced' },
    { rel: 'b', check_state: 'busy' },
  ]));
  assert.equal(r.light, 'grey');
  assert.equal(r.reason, 'busy');
});

test('全绿但其中一个是空壳：空壳不参与取最差 ⇒ 🟢（空壳只出那一行解释）', () => {
  const r = project(repoFactish([
    { rel: '', no_commits: true, nested_count: 3 },
    { rel: 'backend', push_state: 'synced' },
    { rel: 'frontend', push_state: 'synced' },
  ]));
  assert.equal(r.light, 'green');
  assert.equal(r.reason, 'synced');
  const root = r.repos.find((x) => x.rel === '');
  assert.equal(root.shell, true, '0 提交 + 只包着别的仓库 = 空壳，要标出来');
  assert.equal(root.light, 'grey');
  assert.equal(root.reason, 'shell');
  assert.deepEqual(r.counts, { red: 0, yellow: 0, grey: 0, green: 2 }, '空壳不进 counts（它恒为红会把一切染红）');
});

test('一个目录三个子仓库 + 根空壳：脏的那个点名，空壳不拉高也不干扰', () => {
  const r = project(repoFactish([
    { rel: '', no_commits: true, nested_count: 3 },
    { rel: 'backend', tracked_count: 1 },
    { rel: 'frontend', push_state: 'synced' },
    { rel: 'infra', push_state: 'synced' },
  ]));
  assert.equal(r.light, 'red');
  assert.equal(r.primary.rel, 'backend');
  assert.equal(r.repos.find((x) => x.rel === 'frontend').light, 'green');
  assert.equal(r.repos.find((x) => x.rel === '').shell, true);
  assert.equal(r.counts.grey, 0, '空壳不计入灰的计数');
});

test('只有空壳一种仓库时与旧实现一致：不参与取最差 ⇒ 落到缺省绿（这条档位在采集侧不会出现：空壳里的子仓库各自是一行）', () => {
  const r = project(repoFactish([{ rel: '', no_commits: true, nested_count: 3 }]));
  assert.equal(r.light, 'green', '旧实现就是这个缺省（`light = "green"` 起手 + 找不到非壳仓库）⇒ 等价搬过来');
  assert.equal(r.primary, null);
});

function repoFactish(rows) {
  return factsOf({ repos: rows.map((x) => repoFact(x)) });
}

// ---------------------------------------------------------------------------
// #494：红是证据、绿/黄是承诺
// ---------------------------------------------------------------------------

test('没扫完（partial）但有已证实的红 ⇒ 保持红、不压灰，仍点名（#494）', () => {
  const r = project(factsOf({
    partial: true,
    repos: [repoFact({ rel: '', tracked_count: 1 }), repoFact({ rel: 'a', push_state: 'synced' })],
  }));
  assert.equal(r.light, 'red', '红是亲眼看见的证据，没扫完不许把它作废');
  assert.equal(r.reason, 'uncommitted');
  assert.equal(r.primary.rel, '');
  assert.equal(r.partial, true);
});

test('没扫完（partial）且无红 ⇒ 压灰 unchecked_partial（绿/黄是承诺，没扫完没资格承诺）', () => {
  const r = project(factsOf({
    partial: true,
    repos: [repoFact({ rel: '', push_state: 'synced' }), repoFact({ rel: 'a', push_state: 'synced' })],
  }));
  assert.equal(r.light, 'grey');
  assert.equal(r.reason, 'unchecked_partial');
  assert.equal(r.primary, null, '压灰之后不许还点名某个仓库（点了就像在说"是它的问题"）');
  assert.equal(r.partial, true);
});

test('仓库数封顶（truncated_repos>0）等效于 partial：🟡 也压灰、🔴 保留', () => {
  const yellow = project(factsOf({ truncated_repos: 7, repos: [repoFact({ rel: '', push_state: 'unpushed_or_diverged' })] }));
  assert.equal(yellow.light, 'grey');
  assert.equal(yellow.reason, 'unchecked_partial');
  assert.equal(yellow.truncated_repos, 7, '封顶的账要如实报出去（前端展开态要说）');
  assert.equal(yellow.partial, true);

  const red = project(factsOf({ truncated_repos: 7, repos: [repoFact({ rel: 'x', untracked_count: 3 })] }));
  assert.equal(red.light, 'red');
  assert.equal(red.partial, true);
});

test('压灰之后 counts 不变：counts 是"看见了什么"，light 是"敢承诺什么"', () => {
  const r = project(factsOf({ partial: true, repos: [repoFact({ rel: '', push_state: 'synced' })] }));
  assert.equal(r.light, 'grey');
  assert.deepEqual(r.counts, { red: 0, yellow: 0, grey: 0, green: 1 });
});

// ---------------------------------------------------------------------------
// 0 仓库 / 被外层仓库覆盖
// ---------------------------------------------------------------------------

test('无仓库 ⇒ ⚪ no_repo（不是红也不是绿）', () => {
  const r = project(factsOf({ repos: [] }));
  assert.equal(r.light, 'grey');
  assert.equal(r.reason, 'no_repo');
  assert.equal(r.repos.length, 0);
  assert.deepEqual(r.counts, { red: 0, yellow: 0, grey: 0, green: 0 });
  assert.equal(r.outer_repo, false);
});

test('根无 .git 但被上层仓库覆盖 ⇒ ⚪ covered_by_outer_repo（§4.1：如实说，不给红也不给绿）', () => {
  const r = project(factsOf({ repos: [], outer_repo_covered: true }));
  assert.equal(r.reason, 'covered_by_outer_repo');
  assert.equal(r.outer_repo, true);
  assert.equal(r.light, 'grey');
});

test('采集阶段就 partial 且一个仓库都没找到 ⇒ reason 仍是 no_repo，但 partial 如实为 true', () => {
  // 旧实现的评审必修（`cp-2611301421-p74ugm`）：`found.length === 0` 曾硬写 `partial: false`，
  // 于是"没找到"被说成"确实没有"。这条钉子跟着搬过来。
  const r = project(factsOf({ repos: [], partial: true, truncated_repos: 4 }));
  assert.equal(r.reason, 'no_repo');
  assert.equal(r.partial, true);
  assert.equal(r.truncated_repos, 4);
});

// ---------------------------------------------------------------------------
// 新鲜度与容器存活（本单新增的读侧闸门）
// ---------------------------------------------------------------------------

test('容器不在 ⇒ ⚪ container_unavailable（旧快照不能再当结论）', () => {
  const r = projectGitLightFacts(one({ tracked_count: 5 }), {
    cwd: '~/projects/p1', receivedAt: fresh, now, containerAlive: false,
  });
  assert.equal(r.light, 'grey');
  assert.equal(r.reason, 'container_unavailable');
  assert.equal(r.snapshot_available, false);
  assert.equal(r.repos.length, 0, '已被判不可信的事实不许继续摆在展开态里');
  assert.equal(r.partial, true);
  assert.equal(r.git_available, false);
});

test('无快照（无行 / facts 不是对象）⇒ ⚪ no_snapshot', () => {
  for (const bad of [null, undefined, 'not-an-object', 42, ['array']]) {
    const r = projectGitLightFacts(bad, { cwd: '~/projects/p1', receivedAt: fresh, now, containerAlive: true });
    assert.equal(r.light, 'grey');
    assert.equal(r.reason, 'no_snapshot', `facts=${JSON.stringify(bad)} 该判无快照`);
    assert.equal(r.snapshot_available, false);
  }
});

test('receivedAt 缺失 ⇒ ⚪ stale（不知道多旧 = 不敢用）', () => {
  const r = project(one({ tracked_count: 1 }), { receivedAt: null });
  assert.equal(r.light, 'grey');
  assert.equal(r.reason, 'stale');
  assert.equal(r.snapshot_available, false);
});

test('超过 freshMs（缺省 60s）⇒ ⚪ stale；边界上刚好等于仍算新鲜', () => {
  assert.equal(GIT_LIGHT_FRESH_MS, 60_000, '新鲜度缺省 = 上报周期 30s × 2（允许丢一轮）');
  const old = project(one({ tracked_count: 1 }), { receivedAt: NOW - 60_001 });
  assert.equal(old.reason, 'stale');
  assert.equal(old.light, 'grey');
  const edge = project(one({ tracked_count: 1 }), { receivedAt: NOW - 60_000 });
  assert.equal(edge.light, 'red', '刚好在界内 ⇒ 事实照用');
  const custom = project(one({ push_state: 'synced' }), { receivedAt: NOW - 5_000, freshMs: 1_000 });
  assert.equal(custom.reason, 'stale', 'freshMs 可注入（测试与未来的旋钮）');
});

test('receivedAt 在未来 ⇒ ⚪ stale（时钟回拨/宿主休眠会让旧快照看起来永远新鲜）', () => {
  const r = project(one({ push_state: 'synced' }), { receivedAt: NOW + 1 });
  assert.equal(r.light, 'grey');
  assert.equal(r.reason, 'stale');
});

test('容器不在排在新鲜度之前（容器死了，"这份快照会不会被更新"都不成立）', () => {
  const r = projectGitLightFacts(one({ tracked_count: 2 }), {
    cwd: '~/projects/p1', receivedAt: NOW - 3_600_000, now, containerAlive: false,
  });
  assert.equal(r.reason, 'container_unavailable');
});

test('无快照排在 stale 之前（无行时报 no_snapshot 比报"过期"更准）', () => {
  const r = projectGitLightFacts(null, { cwd: '~/projects/p1', receivedAt: null, now, containerAlive: true });
  assert.equal(r.reason, 'no_snapshot');
});

test('三个读侧灰 reason 都在集合里（coach-loop 靠它判"有没有 git 证据"）', () => {
  assert.deepEqual([...GIT_LIGHT_UNAVAILABLE_REASONS], ['container_unavailable', 'no_snapshot', 'stale']);
  for (const [factsArg, opts] of [
    [one({ tracked_count: 1 }), { containerAlive: false }],
    [null, {}],
    [one({ tracked_count: 1 }), { receivedAt: NOW - 9_999_999 }],
  ]) {
    const r = projectGitLightFacts(factsArg, { cwd: '~/projects/p1', receivedAt: fresh, now, containerAlive: true, ...opts });
    assert.ok(GIT_LIGHT_UNAVAILABLE_REASONS.includes(r.reason), `${r.reason} 要在集合里`);
    assert.equal(r.snapshot_available, false);
  }
});

test('灰门的 checked_at 也回显事实时刻（界面要能说"这份是几点钟的"）', () => {
  const staleAt = NOW - 7_200_000;
  const r = project(one({ tracked_count: 1 }), { receivedAt: staleAt });
  assert.equal(r.checked_at, new Date(staleAt).toISOString());
  const none = projectGitLightFacts(null, { cwd: '~/projects/p1', receivedAt: null, now, containerAlive: true });
  assert.equal(none.checked_at, new Date(NOW).toISOString());
});

// ---------------------------------------------------------------------------
// 脏值（库里可能是脏的：读侧不许抛，也不许猜出颜色）
// ---------------------------------------------------------------------------

test('facts 里的脏计数/脏布尔/脏字符串：一律保守回落，不抛也不猜绿', () => {
  const r = project(factsOf({
    partial: 'yes', git_available: 0, truncated_repos: -3,
    repos: [repoFact({ rel: '', tracked_count: 'x', untracked_count: null, branch: 7, push_state: 'synced' })],
  }));
  assert.equal(r.light, 'green', '计数脏 ⇒ 当 0（脏值不该把灯染红）');
  assert.equal(r.repos[0].tracked_count, 0);
  assert.equal(r.repos[0].untracked_count, 0);
  assert.equal(r.repos[0].branch, null, '非字符串的 branch ⇒ null（旧实现的"没有分支"就是 null）');
  assert.equal(r.partial, false, 'partial 只认 true（脏值不算"没扫完"）');
  assert.equal(r.truncated_repos, 0, '负数/脏数 ⇒ 0');
  assert.equal(r.git_available, false, 'git_available 只认 true');
});

test('repos 里的非对象条目被丢掉（脏形状 ⇒ 0 仓库 ⇒ no_repo 灰，而不是崩）', () => {
  const r = project(factsOf({ repos: [null, 'x', 7, repoFact({ push_state: 'synced' })] }));
  assert.equal(r.repos.length, 1);
  assert.equal(r.light, 'green');
  const allBad = project(factsOf({ repos: [null, 'x'] }));
  assert.equal(allBad.reason, 'no_repo');
});

test('safeGitLightState：不认识的颜色 ⇒ 灰（与前端同一红线：绝不落到绿）', () => {
  assert.equal(safeGitLightState('red'), 'red');
  assert.equal(safeGitLightState('green'), 'green');
  for (const bad of [undefined, null, '', 'GREEN', 'synced', {}]) {
    assert.equal(safeGitLightState(bad), 'grey', `${String(bad)} 必须落灰`);
  }
});

test('纯模块：`gitlight.js` 里没有 fs / child_process / db（判定不在宿主做，这是 #1272 的止血口径）', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/gitlight.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /node:child_process|node:fs|node:net|from '\.\/db\.js'/,
    '投影模块必须保持纯：只吃 facts，不碰磁盘/子进程/连接池');
  assert.doesNotMatch(src, /\bspawn\(|\bexecSync\(|\bexecFile\(/, '不许出现任何 git 执行');
});

test('detached（branch=null，push_state=unknown）⇒ 🟡 unknown（不是绿：没上游就没资格承诺已同步）', () => {
  const r = project(one({ branch: null, push_state: 'unknown' }));
  assert.equal(r.light, 'yellow');
  assert.equal(r.reason, 'unknown');
});

test('0 仓库但 truncated_repos>0 ⇒ partial=true（不许把「仓库数封顶/发现被截断」谎报成完整结论）', () => {
  // 写侧契约允许 `{partial:false, truncated_repos:1, repos:[]}`（`internal.js` 三格分别校验）。
  const r = project({ partial: false, git_available: true, outer_repo_covered: false, truncated_repos: 1, repos: [] });
  assert.equal(r.light, 'grey');
  assert.equal(r.reason, 'no_repo');
  assert.equal(r.partial, true, 'truncated_repos>0 也算没扫完');
  assert.equal(r.truncated_repos, 1);
});
