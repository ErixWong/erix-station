// 单测：收工灯 **fail-closed**（issue #1272 P0 止血，决策 D9 的红线「⚪ 不得渲染成绿」）。
//
// 钉两件事，缺一不可：
//   ① **宿主 git 执行路径真的被摘掉了**（源码层）：`gitlight.js` 模块与它的单测都不在了，
//      `http.js` / `coach-loop.js` 都不再 import `getGitLight`，而且这两个文件**完全不碰 child_process**。
//      为什么这条要钉在源码上：漏洞是「git 以 uid=0 执行了**用户仓库**`.git/config` 里的 `core.fsmonitor`」
//      （实测 marker 属主 uid=0），它只在真仓库 + 真 git + root 下发作，`node --test` 造不出来；
//      但「有没有 spawn 子进程」是纯静态事实，源码级哨兵是这里**唯一可用的硬判据**。
//   ② **对外表现是灰，不是绿、也不是崩**（HTTP 层）：`GET /api/git-light` 恒返
//      `light=grey` + `reason=snapshot_unavailable`，且 400/404 语义与止血前逐字一致
//      （cwd 形态非法 ⇒ 400；目录不存在 / 是 symlink ⇒ 404）。灰灯比没灯糟在哪：把「没判」
//      说成「判过了」；而 404 退化成 200 灰更糟——它会把一个不存在的目录显示成「有仓库没查」。
//
// 恢复亮灯 = 后续单 #1274（runner 侧判定）/ #1275（36 条判据随实现搬过去）/ #1276（文档同步）；
// 本单**不补**判定判据，别在这里"顺手"加绿。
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
import { FakePool } from './fake-pool.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC_HTTP = path.join(REPO, 'portal', 'src', 'http.js');
const SRC_COACH_LOOP = path.join(REPO, 'portal', 'src', 'coach-loop.js');
const MODULE_GITLIGHT = path.join(REPO, 'portal', 'src', 'gitlight.js');
const TEST_GITLIGHT = path.join(REPO, 'portal', 'test', 'gitlight.test.js');

const tmpRoots = [];
function trackTmp(p) { tmpRoots.push(p); return p; }
test.after(() => {
  for (const p of tmpRoots) fs.rmSync(p, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// ① 源码层：宿主 git 执行路径必须已经不存在
// ---------------------------------------------------------------------------

test('#1272：gitlight 模块与它的单测都已整文件删除（判据随 #1275 搬 runner 侧，本单不补）', () => {
  assert.equal(fs.existsSync(MODULE_GITLIGHT), false, 'portal/src/gitlight.js 必须已删除（它就是以 root 跑 git 的那条路径）');
  assert.equal(fs.existsSync(TEST_GITLIGHT), false, 'portal/test/gitlight.test.js 必须随之删除（它 import 的模块已不在）');
});

test('#1272：http.js / coach-loop.js 都不再引用 getGitLight', () => {
  for (const [file, src] of [[SRC_HTTP, fs.readFileSync(SRC_HTTP, 'utf8')], [SRC_COACH_LOOP, fs.readFileSync(SRC_COACH_LOOP, 'utf8')]]) {
    const label = path.relative(REPO, file);
    assert.doesNotMatch(src, /from\s+['"]\.\/gitlight\.js['"]/, `${label} 还在 import ./gitlight.js`);
    assert.doesNotMatch(src, /getGitLight\s*\(/, `${label} 还在调用 getGitLight(...)`); // 只钉调用形状：注释里允许提旧函数名（上面那段历史就靠它交代为何返灰）
  }
});

test('#1272：http.js / coach-loop.js 完全不碰 child_process（漏 import 也算灯没灭，钉在最外层）', () => {
  // 上面那条只钉住了"那个模块"。这里钉的是**类**：只要这两个文件里还出现子进程 API，
  // 就有机会在宿主（portal 容器以 root 跑）执行用户可控代码 ⇒ 同一个洞换个名字回来。
  for (const [file, src] of [[SRC_HTTP, fs.readFileSync(SRC_HTTP, 'utf8')], [SRC_COACH_LOOP, fs.readFileSync(SRC_COACH_LOOP, 'utf8')]]) {
    const label = path.relative(REPO, file);
    assert.doesNotMatch(src, /node:child_process/, `${label} 还 import 了 child_process`);
    assert.doesNotMatch(src, /(?<![.\w])(?:spawn|spawnSync|execFile|execFileSync|execSync|exec)\s*\(/,
      `${label} 还在起子进程（负向后瞻只为不误伤 RegExp.exec：钉的是没有点号前缀的那个 exec）`);
  }
});

// ---------------------------------------------------------------------------
// ② HTTP 层：恒灰，且 400/404 语义不变
// ---------------------------------------------------------------------------

const TOKEN = 'gitlight-fail-closed-session-token';
const USER = {
  id: '00000000-0000-4000-8000-0000000000a1',
  login: 'alice', display_name: 'alice', role: 'fde', fde_name: 'alice',
  auth_source: 'local', status: 'active',
};

/**
 * 起一个只带临时用户空间的 portal。`userSpaceRoot` 指到 /tmp，`projects/x` 由调用方自己建，
 * 于是 200 / 404 两条路径都在临时目录里跑完，不读宿主真实工位。
 * @returns {Promise<{base: string, userSpaceRoot: string, conf: object, pool: FakePool, close: () => Promise<void>}>}
 */
async function bootPortal() {
  const userSpaceRoot = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-gitlight-fc-')));
  const staticDir = path.join(userSpaceRoot, '_static');
  fs.mkdirSync(staticDir, { recursive: true });

  const pool = new FakePool({ users: [USER] });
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

test('#1272：存在的目录也一律返 ⚪ grey / snapshot_unavailable（fail-closed，不是绿也不是崩）', async () => {
  const { base, userSpaceRoot, conf, close } = await bootPortal();
  try {
    mkProject(userSpaceRoot, 'x'); // 目录真存在：止血后它同样不该被"判"成任何颜色
    const res = await gitLightFetch(base, conf.cookie.name, '~/projects/x');
    const raw = await res.text(); // 只读一次：`assert` 的消息参数会求值，`await res.text()` 当消息使会先吃掉 body
    assert.equal(res.status, 200, raw);
    const body = JSON.parse(raw);
    assert.equal(body.light, 'grey', '⚪ 是唯一的止血灯：绿是承诺，没判就不能承诺');
    assert.equal(body.reason, 'snapshot_unavailable');
    assert.equal(body.git_available, false, '必须如实说「没跑 git」，否则前端会把灰读成「跑了但没结果」');
    assert.equal(body.primary, null);
    assert.deepEqual(body.repos, []);
    assert.deepEqual(body.counts, { red: 0, yellow: 0, grey: 0, green: 0 });
    assert.equal(body.partial, false);
    assert.equal(body.outer_repo, false);
    assert.equal(body.truncated_repos, 0);
    assert.equal(body.cwd, '~/projects/x', 'cwd 原样回显（前端展开态按它对齐）');
    assert.ok(!Number.isNaN(Date.parse(body.checked_at)), 'checked_at 必须是合法 ISO 时间（前端直接渲染它）');
  } finally {
    await close();
  }
});

test('#1272：目录不存在仍是 404、symlink 仍是 404、cwd 形态非法仍是 400（语义与止血前一致）', async () => {
  const { base, userSpaceRoot, conf, close } = await bootPortal();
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

test('#1272：coach-loop 的 git 证据恒为 null（判官按「无 git 证据」处理，不是「干净」）', async () => {
  // 源码级：那段取证据的分支必须已经收成常量 null，且**不再查 containers 表拿 fde_name**
  // （查询本身留着就会诱使下一个人把 getGitLight 接回去）。
  const src = fs.readFileSync(SRC_COACH_LOOP, 'utf8');
  assert.match(src, /const gitLight = null;/, 'loadEvidence 必须把 git 证据固定为 null');
  assert.doesNotMatch(src, /SELECT fde_name FROM containers/, '取 fde_name 的那条查询随宿主 git 路径一起删了');
});
