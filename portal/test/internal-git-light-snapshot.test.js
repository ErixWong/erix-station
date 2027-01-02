// 单测（issue #1274，方案 B 第 1 张）：`PUT /api/internal/git-light` 的写侧契约。
//
// 这里测的是「上报一份事实之后，库里到底多了什么、以及哪些话不许客户端说」：
//   · 身份与时间**只能**由服务端定（token 推身份、`statement_timestamp()` 推时间）——这两条一旦能让
//     客户端自称，症状都不是报错而是「灯的颜色不对」：身份写错 = A 的快照写进 B 的灯，时间写错 =
//     读侧「多久没更新」的过期判据永久失效；
//   · CAS 必须**在一条语句里**（读-判-写三段就有竞态窗口，而这条通道的并发面恰恰是「两个采集端/
//     乱序重试」）⇒ 本文件既断言结果，也断言**发给池子的 SQL 文本形状**（假池按 SQL 说的做，
//     把 WHERE 删掉假池就会少一层拒绝，用例立刻红）；
//   · 契约是跨进程的（worker/agentd/portal 三方不同发布节奏）⇒ 未知键**拒绝**而不是静默丢弃，
//     理由与判据都在下面。
// 隔离约定（docs/testing.md §2.1）：注入假池，不碰真实 DB。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import { hashToken } from '../src/auth.js';
import { FakeInternalPool, seedClaimable } from './fake-internal-pool.js';
import {
  InternalError,
  authenticateContainer,
  putGitLightSnapshot,
  parseGitLightSnapshotBody,
  validateGitLightFacts,
  GIT_LIGHT_MAX_REPOS,
  GIT_LIGHT_CHECK_STATES,
  GIT_LIGHT_PUSH_STATES,
} from '../src/internal.js';

const FDE = 'a0000000-0000-4000-8000-000000000001';
const OTHER_FDE = 'b0000000-0000-4000-8000-000000000002';
const CWD = '~/projects/demo';

function repo(overrides = {}) {
  return {
    rel: '',
    branch: 'main',
    no_commits: false,
    has_content: true,
    nested_count: 0,
    tracked_count: 0,
    untracked_count: 0,
    status_truncated: false,
    check_state: 'ok',
    push_state: 'synced',
    head_sha: 'a'.repeat(40),
    ...overrides,
  };
}

function facts(overrides = {}) {
  return { partial: false, truncated_repos: 0, git_available: true, outer_repo_covered: false, repos: [repo()], ...overrides };
}

function body(overrides = {}) {
  return { cwd: CWD, base_version: 0, facts: facts(), ...overrides };
}

/**
 * 假池：真按 SQL 的语义模拟 `git_light_snapshots`（红线：不把未知 SQL 当未知放行）。
 * 模拟的是三条判据的来源：① `INSERT … SELECT … WHERE $3 = 1 OR EXISTS (…)` 那个「无行时 base 必须为 0」
 * 守卫；② `ON CONFLICT … WHERE git_light_snapshots.version = EXCLUDED.version - 1` 这一条 CAS；
 * ③ `RETURNING` 只在真写进去时给行。少实现任何一条，这里的用例就会红。
 */
class GitLightPool {
  constructor(rows = []) {
    this.rows = rows.map((r) => ({ ...r })); // [{fde_id, cwd, version, facts, received_at}]
    this.sqlLog = [];
  }

  find(fdeId, cwd) {
    return this.rows.find((r) => r.fde_id === fdeId && r.cwd === cwd) ?? null;
  }

  async query(sql, params = []) {
    const norm = String(sql).replace(/\s+/g, ' ').trim();
    this.sqlLog.push({ sql: norm, params });
    if (/^INSERT INTO git_light_snapshots/i.test(norm)) return this.#upsert(norm, params);
    if (/^SELECT version FROM git_light_snapshots WHERE fde_id = \$1 AND cwd = \$2/i.test(norm)) {
      const row = this.find(params[0], params[1]);
      return { rows: row ? [{ version: row.version }] : [], rowCount: row ? 1 : 0 };
    }
    throw new Error(`未预期的 SQL：${norm.slice(0, 120)}`);
  }

  #upsert(sql, params) {
    // 语句形状是契约的一部分：假池先拒掉「形状漂了」的 SQL，而不是静默按老语义继续算。
    assert.match(sql, /ON CONFLICT \(fde_id, cwd\) DO UPDATE/, 'upsert 目标必须是 PK (fde_id, cwd)');
    assert.match(sql, /WHERE git_light_snapshots\.version = EXCLUDED\.version - 1/, 'CAS 谓词必须在（删了它就没有拒绝）');
    assert.match(sql, /RETURNING version, received_at/, 'RETURNING 两列');
    assert.match(sql, /statement_timestamp\(\)/, 'received_at 由服务端时钟写');
    assert.doesNotMatch(sql, /^\s*(BEGIN|COMMIT)\b/i, '不写显式事务边界：一条语句自己就是原子的');
    assert.equal(params.length, 4, '参数只有 fde_id/cwd/version/facts —— received_at 不得是第 5 个参数（那等于让客户端报时间）');
    const [fdeId, cwd, nextVersion, factsJson] = params;
    const existing = this.find(fdeId, cwd);
    // ① 无行时的守卫：`WHERE $3::bigint = 1 OR EXISTS (…)`
    const insertGuardPasses = nextVersion === 1 || existing != null;
    if (!insertGuardPasses) return { rows: [], rowCount: 0 };
    if (!existing) {
      const row = {
        fde_id: fdeId, cwd, version: nextVersion, facts: JSON.parse(factsJson), received_at: new Date('2026-01-01T00:00:00.000Z'),
      };
      this.rows.push(row);
      return { rows: [{ version: row.version, received_at: row.received_at }], rowCount: 1 };
    }
    // ② 有行时的 CAS：`WHERE git_light_snapshots.version = EXCLUDED.version - 1`
    if (existing.version !== nextVersion - 1) return { rows: [], rowCount: 0 };
    existing.version += 1;
    existing.facts = JSON.parse(factsJson);
    existing.received_at = new Date(existing.received_at.getTime() + 1000);
    return { rows: [{ version: existing.version, received_at: existing.received_at }], rowCount: 1 };
  }
}

const user = { id: FDE };

async function expectHttp(fn, status, code) {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof InternalError, `应抛 InternalError，实为 ${err?.constructor?.name}`);
    assert.equal(err.status, status, `status 应为 ${status}（实为 ${err.status}：${err.message}）`);
    assert.equal(err.code, code);
    return true;
  });
}

// ---------------------------------------------------------------------------
// 成功路径与版本递增
// ---------------------------------------------------------------------------

test('成功：首报插入 version=1，回 {version, received_at}；二报 base 对上就递增', async () => {
  const pool = new GitLightPool();
  const first = await putGitLightSnapshot(pool, { user, body: body() });
  assert.deepEqual(Object.keys(first).sort(), ['received_at', 'version'], '响应体只有 version 与 received_at（不夹带别的）');
  assert.equal(first.version, 1);
  assert.equal(typeof first.received_at, 'string');
  assert.ok(Number.isFinite(Date.parse(first.received_at)), 'received_at 是 ISO 串');
  assert.equal(pool.rows.length, 1, '一个 (fde_id, cwd) 一行');
  assert.equal(pool.rows[0].fde_id, FDE, 'fde_id 取自 user.id（= token 推出的身份）');
  assert.equal(pool.rows[0].cwd, CWD);
  assert.deepEqual(pool.rows[0].facts.repos[0].rel, '');

  const second = await putGitLightSnapshot(pool, { user, body: body({ base_version: 1 }) });
  assert.equal(second.version, 2);
  assert.equal(pool.rows.length, 1, '仍是同一行（upsert 不是 append）');
  assert.ok(Date.parse(second.received_at) > Date.parse(first.received_at), 'received_at 随之刷新（服务端时钟）');
});

test('base_version 省略 / 为 null 都是「我以为还没有快照」：无行时合法首报', async () => {
  for (const base of [undefined, null]) {
    const pool = new GitLightPool();
    const b = { cwd: CWD, facts: facts() };
    if (base !== undefined) b.base_version = base;
    const r = await putGitLightSnapshot(pool, { user, body: b });
    assert.equal(r.version, 1, `base_version=${String(base)} 的首报必须合法`);
  }
});

test('已有快照时客户端还说「没有」（base_version=0/null）⇒ 409，不是静默盖掉', async () => {
  // 两个采集端同时首报的那一格：先到者插了 version=1，后到者若被当成首报就会把第一份抹掉。
  const pool = new GitLightPool([{ fde_id: FDE, cwd: CWD, version: 1, facts: facts(), received_at: new Date() }]);
  await assert.rejects(
    () => putGitLightSnapshot(pool, { user, body: body({ base_version: 0 }) }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'version_conflict');
      assert.equal(err.details.current_version, 1);
      return true;
    },
  );
});

test('base_version 冲突 ⇒ 409 version_conflict + details.current_version（真相交回采集侧）', async () => {
  const pool = new GitLightPool([{ fde_id: FDE, cwd: CWD, version: 7, facts: facts(), received_at: new Date() }]);
  await assert.rejects(
    () => putGitLightSnapshot(pool, { user, body: body({ base_version: 5 }) }),
    (err) => {
      assert.ok(err instanceof InternalError);
      assert.equal(err.status, 409);
      assert.equal(err.code, 'version_conflict');
      assert.equal(err.details.current_version, 7, '把当前版本交回去：采集侧下一轮直接以真相为 base');
      assert.equal(err.details.base_version, 5);
      return true;
    },
  );
  assert.equal(pool.rows[0].version, 7, '被拒的上报不得动库');
});

test('无行但客户端报了非 0 的 base_version ⇒ 409（current_version=0），不静默插一行进去', async () => {
  const pool = new GitLightPool();
  await assert.rejects(
    () => putGitLightSnapshot(pool, { user, body: body({ base_version: 3 }) }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'version_conflict');
      assert.equal(err.details.current_version, 0, '无行 ⇒ 当前版本是 0（不是 null、不是缺键）');
      return true;
    },
  );
  assert.equal(pool.rows.length, 0, '「还没有快照却自称有第 3 版」不得被当成首报收下');
});

test('并发：同一 base 的两份上报只有一个成功，另一个 409（CAS 是单语句，不靠读-判-写）', async () => {
  const pool = new GitLightPool([{ fde_id: FDE, cwd: CWD, version: 4, facts: facts(), received_at: new Date() }]);
  const results = await Promise.allSettled([
    putGitLightSnapshot(pool, { user, body: body({ base_version: 4 }) }),
    putGitLightSnapshot(pool, { user, body: body({ base_version: 4 }) }),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const failed = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1, '同一 base 只有一份能写进去');
  assert.equal(ok[0].value.version, 5);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason.code, 'version_conflict');
  assert.equal(pool.rows[0].version, 5, '库里只前进了一版');
});

test('不同 FDE 的同名目录互不干扰（PK 是 (fde_id, cwd) 而不是 cwd）', async () => {
  const pool = new GitLightPool();
  await putGitLightSnapshot(pool, { user, body: body() });
  await putGitLightSnapshot(pool, { user: { id: OTHER_FDE }, body: body() });
  assert.equal(pool.rows.length, 2);
  assert.deepEqual(pool.rows.map((r) => r.fde_id).sort(), [FDE, OTHER_FDE].sort());
  assert.deepEqual(pool.rows.map((r) => r.version), [1, 1], '两个灯各自从 1 开始');
});

// ---------------------------------------------------------------------------
// SQL 形状：原子性与「服务端写时间」都是可以被观测的契约
// ---------------------------------------------------------------------------

test('写入是单语句 upsert：一次成功上报恰好一条 SQL，含 CAS 谓词，且 received_at 不是参数', async () => {
  const pool = new GitLightPool();
  await putGitLightSnapshot(pool, { user, body: body() });
  assert.equal(pool.sqlLog.length, 1, `成功路径只许发一条语句（实发 ${pool.sqlLog.length} 条）：读-判-写的形状在这里等价于「没有原子性」`);
  const { sql, params } = pool.sqlLog[0];
  assert.match(sql, /^INSERT INTO git_light_snapshots \(fde_id, cwd, version, facts, received_at\)/);
  assert.match(sql, /ON CONFLICT \(fde_id, cwd\) DO UPDATE/);
  assert.match(sql, /WHERE git_light_snapshots\.version = EXCLUDED\.version - 1/, 'CAS 谓词逐字在场');
  assert.match(sql, /RETURNING version, received_at/);
  assert.match(sql, /statement_timestamp\(\)/, '时间由服务端 statement_timestamp() 写');
  assert.doesNotMatch(sql, /now\(\)\s*::|received_at\s*=\s*\$5/, '没有让客户端时间进参数的位置');
  assert.equal(params.length, 4);
  assert.equal(params[0], FDE);
  assert.equal(params[1], CWD);
  assert.equal(params[2], 1, '写进去的 version = base_version + 1');
  assert.deepEqual(JSON.parse(params[3]).repos.length, 1);
});

test('冲突路径才多发那条读（把真相读回去报 current_version）', async () => {
  const pool = new GitLightPool([{ fde_id: FDE, cwd: CWD, version: 9, facts: facts(), received_at: new Date() }]);
  await expectHttp(() => putGitLightSnapshot(pool, { user, body: body({ base_version: 1 }) }), 409, 'version_conflict');
  assert.equal(pool.sqlLog.length, 2);
  assert.match(pool.sqlLog[1].sql, /^SELECT version FROM git_light_snapshots WHERE fde_id = \$1 AND cwd = \$2$/);
});

// ---------------------------------------------------------------------------
// 校验面：身份/时间/形态/值域
// ---------------------------------------------------------------------------

test('客户端自称身份或时间 ⇒ 400，details.field 点名是哪一格', async () => {
  for (const field of ['fde_id', 'user_id', 'container_id', 'received_at', 'checked_at']) {
    const pool = new GitLightPool();
    const b = body();
    b[field] = field.endsWith('_at') ? '2026-01-01T00:00:00Z' : FDE;
    await assert.rejects(
      () => putGitLightSnapshot(pool, { user, body: b }),
      (err) => {
        assert.equal(err.status, 400, `${field} 应 400`);
        assert.equal(err.code, 'validation_failed');
        assert.equal(err.details.field, field, `details.field 必须点名 ${field}，而不是笼统说「未知字段」`);
        return true;
      },
      field,
    );
    assert.equal(pool.sqlLog.length, 0, `${field} 被拒时不得已经发过 SQL`);
  }
});

test('身份不接受 null 版（显式传 null 也是「客户端想说自己是谁/什么时候」）', async () => {
  for (const field of ['fde_id', 'user_id', 'container_id', 'received_at', 'checked_at']) {
    await expectHttp(() => putGitLightSnapshot(new GitLightPool(), { user, body: body({ [field]: null }) }), 400, 'validation_failed');
  }
});

test('cwd 非法 ⇒ 400 details.field=cwd（与 chat_sessions.cwd 同一把尺）', async () => {
  for (const cwd of ['projects/demo', '~/projects', '~/projects/a/b', '~/projects/..', '~/projects/.', '', null, 42, '~/projects/a/b '.trimEnd() + '/']) {
    await assert.rejects(
      () => putGitLightSnapshot(new GitLightPool(), { user, body: body({ cwd }) }),
      (err) => {
        assert.equal(err.status, 400);
        assert.equal(err.code, 'validation_failed');
        assert.equal(err.details.field, 'cwd', '字段名是 cwd（不是 sessions.js 里的 project_id）：让客户端拿着 project_id 去改 cwd 是白跑一趟');
        return true;
      },
      JSON.stringify(cwd),
    );
  }
});

test('facts 畸形 ⇒ 400：布尔档位、负整数、非整数、超条数、非法枚举、缺键、未知键', async () => {
  const cases = [
    ['facts 不是对象', () => body({ facts: 'nope' })],
    ['facts 是数组', () => body({ facts: [] })],
    ['缺 repos', () => body({ facts: { partial: false, git_available: true, outer_repo_covered: false, truncated_repos: 0 } })],
    ['partial 非布尔', () => body({ facts: facts({ partial: 'false' }) })],
    ['git_available 非布尔', () => body({ facts: facts({ git_available: 1 }) })],
    ['outer_repo_covered 缺键', () => body({ facts: (() => { const f = facts(); delete f.outer_repo_covered; return f; })() })],
    ['truncated_repos 负数', () => body({ facts: facts({ truncated_repos: -1 }) })],
    ['truncated_repos 非整数', () => body({ facts: facts({ truncated_repos: 1.5 }) })],
    ['truncated_repos 是字符串', () => body({ facts: facts({ truncated_repos: '2' }) })],
    ['repos 不是数组', () => body({ facts: facts({ repos: {} }) })],
    [`repos 超过 ${GIT_LIGHT_MAX_REPOS} 条`, () => body({ facts: facts({ repos: Array.from({ length: GIT_LIGHT_MAX_REPOS + 1 }, (_, i) => repo({ rel: `r${i}` })) }) })],
    ['repo 条目不是对象', () => body({ facts: facts({ repos: ['x'] }) })],
    ['repo 缺键（rel 都不给）', () => body({ facts: facts({ repos: [(() => { const r = repo(); delete r.rel; return r; })()] }) })],
    ['rel 绝对路径', () => body({ facts: facts({ repos: [repo({ rel: '/etc' })] }) })],
    ['rel 含 ..', () => body({ facts: facts({ repos: [repo({ rel: '../elsewhere' })] }) })],
    ['rel 含 ..（中间段）', () => body({ facts: facts({ repos: [repo({ rel: 'a/../b' })] }) })],
    ['rel 非字符串', () => body({ facts: facts({ repos: [repo({ rel: 3 })] }) })],
    ['branch 是数字', () => body({ facts: facts({ repos: [repo({ branch: 7 })] }) })],
    ['nested_count 负数', () => body({ facts: facts({ repos: [repo({ nested_count: -2 })] }) })],
    ['tracked_count 非整数', () => body({ facts: facts({ repos: [repo({ tracked_count: 1.2 })] }) })],
    ['untracked_count 缺键', () => body({ facts: facts({ repos: [(() => { const r = repo(); delete r.untracked_count; return r; })()] }) })],
    ['check_state 非法枚举', () => body({ facts: facts({ repos: [repo({ check_state: 'fine' })] }) })],
    ['check_state 大小写不作数', () => body({ facts: facts({ repos: [repo({ check_state: 'OK' })] }) })],
    ['push_state 非法枚举', () => body({ facts: facts({ repos: [repo({ push_state: 'ahead' })] }) })],
    // head_sha 缺键不在这里（旧版 agentd 兼容 ⇒ 按 null 收，正向用例在下面）。
    ['head_sha 大写（git 对象名是小写 hex）', () => body({ facts: facts({ repos: [repo({ head_sha: 'A'.repeat(40) })] }) })],
    ['head_sha 短串', () => body({ facts: facts({ repos: [repo({ head_sha: 'abc' })] }) })],
    ['head_sha 非 hex（40 长但含 g）', () => body({ facts: facts({ repos: [repo({ head_sha: 'g'.repeat(40) })] }) })],
    ['head_sha 是数字', () => body({ facts: facts({ repos: [repo({ head_sha: 7 })] }) })],
    ['repo 未知键（文件名列表）', () => body({ facts: facts({ repos: [repo({ files: ['a.js'] })] }) })],
    ['repo 未知键（diff）', () => body({ facts: facts({ repos: [repo({ diff: '@@' })] }) })],
    ['repo 未知键（remote URL）', () => body({ facts: facts({ repos: [repo({ remote_url: 'git@x:y.git' })] }) })],
    ['repo 未知键（stderr）', () => body({ facts: facts({ repos: [repo({ stderr: 'fatal' })] }) })],
    ['facts 未知键（颜色！颜色由读侧推导）', () => body({ facts: facts({ light: 'red' }) })],
    ['顶层未知键', () => body({ light: 'red' })],
    ['顶层未知键（颜色放顶层）', () => body({ color: 'green' })],
    ['body 是数组', () => [1, 2]],
  ];
  for (const [name, make] of cases) {
    const pool = new GitLightPool();
    await assert.rejects(
      () => putGitLightSnapshot(pool, { user, body: make() }),
      (err) => {
        assert.ok(err instanceof InternalError, `${name}：应抛 InternalError`);
        assert.equal(err.status, 400, `${name}：应 400（实为 ${err.status}）`);
        assert.equal(err.code, 'validation_failed');
        assert.ok(typeof err.details?.field === 'string' && err.details.field !== '', `${name}：必须点名 details.field`);
        return true;
      },
      name,
    );
    assert.equal(pool.sqlLog.length, 0, `${name}：校验未过不得发 SQL`);
  }
});

test('未知键是**拒绝**而不是丢弃：错拼字段名不能拿 200（理由见 gitLightRejectUnknown）', () => {
  // 「tracked」代替「tracked_count」是采集侧最可能犯的错：丢弃路线上它永远拿 2xx，
  // 而读侧拿到的一直是 undefined ⇒ 灯按「无变更」亮绿，症状只是颜色不对。
  assert.throws(() => validateGitLightFacts(facts({ repos: [repo({ tracked: 3 })] })), (err) => {
    assert.equal(err.status, 400);
    assert.equal(err.details.field, 'facts.repos[0].tracked');
    return true;
  });
  assert.throws(() => validateGitLightFacts(facts({ truncated: 1 })), (err) => {
    assert.equal(err.details.field, 'facts.truncated');
    return true;
  });
});

test('值域逐字钉住：check_state 五档 / push_state 三档（unknown 必须在内——旧映射有这一档）', () => {
  assert.deepEqual([...GIT_LIGHT_CHECK_STATES], ['ok', 'busy', 'unreadable', 'unchecked_partial', 'git_unavailable']);
  assert.deepEqual([...GIT_LIGHT_PUSH_STATES], ['synced', 'unpushed_or_diverged', 'unknown']);
  assert.ok(GIT_LIGHT_PUSH_STATES.includes('unknown'), '拿不到 upstream 时既不能承诺 synced 也不能报 unpushed_or_diverged');
  for (const checkState of GIT_LIGHT_CHECK_STATES) {
    for (const pushState of GIT_LIGHT_PUSH_STATES) {
      assert.deepEqual(validateGitLightFacts(facts({ repos: [repo({ check_state: checkState, push_state: pushState })] }))
        .repos[0].check_state, checkState);
    }
  }
  assert.equal(GIT_LIGHT_MAX_REPOS, 20, '与旧 GIT_LIGHT_MAX_REPOS 同值');
});

test('head_sha 白名单接受（PR #1385 评审补格：#1244 切片 5 文档门禁钉 commit 的事实源）：40 位小写 hex 逐字透传，null = 没有 HEAD 可读（如实缺格）', () => {
  const sha = 'd'.repeat(40);
  assert.equal(validateGitLightFacts(facts({ repos: [repo({ head_sha: sha })] })).repos[0].head_sha, sha);
  // null + no_commits 是 0 提交仓库的真实形状（采集侧同一份 HEAD 事实的两个说法）。
  const f = validateGitLightFacts(facts({ repos: [repo({ head_sha: null, no_commits: true, has_content: true, branch: null, check_state: 'ok', push_state: 'unknown' })] }));
  assert.equal(f.repos[0].head_sha, null, 'null 合法：缺格是事实不是漏报');
  // 缺键（旧版 agentd/worker 还没采这一格）⇒ 按 null 收（升级顺序：portal 先于存量 FDE 容器换像；
  // 若缺键 400 会把旧容器的整份 git-light 上报拒掉）。
  const missing = repo();
  delete missing.head_sha;
  assert.equal(validateGitLightFacts(facts({ repos: [missing] })).repos[0].head_sha, null,
    '缺键 ⇒ null（旧版采集端兼容）');
  // 形状不对 ⇒ 400 且点名（与邻居字段同一把尺：宁可拒，不静默兼容）。
  assert.throws(() => validateGitLightFacts(facts({ repos: [repo({ head_sha: 'deadbeef' })] })), (err) => {
    assert.equal(err.status, 400);
    assert.equal(err.details.field, 'facts.repos[0].head_sha');
    return true;
  });
});

test('规范化返回：只含白名单键、键序固定；branch=null 合法（无 commit 的仓库没有分支）', () => {
  const f = validateGitLightFacts(facts({ repos: [repo({ branch: null, no_commits: true, has_content: false })] }));
  assert.deepEqual(Object.keys(f), ['partial', 'git_available', 'outer_repo_covered', 'truncated_repos', 'repos']);
  assert.deepEqual(Object.keys(f.repos[0]), [
    'rel', 'branch', 'no_commits', 'has_content', 'nested_count', 'tracked_count', 'untracked_count',
    'status_truncated', 'check_state', 'push_state', 'has_remote', 'head_sha',
  ]);
  assert.equal(f.repos[0].branch, null);
  assert.equal(f.repos[0].rel, '', "rel='' = 外层仓库本身（合法且是主用例）");
  assert.equal(parseGitLightSnapshotBody(body()).baseVersion, 0);
  assert.equal(parseGitLightSnapshotBody(body({ base_version: null })).baseVersion, 0);
  assert.equal(parseGitLightSnapshotBody(body({ base_version: 12 })).baseVersion, 12);
  assert.throws(() => parseGitLightSnapshotBody(body({ base_version: -1 })), (e) => e.status === 400 && e.details.field === 'base_version');
  assert.throws(() => parseGitLightSnapshotBody(body({ base_version: 1.5 })), (e) => e.status === 400 && e.details.field === 'base_version');
  assert.throws(() => parseGitLightSnapshotBody(body({ base_version: '3' })), (e) => e.status === 400 && e.details.field === 'base_version');
});

// ---------------------------------------------------------------------------
// 鉴权：容器 token 是唯一的门（不要求 X-Claim-Token）
// ---------------------------------------------------------------------------

test('authenticateContainer：无效 token / 缺头 / 已吊销 ⇒ 401（本端点复用它，不另建一套）', async () => {
  const { pool, token } = seedClaimable();
  await expectHttp(() => authenticateContainer(pool, 'nope'), 401, 'token_invalid');
  await expectHttp(() => authenticateContainer(pool, undefined), 401, 'token_invalid');
  await expectHttp(() => authenticateContainer(pool, ''), 401, 'token_invalid');
  const revoked = new FakeInternalPool({
    users: [{ id: 'u1', login: 'alice', status: 'active' }],
    containers: [{
      id: 'c1', user_id: 'u1', status: 'running',
      revoked_at: new Date(), fde_name: 'alice', container_name: 'fde-alice',
    }],
    // #1345：容器令牌真值 = api_tokens(kind='container')；容器 revoked_at 经 COALESCE 合并 ⇒ token_revoked。
    apiTokens: [{ id: 'at-revoked', user_id: 'u1', container_id: 'c1', token_hash: hashToken(token), kind: 'container', revoked_at: null }],
  });
  await expectHttp(() => authenticateContainer(revoked, token), 401, 'token_revoked');
});

// ---------------------------------------------------------------------------
// 路由面（http.js）：方法、Content-Type、无 X-Claim-Token 也能成
// ---------------------------------------------------------------------------
/**
 * 在 `seedClaimable` 的池子上叠一张 `git_light_snapshots` 假表（其余 SQL 交回它）。
 * 用**包一层**而不是继承：`FakeInternalPool` 的构造签名是种子对象，而 `seedClaimable` 已经把
 * user / container / token 三件套配好了——继承就得把那份种子重抄一遍。
 */
function withGitLightTable(inner) {
  const table = new GitLightPool();
  return {
    table,
    query: (sql, params = []) => (/git_light_snapshots/i.test(String(sql))
      ? table.query(sql, params)
      : inner.query(sql, params)),
  };
}

const BASE_CONFIG = {
  sessionTtlSeconds: 604800,
  sessionRenewIntervalSeconds: 3600,
  pendingTokenTtlSeconds: 120,
  totp: { issuer: 'erix-station-test', digits: 6, period: 30, window: 1 },
  loginRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, maxEntries: 10000 },
  totpRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 100, maxEntries: 10000 },
  kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
  maxLoginLength: 128, maxPasswordLength: 256,
};

async function withServer(run) {
  const seeded = seedClaimable();
  const pool = withGitLightTable(seeded.pool);
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-light-route-'));
  const config = { ...BASE_CONFIG, cookie: cookieSettings('dev-git-light', 604800), staticDir };
  const server = createServer({ pool, config, log: { warn() {}, info() {}, error() {}, debug() {} } });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  try {
    await run({
      base: `http://127.0.0.1:${server.address().port}`,
      token: seeded.token, userId: seeded.userId, pool,
    });
  } finally {
    server.closeAllConnections?.();
    await new Promise((res) => server.close(res));
    fs.rmSync(staticDir, { recursive: true, force: true });
  }
}

test('路由面：PUT 通（**不带 X-Claim-Token**）、身份取 token、CAS 冲突 409、方法/鉴权/Content-Type 各归各位', async () => {
  await withServer(async ({ base, token, userId, pool }) => {
    const url = `${base}/api/internal/git-light`;
    const put = (b, opts = {}) => fetch(url, {
      method: opts.method ?? 'PUT',
      headers: {
        authorization: `Bearer ${opts.token === undefined ? token : opts.token}`,
        'content-type': opts.contentType === undefined ? 'application/json' : opts.contentType,
        ...(opts.claim ? { 'x-claim-token': opts.claim } : {}),
      },
      body: JSON.stringify(b),
    });

    // ① 成功路径：**没有** X-Claim-Token 也必须通（快照不是 run 资源，见 http.js 路由注释）
    const ok = await put(body());
    assert.equal(ok.status, 200, '不带 X-Claim-Token 必须能报：否则大家都在跑的时候没人在报灯');
    const okJson = await ok.json();
    assert.deepEqual(Object.keys(okJson).sort(), ['received_at', 'version']);
    assert.equal(okJson.version, 1);
    assert.ok(Number.isFinite(Date.parse(okJson.received_at)));

    // ② 归属 = token 属主：body 里没有任何身份字段，库里那一行照样归到 seedClaimable 的 u1
    assert.equal(pool.table.rows.length, 1);
    assert.equal(pool.table.rows[0].fde_id, userId);
    assert.equal(pool.table.rows[0].cwd, CWD);

    // ③ 递增 + CAS 冲突
    assert.equal((await put(body({ base_version: 1 }))).status, 200);
    const conflict = await put(body({ base_version: 1 }));
    assert.equal(conflict.status, 409);
    const conflictJson = await conflict.json();
    assert.equal(conflictJson.error.code, 'version_conflict');
    assert.equal(conflictJson.error.details.current_version, 2, '把真相交回采集侧：下一轮直接以 2 为 base');
    assert.equal(pool.table.rows[0].version, 2, '被拒的上报不得动库');

    // ④ 客户端自称身份 ⇒ 400 并点名是哪一格（不是笼统的「未知字段」）
    const selfId = await put(body({ fde_id: 'deadbeef-dead-4ead-8ead-deadbeefdead' }));
    assert.equal(selfId.status, 400);
    assert.equal((await selfId.json()).error.details.field, 'fde_id');
    const selfTime = await put(body({ received_at: '2026-01-01T00:00:00Z' }));
    assert.equal(selfTime.status, 400);
    assert.equal((await selfTime.json()).error.details.field, 'received_at');

    // ⑤ cwd 形态 400（宿主绝对路径不收——那正是 #890 三层不一致的来源）
    const badCwd = await put(body({ cwd: '/home/x/projects/demo' }));
    assert.equal(badCwd.status, 400);
    assert.equal((await badCwd.json()).error.details.field, 'cwd');

    // ⑥ 方法与鉴权门
    assert.equal((await put(body(), { method: 'POST' })).status, 405, '只有 PUT');
    const noToken = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body()) });
    assert.equal(noToken.status, 401);
    assert.equal((await noToken.json()).error.code, 'token_invalid');
    assert.equal((await put(body(), { token: 'wrong-token' })).status, 401);
    assert.equal((await put(body({ fde_id: userId }), { contentType: 'text/plain' })).status, 400,
      'Content-Type 门（requireJson）在 body 校验之前，与本端点无关也照旧生效');
  });
});

test('路由面：已吊销的容器 token 被拒（复用 authenticateContainer，本端点没另建一套门）', async () => {
  const token = 'tok-git-light-revoked';
  const pool = withGitLightTable(new FakeInternalPool({
    users: [{ id: FDE, login: 'alice', display_name: 'Alice', status: 'active' }],
    containers: [{
      id: 'c1', user_id: FDE, status: 'running',
      revoked_at: new Date(), fde_name: 'alice', container_name: 'fde-alice',
    }],
    // #1345：容器令牌真值 = api_tokens(kind='container')；容器 revoked_at 经 COALESCE 合并 ⇒ token_revoked。
    apiTokens: [{ id: 'at-revoked', user_id: FDE, container_id: 'c1', token_hash: hashToken(token), kind: 'container', revoked_at: null }],
  }));
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-light-route-revoked-'));
  const config = { ...BASE_CONFIG, cookie: cookieSettings('dev-git-light-rv', 604800), staticDir };
  const server = createServer({ pool, config, log: { warn() {}, info() {}, error() {}, debug() {} } });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/internal/git-light`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body()),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'token_revoked');
    assert.equal(pool.table.rows.length, 0, '被拒的上报不得落库');
  } finally {
    server.closeAllConnections?.();
    await new Promise((res) => server.close(res));
    fs.rmSync(staticDir, { recursive: true, force: true });
  }
});

test('has_remote（fix-270102-32 B3）：缺键按未知收（null，旧采集端兼容）；在场必须布尔（true/false 如实，其它 400 点名）', () => {
  assert.equal(validateGitLightFacts(facts({ repos: [repo()] })).repos[0].has_remote, null,
    '缺键 ⇒ null（≠false：「没报」与「报了没有」是两个事实）');
  assert.equal(validateGitLightFacts(facts({ repos: [repo({ has_remote: true })] })).repos[0].has_remote, true);
  assert.equal(validateGitLightFacts(facts({ repos: [repo({ has_remote: false })] })).repos[0].has_remote, false);
  // PR #1420 评审 N1：显式 null 也按 null（未知）收——与 head_sha 同形，采集端报「不知道」不是谎话；
  // 在场且非 null 仍必须布尔（400 点名不变）。
  assert.equal(validateGitLightFacts(facts({ repos: [repo({ has_remote: null })] })).repos[0].has_remote, null,
    '显式 null ⇒ null（不是 400，也不是 false）');
  assert.throws(() => validateGitLightFacts(facts({ repos: [repo({ has_remote: 'yes' })] })), (err) => {
    assert.equal(err.status, 400);
    assert.equal(err.details.field, 'facts.repos[0].has_remote');
    return true;
  });
});
