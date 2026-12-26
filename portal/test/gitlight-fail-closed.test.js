// 单测：收工灯的**宿主 git 执行路径不存在**（issue #1272 止血）+ 读侧的 400/404 语义（issue #1276 沿用）。
//
// 钉两件事，缺一不可：
//   ① **宿主没有 git 执行路径**（源码层）：`http.js` / `coach-loop.js` / `gitlight.js` /
//      `gitlight-snapshot.js` 四个文件**完全不碰 child_process**，也不调用旧的 `getGitLight(...)`；
//      旧的 git 侧单测 `portal/test/gitlight.test.js`（要真 git + 真仓库才能跑）依然不在。
//      为什么这条要钉在源码上：漏洞是「git 以 uid=0 执行了**用户仓库**`.git/config` 里的 `core.fsmonitor`」
//      （实测 marker 属主 uid=0），它只在真仓库 + 真 git + root 下发作，`node --test` 造不出来；
//      但「有没有 spawn 子进程」是纯静态事实，源码级哨兵是这里**唯一可用的硬判据**。
//   ② **对外表现是灰，不是绿、也不是崩**（HTTP 层）：#1276 之后灯**会**亮彩色了（判据见
//      `gitlight-projection.test.js` 与 `gitlight-snapshot-http.test.js`），这里只钉剩下两格：
//      「没有可用快照 ⇒ 灰」与「400/404 语义与止血前逐字一致」（cwd 形态非法 ⇒ 400；目录不存在 /
//      是 symlink ⇒ 404）。404 退化成 200 灰最糟——它会把一个不存在的目录显示成「有仓库没查」。
//
// 环境纪律：不碰真实用户空间（`userSpaceRoot` 注入临时目录）、不连 DB（FakePool）、不跑 git；
// 临时目录 teardown 里 `rmSync`（前缀 `station-gitlight-fc-` 由 `tmp-hygiene.test.js` 现取到）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import { GitLightFakePool, USER, aliveContainer } from './git-light-harness.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC_HTTP = path.join(REPO, 'portal', 'src', 'http.js');
const SRC_COACH_LOOP = path.join(REPO, 'portal', 'src', 'coach-loop.js');
const SRC_GITLIGHT = path.join(REPO, 'portal', 'src', 'gitlight.js');
const SRC_GITLIGHT_SNAPSHOT = path.join(REPO, 'portal', 'src', 'gitlight-snapshot.js');
const TEST_GITLIGHT = path.join(REPO, 'portal', 'test', 'gitlight.test.js');

const TOKEN = 'gitlight-fail-closed-session-token';

const tmpRoots = [];
function trackTmp(p) { tmpRoots.push(p); return p; }
test.after(() => {
  for (const p of tmpRoots) fs.rmSync(p, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// ① 源码层：宿主 git 执行路径必须不存在（#1276 之后仍然成立）
// ---------------------------------------------------------------------------

test('#1272/#1276：旧的 git 侧单测仍不在，`gitlight.js` 已重建为**纯投影**（不碰磁盘与子进程）', () => {
  assert.equal(fs.existsSync(TEST_GITLIGHT), false,
    'portal/test/gitlight.test.js 必须继续不在（它靠真 git + 真仓库造档位，那些判据已随 #1275 搬进容器、并改由 facts 夹具钉住）');
  assert.equal(fs.existsSync(SRC_GITLIGHT), true,
    '#1276 重建的 `gitlight.js` 必须在（颜色聚合搬回 portal，且必须是纯函数模块）');
  const pure = fs.readFileSync(SRC_GITLIGHT, 'utf8');
  assert.doesNotMatch(pure, /node:child_process|node:fs|from '\.\/db\.js'/,
    '投影模块 import 了 fs / 子进程 / 连接池 ⇒ 它不再能被单测干净地跑（判据本身也就脏了）');
});

test('#1272/#1276：读侧两个入口都不再引用 getGitLight，也不直连投影模块', () => {
  for (const [file, src] of [[SRC_HTTP, fs.readFileSync(SRC_HTTP, 'utf8')], [SRC_COACH_LOOP, fs.readFileSync(SRC_COACH_LOOP, 'utf8')]]) {
    const label = path.relative(REPO, file);
    assert.doesNotMatch(src, /getGitLight\s*\(/, `${label} 还在调用 getGitLight(...)`); // 只钉调用形状：注释里允许提旧函数名
    // 单一通路钉子：两个入口都必须经 `gitlight-snapshot.js` 读快照（各自 import 投影模块就会各写一份
    // 新鲜度/存活判据，漂了的症状是「界面绿灯、判官说没有 git 证据」）。
    assert.match(src, /from '\.\/gitlight-snapshot\.js'/, `${label} 没走共用的读侧模块`);
    assert.doesNotMatch(src, /from '\.\/gitlight\.js'/, `${label} 绕过快照模块直接 import 投影（新鲜度口径会各写一份）`);
  }
});

test('#1272/#1276：读侧的四个文件完全不碰 child_process（漏 import 也算灯没灭，钉在最外层）', () => {
  // 上面那条只钉住了"那个模块"。这里钉的是**类**：只要这几个文件里还出现子进程 API，
  // 就有机会在宿主（portal 容器以 root 跑）执行用户可控代码 ⇒ 同一个洞换个名字回来。
  const files = [[SRC_HTTP, SRC_HTTP], [SRC_COACH_LOOP, SRC_COACH_LOOP], [SRC_GITLIGHT, SRC_GITLIGHT], [SRC_GITLIGHT_SNAPSHOT, SRC_GITLIGHT_SNAPSHOT]];
  for (const [file] of files) {
    const src = fs.readFileSync(file, 'utf8');
    const label = path.relative(REPO, file);
    assert.doesNotMatch(src, /node:child_process/, `${label} 还 import 了 child_process`);
    // 裸 `'child_process'` 也要拦：`import cp from 'child_process'; cp.spawn(...)` 绕得过上面的钉子。
    assert.doesNotMatch(src, /['"]child_process['"]/, `${label} 还 import 了裸 'child_process'（命名空间别名同样能起子进程）`);
    assert.doesNotMatch(src, /(?<![.\w])(?:spawn|spawnSync|execFile|execFileSync|execSync|exec)\s*\(/,
      `${label} 还在起子进程（负向后瞻只为不误伤 RegExp.exec：钉的是没有点号前缀的那个 exec）`);
    // 命名空间别名调用（`cp.spawn(...)`）也要拦：上面那条只抓无点号前缀的直接调用。
    assert.doesNotMatch(src, /\.\s*(?:spawn|spawnSync|execFile|execFileSync|execSync)\s*\(/,
      `${label} 还在经命名空间别名起子进程（cp.spawn(...)）`);
  }
});

// ---------------------------------------------------------------------------
// ② HTTP 层：没有可用快照 ⇒ 灰；400/404 语义不变
// ---------------------------------------------------------------------------

/**
 * 起一个只带临时用户空间的 portal。`userSpaceRoot` 指到 /tmp，`projects/x` 由调用方自己建，
 * 于是 200 / 404 两条路径都在临时目录里跑完，不读宿主真实工位。
 * @param {object} [opts]
 * @param {Array} [opts.snapshots] `git_light_snapshots` 种子行
 * @param {Array} [opts.containers] `containers` 种子行（默认**无容器** ⇒ 读侧判容器不在）
 * @returns {Promise<{base: string, userSpaceRoot: string, conf: object, pool: GitLightFakePool, close: () => Promise<void>}>}
 */
async function bootPortal({ snapshots = [], containers = [] } = {}) {
  const userSpaceRoot = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-gitlight-fc-')));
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

/** 在临时用户空间里建一个工位项目目录 `<userSpaceRoot>/<fde>/projects/<name>`，返回其绝对路径。 */
function mkProject(userSpaceRoot, name) {
  const dir = path.join(userSpaceRoot, USER.fde_name, 'projects', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function gitLightFetch(base, cookieName, cwdParam) {
  return fetch(`${base}/api/git-light?cwd=${encodeURIComponent(cwdParam)}`, {
    headers: { cookie: `${cookieName}=${TOKEN}` },
  });
}

test('#1276：目录存在但没有快照 ⇒ ⚪ grey / no_snapshot（灰，不是绿也不是崩）', async () => {
  const { base, userSpaceRoot, conf, close } = await bootPortal({ containers: [aliveContainer()] });
  try {
    mkProject(userSpaceRoot, 'x'); // 目录存在、容器活着，但库里一行快照都没有
    const res = await gitLightFetch(base, conf.cookie.name, '~/projects/x');
    const raw = await res.text(); // 只读一次：`assert` 的消息参数会求值，`await res.text()` 当消息使会先吃掉 body
    assert.equal(res.status, 200, raw);
    const body = JSON.parse(raw);
    assert.equal(body.light, 'grey', '⚪ 是"没判"唯一的灯：绿是承诺，没判就不能承诺');
    assert.equal(body.reason, 'no_snapshot');
    assert.equal(body.snapshot_available, false, '读侧要能把"没结论"和"结论是灰"分开（coach-loop 靠它判 null）');
    assert.equal(body.git_available, false, '必须如实说「没跑 git」，否则前端会把灰读成「跑了但没结果」');
    assert.equal(body.primary, null);
    assert.deepEqual(body.repos, []);
    assert.deepEqual(body.counts, { red: 0, yellow: 0, grey: 0, green: 0 });
    assert.equal(body.partial, true, '没结论 ⇒ 这不是一个完整结论');
    assert.equal(body.outer_repo, false);
    assert.equal(body.truncated_repos, 0);
    assert.equal(body.cwd, '~/projects/x', 'cwd 原样回显（前端展开态按它对齐）');
    assert.ok(!Number.isNaN(Date.parse(body.checked_at)), 'checked_at 必须是合法 ISO 时间（前端直接渲染它）');
  } finally {
    await close();
  }
});

test('#1276：连容器都没有 ⇒ ⚪ container_unavailable（容器闸门排在快照之前，两者都是灰）', async () => {
  const { base, userSpaceRoot, conf, close } = await bootPortal(); // 无 containers 行、无快照行
  try {
    mkProject(userSpaceRoot, 'x');
    const res = await gitLightFetch(base, conf.cookie.name, '~/projects/x');
    const body = JSON.parse(await res.text());
    assert.equal(res.status, 200);
    assert.equal(body.light, 'grey');
    assert.equal(body.reason, 'container_unavailable',
      '容器不在时"这份快照会不会被更新"都不成立 ⇒ 先报容器不在，不报 no_snapshot');
    assert.equal(body.snapshot_available, false);
  } finally {
    await close();
  }
});

test('#1272：目录不存在仍是 404、symlink 仍是 404、cwd 形态非法仍是 400（语义与止血前一致）', async () => {
  const { base, userSpaceRoot, conf, close } = await bootPortal({ containers: [aliveContainer()] });
  try {
    // 404：`projects/nope` 没建过。灰灯不能把它吞成 200（否则前端显示成「有仓库没查」）。
    const gone = await gitLightFetch(base, conf.cookie.name, '~/projects/nope');
    const goneRaw = await gone.text();
    assert.equal(gone.status, 404, goneRaw);
    assert.equal(JSON.parse(goneRaw).error.code, 'not_found');

    // 404：symlink 不跟随（与 `/api/dirs`、`/api/files/tree` 同一口径，防 jail 内外串门）。
    const real = mkProject(userSpaceRoot, 'real');
    fs.symlinkSync(real, path.join(userSpaceRoot, USER.fde_name, 'projects', 'linked'), 'dir');
    const linked = await gitLightFetch(base, conf.cookie.name, '~/projects/linked');
    const linkedRaw = await linked.text();
    assert.equal(linked.status, 404, linkedRaw);
    assert.equal(JSON.parse(linkedRaw).error.code, 'not_found');

    // 400：cwd 形态非法（绝对路径 / 多级目录都不收）。
    for (const bad of ['/etc', '~/projects/a/b', '~/home/x']) {
      const res = await gitLightFetch(base, conf.cookie.name, bad);
      const raw = await res.text();
      assert.equal(res.status, 400, `${bad} 应当 400，实际 ${res.status}：${raw}`);
      assert.equal(JSON.parse(raw).error.code, 'validation_failed');
    }
  } finally {
    await close();
  }
});

test('#1276：校验在**读库之前**（不合法的 cwd 不会去查快照表，也不会 spawn 任何东西）', async () => {
  const { base, conf, pool, close } = await bootPortal({ containers: [aliveContainer()] });
  try {
    for (const bad of ['/etc', '~/projects/a/b']) {
      const res = await gitLightFetch(base, conf.cookie.name, bad);
      assert.equal(res.status, 400, bad);
    }
    assert.equal(pool.gitLightSql.length, 0, `非法 cwd 不该打到快照表，实际发了 ${pool.gitLightSql.length} 条查询`);
  } finally {
    await close();
  }
});

test('#1276：coach-loop 的 git 证据走读侧，且「无快照」仍按 null 处理（不是「干净」）', () => {
  // 源码级：它必须经共用的读侧模块，并把「快照不可用」映射成 null；旧的宿主 git 路径不能借道回来。
  const src = fs.readFileSync(SRC_COACH_LOOP, 'utf8');
  assert.match(src, /snapshot_available/, 'null 的判据必须是"快照不可用"（三扇门），不是硬编码 null');
  assert.doesNotMatch(src, /const gitLight = null;/, '证据不能再被硬写成常量 null（#1272 的止血形状，本单已恢复）');
  assert.doesNotMatch(src, /SELECT fde_name FROM containers/, '取 fde_name 的那条查询随宿主 git 路径一起删了');
});
