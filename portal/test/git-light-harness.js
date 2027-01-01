// 测试侧共享装置（**不是** test 文件）：收工灯读侧（#1276）需要的「起一个 portal + 喂快照」。
//
// 为什么单独一份：`gitlight-fail-closed.test.js`（源码级钉子 + 400/404 + 无行灰）与
// `gitlight-snapshot-http.test.js`（彩色 / stale / 容器不在）都要起同一个 portal、都要喂
// `git_light_snapshots` 与 `containers`；复制两份的话，改一侧的 boot 参数时另一侧会**静默漂移**。
//
// 红线（docs/testing.md §2.1）：注入 fake pool、不碰真实 DB / 真实用户空间 / 子进程。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import { FakePool } from './fake-pool.js';
import { GIT_LIGHT_SNAPSHOT_SQL, GIT_LIGHT_CONTAINER_SQL } from '../src/gitlight-snapshot.js';

export const TOKEN = 'gitlight-snapshot-session-token';
export const USER = {
  id: '00000000-0000-4000-8000-0000000000a1',
  login: 'alice', display_name: 'alice', role: 'fde', fde_name: 'alice',
  auth_source: 'local', status: 'active',
};

const tmpRoots = [];
after(() => {
  for (const p of tmpRoots) fs.rmSync(p, { recursive: true, force: true });
});

/** 一条 `facts.repos[]` 的**完整**形状（与 `internal.js` 的白名单逐键对齐：缺键 = 契约没长这样；
 *  `head_sha` 为 PR #1385 评审补的格位，同步跟上）。 */
export function repoFact(over = {}) {
  return {
    rel: '', branch: 'main', no_commits: false, has_content: false, nested_count: 0,
    tracked_count: 0, untracked_count: 0, status_truncated: false,
    check_state: 'ok', push_state: 'unknown', head_sha: 'a'.repeat(40),
    ...over,
  };
}

/** 一份 facts（`git_light_snapshots.facts`）的完整形状。 */
export function facts(over = {}) {
  return {
    partial: false, git_available: true, outer_repo_covered: false, truncated_repos: 0,
    repos: [],
    ...over,
  };
}

/**
 * 叠了 `git_light_snapshots` 与 `containers` 的 FakePool。
 * ⚠ 只认领读侧那**两条** SELECT，且**钉住 SQL 文案**：产品改了 SQL 而 fake 没跟上时，
 * 这里当场抛（而不是把新 SQL 当未知放行 ⇒ 「读错表也绿」的假绿）。
 */
export class GitLightFakePool extends FakePool {
  constructor({ users = [], snapshots = [], containers = [] } = {}) {
    super({ users });
    /** `[{fde_id, cwd, facts, received_at}]` */
    this.gitLightSnapshots = snapshots;
    /** `[{user_id, status, revoked_at, last_heartbeat, created_at}]` */
    this.containers = containers;
    this.gitLightSql = [];
  }

  async query(sql, params = []) {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    if (flat.includes('FROM git_light_snapshots')) {
      assertSql(flat, GIT_LIGHT_SNAPSHOT_SQL.replace(/\s+/g, ' ').trim(), '快照 SELECT');
      this.gitLightSql.push({ sql, params });
      const [fdeId, cwd] = params;
      const row = this.gitLightSnapshots.find((r) => r.fde_id === fdeId && r.cwd === cwd) ?? null;
      // 只回 SELECT 点名的两列（真 PG 不会顺手把整行给你）。
      return { rows: row ? [{ facts: row.facts, received_at: row.received_at }] : [], rowCount: row ? 1 : 0 };
    }
    if (flat.includes('FROM containers')) {
      assertSql(flat, GIT_LIGHT_CONTAINER_SQL.replace(/\s+/g, ' ').trim(), '容器存活 SELECT');
      this.gitLightSql.push({ sql, params });
      const [userId] = params;
      // 真 SQL 是 `ORDER BY created_at DESC LIMIT 1`：多条容器行时取**最新**那条。
      const rows = this.containers
        .filter((c) => c.user_id === userId && c.status !== 'removed' && (c.revoked_at ?? null) === null)
        .slice()
        .sort((a, b) => new Date(b.created_at ?? 0) - new Date(a.created_at ?? 0));
      const top = rows[0];
      return {
        rows: top ? [{ status: top.status, last_heartbeat: top.last_heartbeat ?? null }] : [],
        rowCount: top ? 1 : 0,
      };
    }
    return super.query(sql, params);
  }
}

function assertSql(got, want, label) {
  if (!got.includes(want)) {
    throw new Error(`fake：${label} 的 SQL 文案变了（fake 没跟着改 ⇒ 别把未知 SQL 当已知放行）\n  期望含：${want}\n  实际：${got}`);
  }
}

/**
 * 起一个只带临时用户空间的 portal（`userSpaceRoot` 指 /tmp，不读宿主真实工位）。
 * @param {object} [opts]
 * @param {Array} [opts.snapshots] `git_light_snapshots` 的种子行
 * @param {Array} [opts.containers] `containers` 的种子行
 */
export async function bootGitLightPortal({ snapshots = [], containers = [], prefix = 'station-gitlight-read-' } = {}) {
  const userSpaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(userSpaceRoot);
  const staticDir = path.join(userSpaceRoot, '_static');
  fs.mkdirSync(staticDir, { recursive: true });

  const pool = new GitLightFakePool({ users: [USER], snapshots, containers });
  pool.sessions.push({
    id: 'ls1', user_id: USER.id, token_hash: auth.hashToken(TOKEN),
    created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000),
    last_seen_at: new Date(), revoked_at: null,
  });

  const conf = {
    userSpaceRoot,
    staticDir,
    cookie: cookieSettings('dev-http', 604_800),
    sessionTtlSeconds: 604_800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 900_000, blockMs: 60_000, maxEntries: 10_000 },
    totpRateLimit: { maxFailures: 5, windowMs: 900_000, blockMs: 60_000, perTokenMaxFailures: 5, maxEntries: 10_000 },
    kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30_000,
    maxLoginLength: 128, maxPasswordLength: 256,
  };
  const server = createServer({ pool, config: conf });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    userSpaceRoot,
    conf,
    pool,
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

/** 在临时用户空间里建一个工位项目目录 `<userSpaceRoot>/<fde>/projects/<name>`。 */
export function mkProject(userSpaceRoot, name) {
  const dir = path.join(userSpaceRoot, USER.fde_name, 'projects', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function gitLightFetch(base, cookieName, cwdParam) {
  return fetch(`${base}/api/git-light?cwd=${encodeURIComponent(cwdParam)}`, {
    headers: { cookie: `${cookieName}=${TOKEN}` },
  });
}

/** 起 portal（默认顺手把 `~/projects/p1` 建出来）→ 跑 fn → 无论成败都 close。 */
export async function withGitLightPortal({ snapshots = [], containers = [], makeDir = true } = {}, fn) {
  const app = await bootGitLightPortal({ snapshots, containers });
  if (makeDir) mkProject(app.userSpaceRoot, 'p1');
  try {
    return await fn(app);
  } finally {
    await app.close();
  }
}

/** `GET /api/git-light` 一次，返回 `{res, body}`。 */
export async function getGitLightPayload(app, cwd = GIT_LIGHT_TEST_CWD) {
  const res = await gitLightFetch(app.base, app.conf.cookie.name, cwd);
  return { res, body: await res.json() };
}

/** coach-loop 的候选行（只需读侧用得到的几列）。 */
export function coachCandidate(over = {}) {
  return { session_id: 's1', user_id: USER.id, cwd: GIT_LIGHT_TEST_CWD, last_run_id: null, title: '会话T', ...over };
}

/** 安静日志（`makeDefaultDeps` 要的 `log`）。 */
export const QUIET_LOG = { log() {}, info() {}, warn() {}, error() {} };

/** 测试用的会话目录（快照主键的一半，两个测试文件共用）。 */
export const GIT_LIGHT_TEST_CWD = '~/projects/p1';

/**
 * 一条快照行（`received_at` 是**服务端**时刻，这里给 `Date`，与 pg 驱动交给应用层的形状一致）。
 * 缺省 `received_at` = 2s 前 ⇒ 新鲜；要测 stale 就自己传。
 */
export function snapRow(over = {}) {
  return {
    fde_id: USER.id, cwd: GIT_LIGHT_TEST_CWD, version: 1,
    facts: facts({ repos: [repoFact({ rel: '', tracked_count: 1 })] }),
    received_at: new Date(Date.now() - 2_000),
    ...over,
  };
}

/** 活容器的种子行（心跳刚刚刷过 ⇒ 读侧判「活」）。 */
export function aliveContainer(over = {}) {
  return {
    user_id: USER.id, status: 'running', revoked_at: null,
    last_heartbeat: new Date(), created_at: new Date(Date.now() - 86_400_000),
    ...over,
  };
}
