// portal/test/mcp-hub.test.js —— 平台侧 MCP 进程池的判据（issue #946 阶段 2a，契约 docs/design/mcp-integration.md §形态③）
//
// 覆盖：
//   HA-1 授权判据四格（未安装 / enabled=false / 非 published / 非 mcp ⇒ 拒绝，且 reason 是稳定名字）
//   HA-2 懒启动 + 常驻复用（两次调用同一 pid，假 server 计数 2）
//   HA-3 崩溃自动重启（第一次调用后自杀 ⇒ 下一次调用重新起来并成功）
//   HA-4 凭据注入子进程 env，但**不出现在结果正文/错误体**（哨兵值断言）
//   HA-5 必需凭据缺失 ⇒ 不 spawn、错误里只有槽位名
//   HA-6 启动失败 ⇒ 指数退避闸门（第二次直接 `mcp_backoff`，零 spawn）
//   HA-7 调用超时 ⇒ `mcp_call_timeout`（短超时注入，不真等 60 s）
//   HA-8 `health()` 形状 + `shutdown()` 真回收进程组
//   HA-9 子进程 env 白名单（平台 `ERIX_*` 不外泄给第三方 server）
//
// 不碰真实 DB：`HubFakePool` 只认本文件用到的三条 SQL 形状，遇到不认识的直接抛（缺 handler 不许静默）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test, { afterEach } from 'node:test';

import {
  DENY_REASONS, HUB_ERRORS, HTTP_STATUS_FOR_HUB_ERROR, STDIO_ENV_ALLOWLIST, MCP_MAX_FRAME_BYTES,
  authorizeMcpCall, buildStdioEnv, createMcpHub, credFilePath, readSlotCredentials,
  redactValues, resolveCredsDir,
} from '../src/mcp-hub.js';

const FAKE_SERVER = fileURLToPath(new URL('./fake-mcp-server.js', import.meta.url));

const SENTINEL = 'SENTINEL-CRED-9f3c1a7b';

// ---- 夹具生命周期：mkdtemp 与注册 rm 必须同条用例闭环（#880 口径，同 market-mcp.test.js） ----
const tmpDirs = [];
function mkTmp(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mcp-hub-${tag}-`));
  tmpDirs.push(dir);
  return dir;
}
const hubs = [];
afterEach(async () => {
  while (hubs.length > 0) {
    const hub = hubs.pop();
    await hub.shutdown().catch(() => {});
  }
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true, maxRetries: 3 });
});

function trackedHub(opts) {
  const hub = createMcpHub(opts);
  hubs.push(hub);
  return hub;
}

// ---------------------------------------------------------------------------
// fake pool：只认 loadServerSpec / authorizeMcpCall 的 SQL 形状
// ---------------------------------------------------------------------------
class HubFakePool {
  constructor({ items = [] } = {}) {
    this.items = items;   // [{id, slug, kind, state, manifest, slots, installs:[{fde_id, enabled}]}]
    this.queries = [];
  }

  item(slug) { return this.items.find((i) => i.slug === slug); }

  async query(sql, params = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    this.queries.push({ sql: s, params });
    if (/^SELECT id, slug, kind, state, manifest FROM capability_items WHERE slug = \$1$/.test(s)) {
      const it = this.item(params[0]);
      if (!it) return { rows: [] };
      return { rows: [{ id: it.id, slug: it.slug, kind: it.kind, state: it.state, manifest: it.manifest }] };
    }
    if (/^SELECT name, inject, required FROM capability_params WHERE item_id = \$1 ORDER BY name$/.test(s)) {
      const it = this.items.find((i) => i.id === params[0]);
      return { rows: (it?.slots ?? []).map((sl) => ({ name: sl.name, inject: sl.inject, required: sl.required })) };
    }
    if (s.includes('FROM capability_items i') && s.includes('LEFT JOIN fde_capability_installs')) {
      const [slug, fdeId] = params;
      const it = this.item(slug);
      if (!it) return { rows: [] };
      const inst = (it.installs ?? []).find((x) => x.fde_id === fdeId);
      return {
        rows: [{
          id: it.id,
          slug: it.slug,
          kind: it.kind,
          state: it.state,
          no_install_row: inst === undefined,
          installed_and_enabled: inst !== undefined && inst.enabled === true,
        }],
      };
    }
    throw new Error(`HubFakePool: 未预期的 SQL：${s}`);
  }
}

/** 造一条 mcp 条目（默认已发布、已安装且启用）。 */
function mcpItem({ slug = 'acme-search', slots = [], manifest = {}, state = 'published', installs = [{ fde_id: 'fde-1', enabled: true }], flags = [] } = {}) {
  return {
    id: `item-${slug}`,
    slug,
    kind: 'mcp',
    state,
    installs,
    slots,
    manifest: {
      transport: 'stdio',
      command: process.execPath,
      // `--role stdio` 是假 server 的「我是被测目标」闸：被 `node --test` 直接当测试文件跑时
      // 没有这个 argv ⇒ 夹具立刻退 0（惰性），否则它会永远等 stdin 而把整片测试挂死。
      args: [FAKE_SERVER, '--role', 'stdio', ...flags],
      ...manifest,
    },
  };
}

function credDirWith(values = {}) {
  const dir = mkTmp('creds');
  for (const [name, value] of Object.entries(values)) {
    fs.writeFileSync(path.join(dir, name), value, { mode: 0o600 });
  }
  return dir;
}

function counterPath(root, name = 'counter') {
  return path.join(root, `${name}.count`);
}

function readCounter(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter((x) => x !== '').length;
  } catch {
    return 0;
  }
}

/**
 * 等一个 pid 真的消失（父进程会自动 reap ⇒ `kill(pid,0)` 抛 ESRCH）。
 * 为什么需要它：假 server 的自杀是「把回包 flush 完再退」，而下一次调用可能
 * 在同一个事件轮里就把帧写到那个**将死**的 stdin 上（libuv 的 poll 可以抢在 timer 前）
 * ⇒ 不等旧进程死透就断言「下次调用是新进程」会随机红。
 */
async function waitForGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

// ---------------------------------------------------------------------------
// HA-1 授权判据
// ---------------------------------------------------------------------------
test('HA-1 授权判据：三条全成立才放行，否则给出稳定 reason', async () => {
  const ok = mcpItem({ slug: 'ok-srv' });
  const pool = new HubFakePool({
    items: [
      ok,
      mcpItem({ slug: 'no-install', installs: [] }),
      mcpItem({ slug: 'disabled', installs: [{ fde_id: 'fde-1', enabled: false }] }),
      mcpItem({ slug: 'draft', state: 'draft' }),
      { ...mcpItem({ slug: 'a-skill' }), kind: 'skill' },
    ],
  });

  assert.deepEqual(await authorizeMcpCall({ pool, fdeId: 'fde-1', slug: 'ok-srv' }),
    { allowed: true, itemId: 'item-ok-srv', slug: 'ok-srv' });
  assert.deepEqual((await authorizeMcpCall({ pool, fdeId: 'fde-1', slug: 'no-install' })).reason,
    DENY_REASONS.NOT_INSTALLED);
  assert.deepEqual((await authorizeMcpCall({ pool, fdeId: 'fde-1', slug: 'disabled' })).reason,
    DENY_REASONS.DISABLED);
  assert.deepEqual((await authorizeMcpCall({ pool, fdeId: 'fde-1', slug: 'draft' })).reason,
    DENY_REASONS.NOT_PUBLISHED);
  assert.deepEqual((await authorizeMcpCall({ pool, fdeId: 'fde-1', slug: 'a-skill' })).reason,
    DENY_REASONS.NOT_MCP);
  assert.deepEqual((await authorizeMcpCall({ pool, fdeId: 'fde-1', slug: 'ghost' })).reason,
    DENY_REASONS.ITEM_NOT_FOUND);
  // 别的 FDE 装了不算数（必须是**这个** FDE 的行）
  assert.deepEqual((await authorizeMcpCall({ pool, fdeId: 'fde-9', slug: 'ok-srv' })).reason,
    DENY_REASONS.NOT_INSTALLED);
});

// ---------------------------------------------------------------------------
// HA-2 懒启动 + 常驻复用
// ---------------------------------------------------------------------------
test('HA-2 懒启动并常驻复用：两次调用打在同一个进程上', async () => {
  const root = mkTmp('reuse');
  const counter = counterPath(root);
  const pool = new HubFakePool({ items: [mcpItem({ flags: ['--counter', counter] })] });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 20 });

  assert.deepEqual(hub.health('acme-search'), { state: 'absent', lastErrorCode: null, lastSeenAt: null });
  const r1 = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'a' } });
  const pid1 = hub.health('acme-search').pid;
  const r2 = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'b' } });
  const pid2 = hub.health('acme-search').pid;

  assert.ok(Number.isInteger(pid1) && pid1 > 0, `期望有 pid，实际 ${String(pid1)}`);
  assert.equal(pid2, pid1, '第二次调用必须复用同一个常驻进程');
  assert.match(JSON.stringify(r1), /calls=1/);
  assert.match(JSON.stringify(r2), /calls=2/);
  assert.equal(readCounter(counter), 2);
  assert.equal(hub.health('acme-search').state, 'ready');
  assert.ok(typeof hub.health('acme-search').lastSeenAt === 'string');
});

// ---------------------------------------------------------------------------
// HA-3 崩溃自动重启
// ---------------------------------------------------------------------------
test('HA-3 崩溃后下一次调用自动重启成功（不是在本次调用里重试）', async () => {
  const root = mkTmp('crash');
  const counter = counterPath(root);
  const pool = new HubFakePool({
    items: [mcpItem({ flags: ['--counter', counter, '--suicide-after', '1'] })],
  });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 20 });

  const first = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });
  const pid1 = hub.health('acme-search').pid;
  assert.match(JSON.stringify(first), /calls=1/);
  assert.ok(await waitForGone(pid1), `假 server 应在回完第一帧后自杀（pid=${String(pid1)}）`);
  // 进程已死但条目还在 ⇒ `health` 必须如实报 `exited`（不能继续报 `ready`）
  assert.equal(hub.health('acme-search').state, 'exited');

  // 假 server 回完第一帧就自杀；下一次调用必须自己把它重新拉起来（新 pid、计数从 1 重新开始）
  const second = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });
  const pid2 = hub.health('acme-search').pid;
  assert.match(JSON.stringify(second), /calls=1/, '重启后是个新进程，假 server 的调用计数应归零');
  assert.notEqual(pid2, pid1, `重启必须换新进程（pid1=${String(pid1)} pid2=${String(pid2)}）`);
  assert.equal(hub.health('acme-search').state, 'ready');
  assert.equal(hub.health('acme-search').lastErrorCode, null);
  assert.equal(readCounter(counter), 2, '两次调用各打一次上游（崩溃的那次没有第二次尝试）');
});

// ---------------------------------------------------------------------------
// HA-4 凭据注入但不外流
// ---------------------------------------------------------------------------
test('HA-4 凭据只进子进程 env：注入得到证明，且不出现在结果正文与错误体里', async () => {
  const root = mkTmp('cred');
  const counter = counterPath(root);
  const outbox = path.join(root, 'outbox');
  const creds = credDirWith({ 'acme-search.API_TOKEN': SENTINEL });
  const pool = new HubFakePool({
    items: [mcpItem({
      slots: [{ name: 'API_TOKEN', inject: 'env', required: true }],
      flags: ['--counter', counter, '--outbox', outbox, '--cred-slot', 'API_TOKEN',
        '--leak-stderr'],
    })],
  });
  const hub = trackedHub({ pool, credsDir: creds, callTimeoutMs: 5000, closeGraceMs: 20 });

  const result = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });
  // ① 注入成立：子进程真的看见了这个 env（值只落在测试自己的 outbox 文件里）
  assert.equal(fs.readFileSync(outbox, 'utf8'), `API_TOKEN=${SENTINEL}`);
  // ② 结果正文里没有值
  assert.ok(!JSON.stringify(result).includes(SENTINEL), `结果正文不得含凭据：${JSON.stringify(result)}`);
  assert.match(JSON.stringify(result), /slot=API_TOKEN present=true/);

  // ③ 死在途：假 server 把凭据值漏进 stderr，而错误消息会带 stderr 尾巴 ⇒
  //    脱敏必须把它替成 `***API_TOKEN`：错误体里不得出现真值。
  await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });   // 第二次：顺带证明复用正常
  const err = await hub.callTool({ slug: 'acme-search', tool: 'die', args: {} }).then(() => null, (e) => e);
  assert.equal(err?.code, HUB_ERRORS.UNREACHABLE);
  const message = String(err?.message ?? '');
  assert.ok(message.includes('***API_TOKEN'), `脱敏未生效（应看到 ***API_TOKEN）：${message}`);
  assert.ok(!JSON.stringify(hub.health('acme-search')).includes(SENTINEL), '条目状态里也不得存着值');
  assert.ok(!message.includes(SENTINEL), `错误消息不得含凭据值：${message}`);
});

test('HA-5 必需凭据缺失 ⇒ 不 spawn，错误里只有槽位名', async () => {
  const root = mkTmp('nocred');
  const counter = counterPath(root);
  const pool = new HubFakePool({
    items: [mcpItem({
      slots: [{ name: 'API_TOKEN', inject: 'env', required: true }],
      flags: ['--counter', counter],
    })],
  });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 20 });

  await assert.rejects(() => hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} }),
    (err) => err.code === HUB_ERRORS.CREDS_MISSING);
  assert.equal(readCounter(counter), 0, '缺凭据不许把进程拉起来（零上游请求）');
  assert.equal(hub.health('acme-search').lastErrorCode, HUB_ERRORS.CREDS_MISSING);
});

// ---------------------------------------------------------------------------
// HA-6 启动失败退避
// ---------------------------------------------------------------------------
test('HA-6 启动失败 ⇒ 退避闸门拦住第二次（零 spawn），有上限', async () => {
  const root = mkTmp('backoff');
  const counter = counterPath(root);
  const pool = new HubFakePool({ items: [mcpItem({ flags: ['--counter', counter, '--start-fail'] })] });
  const hub = trackedHub({
    pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 20,
    backoffBaseMs: 100_000,          // 故意给一个很长的退避：闸门必须拦得住
    backoffMaxMs: 400_000,
  });

  const e1 = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} })
    .then(() => null, (err) => err);
  assert.equal(e1?.code, HUB_ERRORS.UNREACHABLE, '第一次是启动失败（不是退避）');

  const e2 = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} })
    .then(() => null, (err) => err);
  assert.equal(e2?.code, HUB_ERRORS.BACKOFF, '退避窗口内的第二次调用必须直接拒，不再 spawn');
  assert.equal(HTTP_STATUS_FOR_HUB_ERROR[e2.code], 429);
  assert.equal(readCounter(counter), 0, '假 server 一起就退，counter 恒 0；退避闸门不得让它被反复 spawn');
  assert.equal(hub.health('acme-search').lastErrorCode, HUB_ERRORS.BACKOFF);
});

// ---------------------------------------------------------------------------
// HA-7 超时
// ---------------------------------------------------------------------------
test('HA-7 调用超时 ⇒ mcp_call_timeout，并回收挂住的进程', async () => {
  const root = mkTmp('hang');
  const counter = counterPath(root);
  const pool = new HubFakePool({ items: [mcpItem({ flags: ['--counter', counter, '--hang'] })] });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 300, closeGraceMs: 20 });

  const err = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} }).then(() => null, (e) => e);
  assert.equal(err?.code, HUB_ERRORS.TIMEOUT);
  assert.equal(HTTP_STATUS_FOR_HUB_ERROR[err.code], 504);
  assert.equal(readCounter(counter), 1, '挂住的进程确实收到过一次请求（不是没发出去）');
  assert.equal(hub.health('acme-search').state, 'failed');
});

// ---------------------------------------------------------------------------
// HA-8 health 形状 + shutdown 真回收
// ---------------------------------------------------------------------------
test('HA-8 shutdown 回收进程组，health 形状稳定', async () => {
  const root = mkTmp('shutdown');
  const pool = new HubFakePool({ items: [mcpItem({ flags: ['--counter', counterPath(root)] })] });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 50 });
  hubs.pop();   // 本条自己负责关

  await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });
  const pid = hub.health('acme-search').pid;
  assert.ok(Number.isInteger(pid));
  const h = hub.health('acme-search');
  assert.deepEqual(Object.keys(h).sort(), ['lastErrorCode', 'lastSeenAt', 'pid', 'state']);

  await hub.shutdown();
  await new Promise((r) => setTimeout(r, 120));
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, `shutdown 之后 pid=${String(pid)} 必须已退出（进程组整组回收）`);
  assert.deepEqual(hub.health('acme-search'), { state: 'absent', lastErrorCode: null, lastSeenAt: null });
  await hub.shutdown();   // 幂等
});

// ---------------------------------------------------------------------------
// HA-9 env 白名单
// ---------------------------------------------------------------------------
test('HA-9 子进程 env 白名单：平台身份不外泄，只有声明过的 env 槽位进得去', () => {
  const env = buildStdioEnv({
    spec: { slots: [{ name: 'API_TOKEN', inject: 'env' }, { name: 'X_HDR', inject: 'header' }] },
    values: { API_TOKEN: 'v1', X_HDR: 'v2' },
    baseEnv: { PATH: '/usr/bin', HOME: '/home/x', ERIX_FDE_TOKEN: 'secret', STATION_DB_URL: 'postgres://x', LANG: 'en_US.UTF-8' },
  });
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/home/x', LANG: 'en_US.UTF-8', API_TOKEN: 'v1' });
  assert.ok(!('ERIX_FDE_TOKEN' in env) && !('STATION_DB_URL' in env));
  assert.deepEqual([...STDIO_ENV_ALLOWLIST], ['PATH', 'HOME', 'LANG', 'TZ', 'TMPDIR']);
});

test('HA-9b 凭据目录与文件名的口径（env 覆盖 / ~ 展开 / <slug>.<slot>）', () => {
  assert.equal(resolveCredsDir({}, '/home/u'), path.join('/home/u', '.config', 'mcp', 'creds'));
  assert.equal(resolveCredsDir({ MCP_CREDS_DIR: '/srv/creds' }, '/home/u'), '/srv/creds');
  assert.equal(resolveCredsDir({ MCP_CREDS_DIR: '~/elsewhere' }, '/home/u'), '/home/u/elsewhere');
  assert.equal(credFilePath('/srv/creds', 'acme', 'API_TOKEN'), '/srv/creds/acme.API_TOKEN');
  // 只裁行尾换行，不裁值本体（`echo > file` 会留一个 \n）
  const dir = mkTmp('trim');
  const file = path.join(dir, 'acme.API_TOKEN');
  fs.writeFileSync(file, `${SENTINEL}\n`);
  assert.deepEqual(readSlotCredentials({ dir, slug: 'acme', slots: [{ name: 'API_TOKEN' }] }),
    { values: { API_TOKEN: SENTINEL }, missing: [] });
  assert.deepEqual(readSlotCredentials({ dir, slug: 'acme', slots: [{ name: 'NOPE' }] }),
    { values: {}, missing: ['NOPE'] }, 'missing 只含槽位名，不含值');
});

// ---------------------------------------------------------------------------
// HA-10 宿主退出不得留下孤儿 MCP（`process.on('exit')` 兜底）
// ---------------------------------------------------------------------------
const FAKE_HOST = fileURLToPath(new URL('./fake-mcp-hub-host.js', import.meta.url));

test('HA-10 宿主不调 shutdown 就退出 ⇒ MCP 子进程被整组 SIGKILL（不留孤儿）', async () => {
  // 为什么要这条，而不是只看 `shutdown()` 写对了：组长 `detached:true` ⇒ 子进程**不随宿主退出**。
  // 实测到的后果不是「难看」而是**挂死**：孤儿假 server 拿着继承来的 stdout 写端，
  // 让 `node --test` 对那支测试文件的读端永远等不到 EOF ⇒ 整片测试卡住（本轮真撞上过）。
  const dir = mkTmp('orphan');
  const pidFile = path.join(dir, 'child-pid');
  const run = spawnSync(process.execPath, [FAKE_HOST, '--fake-server', FAKE_SERVER, '--pid-file', pidFile],
    { encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.status, 0, `宿主子进程应正常退出：${String(run.stderr ?? '').slice(0, 400)}`);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0, `应记录到 MCP 子进程 pid，实际 ${String(pid)}`);
  assert.ok(await waitForGone(pid), `宿主已退出，pid=${String(pid)} 却还活着（孤儿 = 兜底失效）`);
});

test('HA-10b 对照组：同一夹具走 shutdown() 时同样不留孤儿（判据不是恒真）', async () => {
  const dir = mkTmp('orphan');
  const pidFile = path.join(dir, 'child-pid');
  const run = spawnSync(process.execPath,
    [FAKE_HOST, '--fake-server', FAKE_SERVER, '--pid-file', pidFile, '--shutdown'],
    { encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.status, 0, `宿主子进程应正常退出：${String(run.stderr ?? '').slice(0, 400)}`);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(await waitForGone(pid), `shutdown() 后 pid=${String(pid)} 仍存活`);
});

// ── 评审 #950 必修②（脱敏阈值）：短凭据也必须脱 ─────────────────────────────
test('#950② 3 字符的凭据也必须被脱敏（原先 length<4 的阈值会原样漏出）', () => {
  assert.equal(redactValues('token=abc ok', { TOKEN: 'abc' }), 'token=***TOKEN ok');
  assert.equal(redactValues('x=abcdef', { X: 'abcdef' }), 'x=***X');
  assert.equal(redactValues('空值不该被当凭据', { EMPTY: '' }), '空值不该被当凭据');
});

test('#950② 短凭据经 stderr 外泄时，错误消息里必须是 ***<槽位名>（真机假 server 走 --leak-stderr）', async () => {
  const SHORT = 'k7x';                      // 3 字符：正是旧阈值会跳过的长度
  const creds = credDirWith({ 'shorty.API_TOKEN': SHORT });
  const pool = new HubFakePool({
    items: [mcpItem({
      slug: 'shorty',
      slots: [{ name: 'API_TOKEN', inject: 'env', required: true }],
      flags: ['--cred-slot', 'API_TOKEN', '--leak-stderr'],
    })],
  });
  const hub = trackedHub({ pool, credsDir: creds, callTimeoutMs: 5000, closeGraceMs: 20 });
  try {
    // `die` = 不回包直接退 ⇒ 错误消息里会带 stderr_tail（假 server 把凭据打进 stderr）
    // 错误消息就在 reject 的 error 上（`health()` 只回码，不回正文）
    const err = await hub.callTool({ slug: 'shorty', tool: 'die', args: {} }).then(
      () => null, (e) => e);
    assert.ok(err, 'die 必须失败');
    const message = String(err?.message ?? '');
    assert.ok(!message.includes(SHORT), `3 字符凭据不得出现在错误消息里：${message}`);
    assert.ok(message.includes('***API_TOKEN'), `脱敏标记应出现：${message}`);
  } finally {
    await hub.shutdown();
  }
});

// ── 评审 #950 复审③：两条各自的可跑判据 ──────────────────────────────────────
test('#950③ 组长在 grace 期间退出，仍必须对整组补 SIGKILL（否则后代没人杀）', async () => {
  const { EventEmitter } = await import('node:events');
  const killed = [];
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdin = { end() {} };
  const stream = () => {
    const st = new EventEmitter();
    st.setEncoding = () => {};
    st.destroy = () => {};
    return st;
  };
  child.stdout = stream();
  child.stderr = stream();
  child.kill = () => {};

  const pool = new HubFakePool({ items: [mcpItem({})] });
  const hub = createMcpHub({
    credsDir: credDirWith({}),
    log: () => {},
    pool,
    spawnImpl: () => child,
    killImpl: (pid, sig) => { killed.push([pid, sig]); },
    // grace 期间组长退出：`e.gone` 置位——旧代码正是靠它跳过 SIGKILL
    delay: async () => { child.emit('exit', 0, 'SIGTERM'); },
    closeGraceMs: 1,
  });
  // 让 callTool 走进「已 spawn、等握手」的状态（永不回包 ⇒ 用 shutdown 触发回收）
  const pending = hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} }).catch(() => 'rejected');
  await new Promise((r) => setImmediate(r));
  await hub.shutdown();
  await pending;

  assert.deepEqual(killed, [[-4242, 'SIGTERM'], [-4242, 'SIGKILL']],
    `组长在 grace 中退出后仍要对整组补 SIGKILL，实际 ${JSON.stringify(killed)}`);
});

test('#950⑤ 活组数超过任何上限之后，**最早那一组仍归我们**（所有权不是容量问题）', async () => {
  // 上一版用「有 512 上限的集合」证明所有权 ⇒ 活组数超上限时最老的组被淘汰，
  // 还活着的组被当成「不归我们」⇒ 后代没人杀。这一格直接把它钉住：造 600 个
  // 不同 slug 的活组（远超任何上限），再把**第一组**的组长退出，断言整组 SIGKILL 照发。
  const { EventEmitter } = await import('node:events');
  const killed = [];
  const children = new Map();
  const fakeChild = (pid) => {
    const c = new EventEmitter();
    c.pid = pid;
    c.stdin = { end() {}, write() {}, writable: true };
    const st = () => {
      const s = new EventEmitter();
      s.setEncoding = () => {};
      s.destroy = () => {};
      return s;
    };
    c.stdout = st();
    c.stderr = st();
    c.kill = () => {};
    children.set(pid, c);
    return c;
  };

  const items = Array.from({ length: 600 }, (_, i) => mcpItem({ slug: `s${String(i)}` }));
  const pool = new HubFakePool({ items });
  let nextPid = 9000;
  const hub = createMcpHub({
    credsDir: credDirWith({}),
    log: () => {},
    pool,
    spawnImpl: () => fakeChild(nextPid++),
    killImpl: (pid, sig) => { killed.push([pid, sig]); },
    closeGraceMs: 1,
    callTimeoutMs: 60_000,
  });

  // 逐个 slug 起一次调用（握手永远不回 ⇒ 停在「已 spawn、组归我们」的状态）
  const pendings = [];
  for (let i = 0; i < 600; i += 1) {
    pendings.push(hub.callTool({ slug: `s${String(i)}`, tool: 'echo', args: {} }).catch(() => 'rejected'));
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(children.size, 600, `应起满 600 个组，实际 ${String(children.size)}`);

  // **第一组**（最早、最该被任何 FIFO 上限淘汰的那一个）的组长自己退出
  children.get(9000).emit('exit', 1, null);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(killed, [[-9000, 'SIGKILL']],
    `最早那一组仍归我们 ⇒ 退出当场必须补 SIGKILL，实际 ${JSON.stringify(killed)}`);

  await hub.shutdown();
  await Promise.all(pendings);
});

test('#950④ 组长自然退出 ⇒ **当场**对整组补 SIGKILL 并摘掉 pgid（不留长命 stale pgid）', async () => {
  // 为什么必须当场扫而不是留到宿主退出：留着的 pgid 在等待期间可能被系统复用 ⇒
  // 宿主退出时那一发 SIGKILL 会打到**无关进程组**上（「只会 ESRCH」没有保证）。
  const { EventEmitter } = await import('node:events');
  const killed = [];
  const child = new EventEmitter();
  child.pid = 4343;
  // `write` 必须有：否则 `startLocked` 的握手帧会抛 TypeError ⇒ 直接走进 killChild，
  // 测不到「组长自己退出」这条路。
  child.stdin = { end() {}, write() {}, writable: true };
  const stream = () => {
    const st = new EventEmitter();
    st.setEncoding = () => {};
    st.destroy = () => {};
    return st;
  };
  child.stdout = stream();
  child.stderr = stream();
  child.kill = () => {};

  const pool = new HubFakePool({ items: [mcpItem({})] });
  const hub = createMcpHub({
    credsDir: credDirWith({}),
    log: () => {},
    pool,
    spawnImpl: () => child,
    killImpl: (pid, sig) => { killed.push([pid, sig]); },
    closeGraceMs: 1,
  });
  const pending = hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} }).catch(() => 'rejected');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(killed, [], `组长还活着时不该有人被信号，实际 ${JSON.stringify(killed)}`);

  child.emit('exit', 1, null);      // 组长**自己**死了（不是我们杀的）
  await pending;
  assert.deepEqual(killed, [[-4343, 'SIGKILL']],
    `组长退出当场就要对整组补一发 SIGKILL，实际 ${JSON.stringify(killed)}`);

  await hub.shutdown();             // 已摘除 ⇒ 不许再对同一 pgid 发信号（复用面）
  assert.deepEqual(killed, [[-4343, 'SIGKILL']],
    `pgid 必须已摘除，shutdown 不得再打同一组，实际 ${JSON.stringify(killed)}`);
});

test('#950⑥ 旧代子进程的 exit 回调迟到 ⇒ 不许碰新一代（否则误杀新组、删掉新代的 live 记录）', async () => {
  const { EventEmitter } = await import('node:events');
  const killed = [];
  const mk = (pid) => {
    const c = new EventEmitter();
    c.pid = pid;
    c.stdin = { end() {}, write() {}, writable: true };
    const st = () => {
      const s = new EventEmitter();
      s.setEncoding = () => {};
      s.destroy = () => {};
      return s;
    };
    c.stdout = st();
    c.stderr = st();
    c.kill = () => {};
    return c;
  };
  const first = mk(5001);
  const second = mk(5002);
  const queue = [first, second];

  const pool = new HubFakePool({ items: [mcpItem({})] });
  const hub = createMcpHub({
    credsDir: credDirWith({}),
    log: () => {},
    pool,
    spawnImpl: () => queue.shift(),
    killImpl: (pid, sig) => { killed.push([pid, sig]); },
    closeGraceMs: 1,
    backoffBaseMs: 0,      // 退避窗口置 0：让第二次调用立刻重启，不 sleep
    callTimeoutMs: 60_000,
  });

  // 第一代：起来、握手不回 ⇒ 停在「已 spawn」
  const p1 = hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} }).catch(() => 'rejected');
  await new Promise((r) => setImmediate(r));
  assert.equal(hub.health('acme-search').pid, 5001, '第一代应已登记');

  // 第一代死掉 ⇒ 条目 failed（dead() 当场扫组：-5001 SIGKILL）
  first.emit('exit', 1, null);
  await p1;
  assert.deepEqual(killed, [[-5001, 'SIGKILL']], `第一代退出应扫自己的组，实际 ${JSON.stringify(killed)}`);

  // 第二代：同一 slug 重启
  const p2 = hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} }).catch(() => 'rejected');
  await new Promise((r) => setImmediate(r));
  assert.equal(hub.health('acme-search').pid, 5002, `第二代应已登记，实际 ${JSON.stringify(hub.health('acme-search'))}`);

  // **迟到的旧代 exit**：这正是跨代误杀入口
  first.emit('exit', 1, null);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(killed, [[-5001, 'SIGKILL']],
    `旧代回调不得对 -5002 发任何信号，实际 ${JSON.stringify(killed)}`);
  assert.equal(hub.health('acme-search').pid, 5002, '旧代回调不得抹掉新一代的登记');

  // 新一代仍然可用：它的组长退出时，扫的必须是它自己的组
  second.emit('exit', 1, null);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(killed, [[-5001, 'SIGKILL'], [-5002, 'SIGKILL']],
    `新一代退出应扫自己的组，实际 ${JSON.stringify(killed)}`);
  await p2;
  await hub.shutdown();
});

test('#950⑦ 旧代迟到的 stdout 不许结算新一代的请求（`resetChild` 会把 nextId 归 1 ⇒ id 撞车）', async () => {
  const { EventEmitter } = await import('node:events');
  const killed = [];
  const mk = (pid) => {
    const c = new EventEmitter();
    c.pid = pid;
    c.written = [];                       // 记下我们写进去的每一帧 ⇒ 从里面取真实 id
    c.stdin = { end() {}, write: (f) => { c.written.push(String(f)); }, writable: true };
    const st = () => {
      const s = new EventEmitter();
      s.setEncoding = () => {};
      s.destroy = () => {};
      return s;
    };
    c.stdout = st();
    c.stderr = st();
    c.kill = () => {};
    return c;
  };
  const line = (obj) => `${JSON.stringify(obj)}\n`;
  const frameOf = (child, method) => child.written
    .map((f) => { try { return JSON.parse(f); } catch { return null; } })
    .filter((m) => m && m.method === method).pop();
  const first = mk(6001);
  const second = mk(6002);
  const queue = [first, second];
  const pool = new HubFakePool({ items: [mcpItem({})] });
  const hub = createMcpHub({
    credsDir: credDirWith({}),
    log: () => {},
    pool,
    spawnImpl: () => queue.shift(),
    killImpl: (pid, sig) => { killed.push([pid, sig]); },
    closeGraceMs: 1,
    backoffBaseMs: 0,
    callTimeoutMs: 5000,
  });

  // 第一代起来后自己退出（模拟崩溃）
  const p1 = hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} }).catch(() => 'rejected');
  await new Promise((r) => setImmediate(r));
  first.emit('exit', 1, null);
  await p1;

  // 第二代：先答握手，再让 tools/call 挂起（**id 从实际写出的帧里取**，不猜）
  const p2 = hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });
  await new Promise((r) => setImmediate(r));
  const initFrame = frameOf(second, 'initialize');
  assert.ok(initFrame, `第二代应已写出 initialize，实际 ${JSON.stringify(second.written)}`);
  second.stdout.emit('data', line({ jsonrpc: '2.0', id: initFrame.id, result: { protocolVersion: '2024-11-05' } }));
  await new Promise((r) => setImmediate(r));

  const callFrame = frameOf(second, 'tools/call');
  assert.ok(callFrame, `第二代应已写出 tools/call，实际 ${JSON.stringify(second.written)}`);
  const callId = callFrame.id;

  // **旧代迟到的一行**，id 与新一代挂起的 tools/call 相同：没有代际闸时会结算它
  first.stdout.emit('data', line({ jsonrpc: '2.0', id: callId, result: { from: 'OLD-GEN' } }));
  let settled = false;
  p2.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, '旧代的 stdout 不许结算新一代的请求');

  // 第二代自己回包 ⇒ 这次调用才该成功，且结果是新一代给的
  second.stdout.emit('data', line({ jsonrpc: '2.0', id: callId, result: { from: 'NEW-GEN' } }));
  const out = await p2;
  assert.equal(out.from, 'NEW-GEN', `必须是新一代的结果，实际 ${JSON.stringify(out)}`);
  await hub.shutdown();
});

test('#950⑧ 空闲时自然退出不经 killChild ⇒ 新一代开跑前必须清掉旧代的 stdoutBuf / stderrTail', async () => {
  const { EventEmitter } = await import('node:events');
  const mk = (pid) => {
    const c = new EventEmitter();
    c.pid = pid;
    c.written = [];
    c.stdin = { end() {}, write: (f) => { c.written.push(String(f)); }, writable: true };
    const st = () => {
      const s = new EventEmitter();
      s.setEncoding = () => {};
      s.destroy = () => {};
      return s;
    };
    c.stdout = st();
    c.stderr = st();
    c.kill = () => {};
    return c;
  };
  const line = (obj) => `${JSON.stringify(obj)}\n`;
  const frameOf = (child, method) => child.written
    .map((f) => { try { return JSON.parse(f); } catch { return null; } })
    .filter((m) => m && m.method === method).pop();
  /** 让某代完成握手 + 一次调用（⇒ 状态 ready、无 pending）。 */
  const handshakeAndCall = async (child) => {
    await new Promise((r) => setImmediate(r));
    const init = frameOf(child, 'initialize');
    assert.ok(init, `应已写出 initialize，实际 ${JSON.stringify(child.written)}`);
    child.stdout.emit('data', line({ jsonrpc: '2.0', id: init.id, result: { protocolVersion: '2024-11-05' } }));
    await new Promise((r) => setImmediate(r));
    const call = frameOf(child, 'tools/call');
    assert.ok(call, `应已写出 tools/call，实际 ${JSON.stringify(child.written)}`);
    child.stdout.emit('data', line({ jsonrpc: '2.0', id: call.id, result: { ok: true } }));
  };

  const first = mk(7001);
  const second = mk(7002);
  const third = mk(7003);
  const queue = [first, second, third];
  const pool = new HubFakePool({ items: [mcpItem({})] });
  const hub = createMcpHub({
    credsDir: credDirWith({}),
    log: () => {},
    pool,
    spawnImpl: () => queue.shift(),
    killImpl: () => {},
    closeGraceMs: 1,
    backoffBaseMs: 0,
    callTimeoutMs: 500,     // 判据失败要**快**红，别等 60s
  });

  // 第一代：**先跑成 ready**（有 pending 时退出会走 killChild⇒resetChild，就测不到空闲路径）
  const p1 = hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });
  await handshakeAndCall(first);
  await p1;
  assert.equal(hub.health('acme-search').state, 'ready', '第一代应已 ready');

  // 空闲时：留半行 stdout + 一行 stderr，然后**自己退出**（不经 killChild）
  first.stdout.emit('data', 'PARTIAL-OLD-');
  first.stderr.emit('data', 'OLD-STDERR-TAIL\n');
  first.emit('exit', 1, null);
  await new Promise((r) => setImmediate(r));

  // 第二代：握手必须能正常解析（旧半行没被清 ⇒ 拼在第一帧前面 ⇒ JSON 解析失败 ⇒ 500ms 超时）
  const p2 = hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });
  await handshakeAndCall(second);
  const out = await p2;
  assert.equal(out.ok, true, `旧半行必须没拼到新帧上，实际 ${JSON.stringify(out)}`);

  // 第三代：起来就死 ⇒ 错误摘要里的 stderr_tail 不许含上一代的 `OLD-STDERR-TAIL`
  const p3 = hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} }).then(() => null, (e) => e);
  await new Promise((r) => setImmediate(r));
  third.emit('exit', 2, null);
  const err = await p3;
  assert.ok(err, '第三代退出时这次调用必须失败');
  assert.ok(!String(err.message).includes('OLD-STDERR-TAIL'),
    `上一代的 stderr 不许污染新一代的错误摘要：${String(err.message)}`);
  await hub.shutdown();
});

// ---------------------------------------------------------------------------
// HA-11（#946 2b 必修①）`listTools`：懒启动拿到清单，且与 callTool 复用同一个进程
// ---------------------------------------------------------------------------
test('HA-11 listTools 走同一条懒启动路径拿到 tools/list，且后续 callTool 复用同一进程', async () => {
  const root = mkTmp('listtools');
  const counter = counterPath(root);
  const pool = new HubFakePool({ items: [mcpItem({ flags: ['--counter', counter] })] });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 20 });

  assert.deepEqual(hub.health('acme-search'), { state: 'absent', lastErrorCode: null, lastSeenAt: null });
  const listed = await hub.listTools({ slug: 'acme-search' });
  assert.ok(Array.isArray(listed.tools), `listTools 必须回 {tools:[...]}，实际 ${JSON.stringify(listed)}`);
  assert.equal(listed.tools[0]?.name, 'echo', '假 server 的 tools/list 只回 echo');
  const pid1 = hub.health('acme-search').pid;
  assert.ok(Number.isInteger(pid1) && pid1 > 0, `listTools 后应有常驻 pid，实际 ${String(pid1)}`);

  // 后续 callTool 必须复用同一个进程（同一条懒启动/进程池路径）
  const r2 = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });
  const pid2 = hub.health('acme-search').pid;
  assert.equal(pid2, pid1, 'callTool 必须复用 listTools 懒启动的那个进程');
  assert.match(JSON.stringify(r2), /tool=echo/);
  assert.equal(hub.health('acme-search').state, 'ready');
});

test('HA-11b listTools 失败与 callTool 同口径：不重试、退避闸门拦住第二次', async () => {
  const pool = new HubFakePool({ items: [mcpItem({ flags: ['--bad-init'] })] });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 2000, closeGraceMs: 20 });
  const err = await hub.listTools({ slug: 'acme-search' }).then(() => null, (e) => e);
  assert.ok(err, '握手失败时 listTools 必须报错');
  assert.ok(err.code, `错误必须带稳定 code，实际 ${String(err?.code)}`);
  const e2 = await hub.listTools({ slug: 'acme-search' }).then(() => null, (e) => e);
  assert.equal(e2.code, HUB_ERRORS.BACKOFF, `第二次应被退避闸门拦住，实际 ${String(e2?.code)}`);
});

// ---------------------------------------------------------------------------
// #981④ 单请求超时上限：manifest 的 timeout_ms 不再被构造参数 callTimeoutMs 截断
// 旧写法 `min(clampTimeout(...), callTimeoutMs)` 会把 60–300 s 的 timeout_ms 一律截回 60 s（默认 callTimeoutMs）。
// 这里把 callTimeoutMs 压到 200 ms、manifest 给 2000 ms、假 server 延迟 600 ms：
//   修好后 limit = clampTimeout(2000) = 2000 ⇒ 调用成功；
//   改回 min(...) ⇒ limit = min(2000, 200) = 200 ⇒ 600 ms 响应必超时（这一格转红）。
// ---------------------------------------------------------------------------
test('#981④ manifest timeout_ms 大于 callTimeoutMs 时不被截断：600 ms 慢响应仍能成功', async () => {
  const root = mkTmp('t981-4');
  const counter = counterPath(root);
  const pool = new HubFakePool({
    items: [mcpItem({ manifest: { timeout_ms: 2000 }, flags: ['--counter', counter, '--delay-ms', '600'] })],
  });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 200, closeGraceMs: 20 });

  const result = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'slow' } });
  assert.match(JSON.stringify(result), /tool=echo/, '超时上限抬到 2000 ms 后，600 ms 的慢响应必须成功并拿到正文');
  assert.equal(readCounter(counter), 1, '假 server 确实收到了这一次 tools/call');
});

// ---------------------------------------------------------------------------
// #981③ 排队时间计入同一调用期限：排在别人后面等掉的期限也算超，过期请求**一帧都不发**
// `withLock` 按 slug 串行排队。第一条（timeout_ms=5000 + 假 server 延迟 400 ms）占住同一 slug 的锁；
// 第二条把 manifest timeout_ms 改成 50 ⇒ 排在第一条后面，取到锁时 50 ms 期限早已耗尽
//   ⇒ mcp_call_timeout，且**不得**再发 tools/call（判据：假 server counter 恰为 1 = 只有第一条发出去）。
// 变异自证：把 deadline 计算挤进 withLock 回调（取锁后才算）⇒ 第二条 remaining=50>0 ⇒ 会发帧
//   ⇒ counter 变 2 ⇒ 本格转红。
// ---------------------------------------------------------------------------
test('#981③ 排队耗尽期限 ⇒ mcp_call_timeout 且过期那条一帧都不发（counter 恰 1）', async () => {
  const root = mkTmp('t981-3');
  const counter = counterPath(root);
  const item = mcpItem({ manifest: { timeout_ms: 5000 }, flags: ['--counter', counter, '--delay-ms', '400'] });
  const pool = new HubFakePool({ items: [item] });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 20 });

  // 第一条：期限 5000 ms 远大于 400 ms 延迟 ⇒ 会成功并占住锁整段 400 ms（不先 await）。
  const p1 = hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'a' } }).then((r) => ({ ok: r }), (e) => ({ err: e }));

  // 等第一条确实把 tools/call 发出去（counter==1）⇒ 此刻锁被占、假 server 正在 400 ms 延迟中，
  // 且第一条已读到 timeout_ms=5000（此时改 manifest 不会再影响它）。
  const until = Date.now() + 3000;
  while (readCounter(counter) < 1 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  assert.equal(readCounter(counter), 1, '前置：第一条必须已把 tools/call 发到假 server（占住锁）');

  // 现在把期限压到 50 ms 再发第二条：它会排在第一条后面，取到锁时期限早已耗尽（400 ms ≫ 50 ms）。
  item.manifest.timeout_ms = 50;
  const p2 = hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'b' } }).then((r) => ({ ok: r }), (e) => ({ err: e }));

  const r2 = await p2;
  assert.ok(r2.err, `第二条必须 reject，实际 ${JSON.stringify(r2)}`);
  assert.equal(r2.err.code, HUB_ERRORS.TIMEOUT, `第二条错误码必须是 mcp_call_timeout，实际 ${String(r2.err && r2.err.code)}`);

  const r1 = await p1;
  assert.ok(r1.ok, `第一条（期限 5000 ms）必须成功，实际 ${JSON.stringify(r1)}`);

  // 关键：第二条一帧都没发 ⇒ 假 server 只收到第一条那一个 tools/call。
  assert.equal(readCounter(counter), 1, '排队过期的第二条不得再发帧，假 server 必须只收到 1 个 tools/call');
});

// ---------------------------------------------------------------------------
// #981③（评审必修④）`listTools` 走的是**另一条** deadline/request 路径，必须同样钉住：
// 排队过期 ⇒ mcp_call_timeout 且一帧 `tools/list` 都不发（假 server 只收到第一条那一个 tools/call）。
// ---------------------------------------------------------------------------
test('#981③ listTools 排队过期同样不发帧，且写入 lastErrorCode', async () => {
  const root = mkTmp('t981-3b');
  const counter = counterPath(root);
  const item = mcpItem({ manifest: { timeout_ms: 5000 }, flags: ['--counter', counter, '--delay-ms', '400'] });
  const pool = new HubFakePool({ items: [item] });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 20 });

  const p1 = hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'a' } }).then((r) => ({ ok: r }), (e) => ({ err: e }));
  const until = Date.now() + 3000;
  while (readCounter(counter) < 1 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  assert.equal(readCounter(counter), 1, '前置：第一条必须已把 tools/call 发到假 server（占住锁）');

  item.manifest.timeout_ms = 50;
  const err = await hub.listTools({ slug: 'acme-search' }).then(() => null, (e) => e);
  assert.equal(err?.code, HUB_ERRORS.TIMEOUT, `listTools 排队过期必须 mcp_call_timeout，实际 ${String(err?.code)}`);
  assert.equal(hub.health('acme-search').lastErrorCode, HUB_ERRORS.TIMEOUT,
    '排队过期要写进 lastErrorCode（管理面看得见），但不许回收还活着的进程');

  const r1 = await p1;
  assert.ok(r1.ok, `第一条（期限 5000 ms）必须成功，实际 ${JSON.stringify(r1)}`);
  assert.equal(readCounter(counter), 1, 'listTools 排队过期那一帧不得发出，假 server 仍只收到 1 个 tools/call');
});

// ---------------------------------------------------------------------------
// #981② 主动失效常驻进程 `hub.invalidate(slug)`：三格。
// ---------------------------------------------------------------------------
test('#981② invalidate：ready 后失效 ⇒ 下一次调用起新进程', async () => {
  const root = mkTmp('t981-2a');
  const counter = counterPath(root);
  const pool = new HubFakePool({ items: [mcpItem({ flags: ['--counter', counter] })] });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 20 });

  // 前置：先起一个常驻进程（假 server 持久计数到 1）。
  await hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'a' } });
  const pid1 = hub.health('acme-search').pid;
  assert.ok(Number.isInteger(pid1) && pid1 > 0, `前置：第一次调用后应有 pid，实际 ${String(pid1)}`);
  assert.equal(hub.health('acme-search').state, 'ready');
  assert.equal(readCounter(counter), 1);

  // 失效 ⇒ 整组回收；返回体是 `{invalidated:true, state:'idle'}`（killChild 内部 resetChild）。
  const res = await hub.invalidate('acme-search');
  assert.deepEqual(res, { invalidated: true, state: 'idle' },
    `invalidate 应报已回收且重置为 idle，实际 ${JSON.stringify(res)}`);
  assert.equal(hub.health('acme-search').pid, undefined, '失效后条目已重置，health 不应再有 pid');

  // 下一次调用重新 spawn ⇒ 新 pid；持久计数变 2（证明是新进程，内存计数归零但文件累计）。
  await hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'b' } });
  const pid2 = hub.health('acme-search').pid;
  assert.ok(Number.isInteger(pid2) && pid2 > 0, `失效后应重新 spawn，实际 pid=${String(pid2)}`);
  assert.notEqual(pid2, pid1, `必须换新进程（pid1=${String(pid1)} pid2=${String(pid2)}）`);
  assert.equal(readCounter(counter), 2, '新进程重新 spawn，持久计数应为 2');
});

test('#981② invalidate 幂等：不存在的 slug ⇒ {invalidated:false,state:absent}，不抛', async () => {
  const pool = new HubFakePool({ items: [mcpItem()] });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 20 });

  const res = await hub.invalidate('nope');
  assert.deepEqual(res, { invalidated: false, state: 'absent' },
    `不存在的 slug 必须幂等返回 absent，实际 ${JSON.stringify(res)}`);
});

test('#981② invalidate：条目存在但无子进程 ⇒ {invalidated:false}，不抛', async () => {
  const root = mkTmp('t981-2c');
  const counter = counterPath(root);
  // 必需凭据缺失 ⇒ startLocked 在 spawn 前抛 CREDS_MISSING ⇒ 条目已在册但 child 从未起来。
  const pool = new HubFakePool({
    items: [mcpItem({ slots: [{ name: 'API_TOKEN', inject: 'env', required: true }], flags: ['--counter', counter] })],
  });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 20 });

  await assert.rejects(() => hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} }),
    (err) => err.code === HUB_ERRORS.CREDS_MISSING);
  assert.equal(hub.health('acme-search').pid, undefined, '缺凭据未 spawn，条目应无 pid');

  const res = await hub.invalidate('acme-search');
  assert.equal(res.invalidated, false, `无子进程不得报 invalidated:true，实际 ${JSON.stringify(res)}`);
  assert.notEqual(res.state, 'absent', '条目已在册（非 absent）');
  assert.equal(readCounter(counter), 0, '失效一个没子进程的条目不得起任何上游进程');
});

// 评审必修①：回收（killChild 的宽限窗口）与并发调用交错时，旧回收必须只打**本代** child，
// 且新调用在 `ensureReadyLocked` 里必须**等回收结束**——否则会误毁新一代的管道、把条目置空 ⇒ 孤儿。
// 断言只看**行为**（成功/失败 + counter），不碰内部字段。
test('#981②评审 回收窗口内并发调用不得毁掉新一代（不留孤儿、无重复 spawn）', async () => {
  const root = mkTmp('t981-2r1');
  const counter = counterPath(root);
  const pool = new HubFakePool({ items: [mcpItem({ flags: ['--counter', counter] })] });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 60 });

  // 前置：先起一个常驻进程，记下第一代 pid 与一次成功。
  await hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'a' } });
  const pid1 = hub.health('acme-search').pid;
  assert.ok(Number.isInteger(pid1) && pid1 > 0, `前置应有 pid，实际 ${String(pid1)}`);
  let successes = 1;

  // 回收进行中（不 await）就紧接一次调用：它排在回收的宽限窗口里。
  const pInv = hub.invalidate('acme-search');
  const pCall = hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'b' } });
  const invSettled = await pInv.then(() => 'ok', (e) => e);
  assert.equal(invSettled, 'ok', `invalidate 自身不应抛，实际 ${String(invSettled?.message ?? invSettled)}`);
  const callSettled = await pCall.then(() => { successes += 1; return 'ok'; }, (e) => e);
  assert.equal(callSettled, 'ok', `窗口内的并发调用必须成功（回收窗口已保护），实际 ${String(callSettled?.message ?? callSettled)}`);

  // 再来一次：应复用刚起来的新一代（不重复 spawn）。
  await hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'c' } });
  successes += 1;

  const h = hub.health('acme-search');
  assert.ok(Number.isInteger(h.pid) && h.pid > 0, `失效后应有一个活的新一代，实际 ${JSON.stringify(h)}`);
  assert.notEqual(h.pid, pid1, `必须已换成新一代进程（pid1=${String(pid1)} 现=${String(h.pid)}）`);
  // 行为判据一：持久计数 == 成功调用次数（多出来即孤儿多接了一次上游）。
  assert.equal(readCounter(counter), successes,
    `持久计数必须等于成功调用次数（${successes}），实际 ${String(readCounter(counter))}`);
  // 行为判据二（真正的区分量）：假 server **每个新进程第一次收到调用时**写 `call=1 `（进程内计数从 0 起）。
  // 定态：第一代(call1) + 新一代(pCall 起、call3 复用) = **恰好 2 个新进程** ⇒ 恰 2 行 `call=1 `。
  // 旧 bug（无失效闸）会在宽限窗口里多 spawn 一代 ⇒ 出现第 3 行 `call=1 `（孤儿重复 spawn）。
  const freshStarts = fs.readFileSync(counter, 'utf8').split('\n').filter((x) => x.startsWith('call=1 ')).length;
  assert.equal(freshStarts, 2, `必须恰好两代进程（旧代 + 新一代），多出一代即宽限窗口里的孤儿重复 spawn，实际 ${String(freshStarts)}`);
});

// 评审必修②：取锁前读到的 spec 可能已过期（排队期间 manifest 被改）；取锁后必须按**代际**重读，
// 别拿排队前的旧 args 去 spawn。本格钉的是「排队那半」：一条慢调用占锁 + 一条排队，排队期间改 args 并失效。
test('#981②评审 排队调用取锁后按代际重读 spec（不得用排队前的旧 args 起进程）', async () => {
  const root = mkTmp('t981-2r2');
  const aPath = counterPath(root, 'a');
  const bPath = counterPath(root, 'b');
  // 初始 args 用 --counter a，且 --delay-ms 占住锁一段时间。
  const item = mcpItem({ flags: ['--counter', aPath, '--delay-ms', '300'] });
  const pool = new HubFakePool({ items: [item] });
  const hub = trackedHub({ pool, credsDir: credDirWith(), callTimeoutMs: 5000, closeGraceMs: 20 });

  // 第一条慢调用：占住锁（回包延迟 300 ms），但 counter a 在**收到帧那一刻**就 +1。
  const p1 = hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'slow' } });
  // 等 a 出现第一条 ⇒ 确认子进程已起、帧已送达（锁此刻被 p1 持有）。
  for (let i = 0; readCounter(aPath) < 1 && i < 600; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(readCounter(aPath), 1, `前置：第一条慢调用应已写入 a，实际 ${String(readCounter(aPath))}`);

  // 第二条：取锁前读到旧 spec（a），随后被排在 p1 之后（gen 在同步段就已捕获）。
  const p2 = hub.callTool({ slug: 'acme-search', tool: 'echo', args: { q: 'queued' } });
  // 让 p2 的**初始** loadServerSpec 先读完（拿到旧 spec=a）再排队；否则初始读会与下面的 mutation 抢跑。
  await new Promise((r) => setTimeout(r, 20));

  // 模拟「manifest 更新」：条目 args 改成 --counter b，然后失效（代际 +1）——都在 p2 已排队之后。
  item.manifest.args = [FAKE_SERVER, '--role', 'stdio', '--counter', bPath];
  await hub.invalidate('acme-search');

  // p1 可能被 settleAll 判失败（回收打断在飞调用，属预期），不关心其结果；p2 必须走新 args。
  await p1.then(() => 'ok', () => 'err');
  const p2Settled = await p2.then(() => 'ok', (e) => ({ msg: String(e?.message ?? e) }));
  assert.equal(p2Settled, 'ok', `排队调用应在新 args 下成功，实际 ${JSON.stringify(p2Settled)}`);
  assert.equal(readCounter(aPath), 1, '排队调用绝不能用旧 spec 起进程 ⇒ a 不得增加');
  assert.equal(readCounter(bPath), 1, '排队调用必须用新 args ⇒ b 恰 1');
});

// ---------------------------------------------------------------------------
// #981⑥ 单帧字节上限（portal 侧 stdio 拼帧缓冲没有上限 ⇒ 一个不吐换行的 server 吃满内存）
// ---------------------------------------------------------------------------
test('#981⑥ 常量钉死：MCP_MAX_FRAME_BYTES 恰为 32 MiB（改这个数要么写理由要么别改；评审必修④：8 MiB 会截断合法的大工具结果）', () => {
  assert.equal(MCP_MAX_FRAME_BYTES, 32 * 1024 * 1024);
});

test('#981⑥ 无换行的巨帧 ⇒ mcp_frame_too_large + 整组回收，且下次调用能重起（不是把条目毒死）', async () => {
  const root = mkTmp('flood');
  const counter = counterPath(root);
  // 假 server：`--flood-no-newline 131072` ⇒ 首个进程收到 tools/call 后灌 128 KiB 个 'x' 且不写换行；
  // counter 作跨进程标记 ⇒ 重启的新进程正常回包。
  const pool = new HubFakePool({
    items: [mcpItem({ flags: ['--counter', counter, '--flood-no-newline', '131072'] })],
  });
  const hub = trackedHub({
    pool, credsDir: credDirWith(), maxFrameBytes: 64 * 1024, closeGraceMs: 20, callTimeoutMs: 5000,
  });

  // ① 第一次调用：拼帧缓冲超上限 ⇒ 以 mcp_frame_too_large 失败
  const err = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} })
    .then(() => null, (e) => e);
  assert.ok(err, '洪水帧必须让调用失败，不得静默成功');
  assert.equal(err.code, HUB_ERRORS.FRAME_TOO_LARGE,
    `期望 mcp_frame_too_large，实得 ${String(err?.code)}：${String(err?.message ?? err)}`);
  assert.equal(hub.health('acme-search').lastErrorCode, HUB_ERRORS.FRAME_TOO_LARGE);
  // ② 进程已回收 ⇒ 条目 state 变 failed
  assert.equal(hub.health('acme-search').state, 'failed');
  // 端点映射：该错误码必须落 502（上游没给出可用响应的一种）
  assert.equal(HTTP_STATUS_FOR_HUB_ERROR[HUB_ERRORS.FRAME_TOO_LARGE], 502);
  assert.equal(readCounter(counter), 1, '洪水那次确实把请求发到了 server（不是没发出去）');

  // ③ 再调一次：假 server 这次正常回包 ⇒ 证明是「回收 + 下次重起」而不是把条目毒死
  const second = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });
  assert.match(JSON.stringify(second), /calls=1/, '重起后是个新进程，调用计数归零');
  assert.equal(hub.health('acme-search').state, 'ready');
  assert.equal(hub.health('acme-search').lastErrorCode, null);
  assert.equal(readCounter(counter), 2, '两次调用各打一次上游');
});

test('#981⑥（评审 A1 边界）洪水字节数**恰好等于** maxFrameBytes ⇒ 不触发（比较符是 `>`），调用以超时收尾', async () => {
  const root = mkTmp('flood-edge');
  const counter = counterPath(root);
  // 洪水恰好 65536 = maxFrameBytes（一个字节不多），且不写换行也不回包。
  const pool = new HubFakePool({
    items: [mcpItem({ flags: ['--counter', counter, '--flood-no-newline', '65536'] })],
  });
  const hub = trackedHub({
    pool, credsDir: credDirWith(), maxFrameBytes: 64 * 1024, closeGraceMs: 20, callTimeoutMs: 1500,
  });
  const err = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} })
    .then(() => null, (e) => e);
  assert.ok(err, '边界值不触发超限 ⇒ 在飞请求继续等，最终只能以超时收尾（不得静默成功）');
  assert.notEqual(err.code, HUB_ERRORS.FRAME_TOO_LARGE,
    `恰好等于上限不得判为超限（那是 `>` 不是 `>=`）：${String(err?.code)}`);
  assert.equal(err.code, HUB_ERRORS.TIMEOUT,
    `期望正常超时，实得 ${String(err?.code)}：${String(err?.message ?? err)}`);
  assert.equal(hub.health('acme-search').lastErrorCode, HUB_ERRORS.TIMEOUT);
  assert.equal(readCounter(counter), 1, '洪水确实发到了 server（不是没发出去）');
});

test('#981⑥（评审 A2）一个 chunk 里「完整帧 + 未超限残帧」且整块超过上限 ⇒ 正常成功（判据是**剩余残帧**）', async () => {
  const root = mkTmp('mixed-frame');
  const counter = counterPath(root);
  // 一次 write：完整帧（~1.1 KiB，带换行）+ 16000 个无换行残帧 ⇒ 整块 ≈ 17.1 KiB > 16 KiB 上限，
  // 但消费完完整帧后**剩下的**只有 16000 < 16384 ⇒ 不得判超限。
  const pool = new HubFakePool({
    items: [mcpItem({ flags: ['--counter', counter, '--frame-then-partial', '16000'] })],
  });
  const hub = trackedHub({
    pool, credsDir: credDirWith(), maxFrameBytes: 16 * 1024, closeGraceMs: 20, callTimeoutMs: 5000,
  });
  const result = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });
  assert.match(JSON.stringify(result), /mixed-frame calls=1/,
    '完整帧必须能结算在飞请求（整块超限不得误伤它）');
  assert.equal(hub.health('acme-search').state, 'ready', '残帧未超限 ⇒ 进程不得被回收');
  assert.equal(hub.health('acme-search').lastErrorCode, null);
  assert.equal(readCounter(counter), 1);
});

test('#981⑥（评审必修①）超限回收**同步挡复用**：宽限窗口里的下一次调用不得复用正在被杀的 child', async () => {
  const root = mkTmp('flood-reuse');
  const counter = counterPath(root);
  const pool = new HubFakePool({
    items: [mcpItem({ flags: ['--counter', counter, '--flood-no-newline', '131072'] })],
  });
  // closeGraceMs 故意比一次 spawn 长很多：让「回收还没结束」这个窗口足够宽，下一次调用一定落在里面。
  const hub = trackedHub({
    pool, credsDir: credDirWith(), maxFrameBytes: 64 * 1024, closeGraceMs: 120, callTimeoutMs: 1200,
  });
  const first = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} })
    .then(() => null, (e) => e);
  assert.equal(first?.code, HUB_ERRORS.FRAME_TOO_LARGE);

  // 此刻 `killChild` 还在 SIGTERM 宽限窗口里（`e.child` 尚未 reset）：下一次调用必须**等回收结束**
  // 再重新 spawn，而不是把帧写到那条已经 `stdin.end()`、马上要 SIGKILL 的 transport 上干等到超时。
  const t0 = Date.now();
  const second = await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });
  const waited = Date.now() - t0;
  assert.match(JSON.stringify(second), /calls=1/, '复用的是新进程（调用计数归零）');
  assert.ok(waited < 1000,
    `等回收+重起应在百毫秒量级，实得 ${String(waited)} ms（把旧 transport 又复用了一次 ⇒ 挂到超时）`);
  assert.equal(hub.health('acme-search').state, 'ready');
  assert.equal(hub.health('acme-search').lastErrorCode, null);
});
