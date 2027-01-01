// 单测：lib/port-sweep.js —— application-shelf 切片 8 的非法监听周期清扫（§10.2）。
//
// 隔离（AGENTS.md §4）：/proc 用 fixture 目录注入（形状与 listeners.test.js 同一棵树），击杀/宽限
// 全部注入假信号 —— 真 /proc、真进程信号一概不碰。判据逐条对应 §10.2：
//   ① 回环（127/8 与 ::1）忽略：不杀也不告警；Docker 内嵌 DNS 127.0.0.11 在采样侧就排除；
//   ② claim 集合缺失/过期 ⇒ 只告警不杀（哪怕 enforce 开着）；
//   ③ 非回环且端口未 claim ⇒ 非法；已 claim 但 cwd 不在 app 目录 / cmdline 不匹配 launch_command ⇒ 非法；
//   ④ 观测不完整 / 同端口跨 uid 歧义 / PID 1 / agentd 自身 / 平台进程 ⇒ 只告警；
//   ⑤ 击杀顺序 SIGTERM → 宽限 → （仍是同一进程且活着）→ SIGKILL；击杀前复核启动时刻防 PID 复用；
//   ⑥ 默认 warn-only（warnOnly=true 时非法也只产生 warn 事件，零信号）。
// 另钉 agentd 侧的 claim 集下行/上行队列纯函数面（applyHeartbeatPortClaims / portClaimsView / drain）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  collectListenerSample, listenSocketsWithAddr, decideSweep, sweepOnce,
  launchCommandMatches, cwdInsideAppDir, observationComplete, isPlatformProcess,
  isV6LoopbackBytes, SWEEP_GRACE_MS_DEFAULT,
} from '../lib/port-sweep.js';
import { applyHeartbeatPortClaims, drainPortSweepEvents, portClaimsView, portSweepOnce, queuePortSweepEvents, state as agentdState } from '../agentd.js';

const NOOP_SETUID = () => {};
const BTIME = 1_700_000_000;
const START_TICKS = 100_000;
const EXPECTED_START_MS = (BTIME + 1000) * 1000;

/** 与 listeners.test.js 同一棵 fixture 树（entries: {port, inode, pid?, uid?, addr?, family?, cwd?, cmd?}）。 */
function makeProc(t, { entries, home = null }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-proc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'net'));
  fs.writeFileSync(path.join(root, 'stat'), `cpu  1 2 3\nbtime ${BTIME}\n`);
  const lines = {
    tcp: ['  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode'],
    tcp6: ['  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode'],
  };
  for (const e of entries) {
    const hex = e.port.toString(16).toUpperCase().padStart(4, '0');
    const addr = e.addr ?? (e.family === 'tcp6' ? '00000000000000000000000000000000' : '00000000');
    const uid = e.uid ?? 1000;
    lines[e.family === 'tcp6' ? 'tcp6' : 'tcp'].push(`   0: ${addr}:${hex} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  ${String(uid).padStart(5)}        0   ${e.inode} 1 0000 100 0 0 10 0`);
  }
  fs.writeFileSync(path.join(root, 'net', 'tcp'), lines.tcp.join('\n') + '\n');
  fs.writeFileSync(path.join(root, 'net', 'tcp6'), lines.tcp6.join('\n') + '\n');
  const homeDir = home ?? path.join(root, 'homeless');
  for (const e of entries) {
    if (e.pid == null) continue;
    const pd = path.join(root, String(e.pid));
    fs.mkdirSync(path.join(pd, 'fd'), { recursive: true });
    fs.symlinkSync(`socket:[${e.inode}]`, path.join(pd, 'fd', '3'));
    if (e.cwd) {
      const cwdAbs = path.isAbsolute(e.cwd) ? e.cwd : path.join(homeDir, e.cwd);
      fs.mkdirSync(cwdAbs, { recursive: true });
      fs.symlinkSync(cwdAbs, path.join(pd, 'cwd'));
    }
    if (e.cmd) fs.writeFileSync(path.join(pd, 'cmdline'), e.cmd.split(' ').join('\0') + '\0');
    const after = ['S', '1', '1', '1', '0', '0', '0', '0', '0', '0', '0', '1', '1', '0', '0', '0', '0', '0', '0', String(START_TICKS), '0'];
    fs.writeFileSync(path.join(pd, 'stat'), `${e.pid} (${(e.cmd || 'proc').split(' ')[0]}) ${after.join(' ')}\n`);
  }
  return { root, homeDir };
}

/** 完整可信的非法观测（未 claim 端口）——各用例在上面做最小篡改。 */
function completeObs(overrides = {}) {
  return {
    port: 3000, listen_addr: '0.0.0.0', is_loopback: false, uid: 1000,
    pid: 4242, started_ms: EXPECTED_START_MS, cwd: '~/projects/app-a', cmd: 'node server.js',
    ...overrides,
  };
}
const CLAIM_3000 = { claim_id: 'apc-1', port: 3000, status: 'active', application_id: 'app-a', app_dir: '~/projects/app-a', launch_command: 'node server.js' };
const baseInput = (over = {}) => ({ sample: [completeObs()], claims: [CLAIM_3000], ...over });

// ---------------------------------------------------------------------------
// ① 采样：地址解码 + 回环判定 + Docker DNS 排除 + 多地址归并
// ---------------------------------------------------------------------------
test('① listenSocketsWithAddr：v4/v6 解码、127/8 与 ::1 判回环、通配不算回环、127.0.0.11 排除', (t) => {
  const { root } = makeProc(t, {
    entries: [
      { port: 3000, inode: 11, addr: '0100007F' },                       // 127.0.0.1
      { port: 3001, inode: 12, addr: '0B00007F' },                       // 127.0.0.11 Docker 内嵌 DNS
      { port: 3002, inode: 13, addr: '00000000' },                       // 0.0.0.0
      { port: 3003, inode: 14, family: 'tcp6', addr: '00000000000000000000000001000000' }, // ::1
      { port: 3004, inode: 15, family: 'tcp6', addr: '00000000000000000000000000000000' }, // ::
    ],
  });
  const socks = listenSocketsWithAddr(root);
  assert.deepEqual(socks.map((s) => s.port), [3000, 3002, 3003, 3004], 'Docker DNS 端口整体排除（永不是用户服务）');
  assert.deepEqual(socks.map((s) => [s.listen_addr, s.is_loopback]), [
    ['127.0.0.1', true], ['0.0.0.0', false], ['::1', true], ['::', false],
  ]);
});

test('①b collectListenerSample：同端口 v4 回环+通配归并 ⇒ 参与执法；无 pid 的端口字段 null（观测不完整）', (t) => {
  const { root, homeDir } = makeProc(t, {
    entries: [
      { port: 3000, inode: 11, addr: '0100007F' },
      { port: 3000, inode: 12, addr: '00000000', pid: 412, cwd: 'projects/app-a', cmd: 'node server.js' },
      { port: 3001, inode: 13, addr: '00000000' }, // 无主
    ],
  });
  const sample = collectListenerSample({ procPath: root, home: homeDir, setuid: NOOP_SETUID });
  assert.deepEqual(sample.map((e) => e.port), [3000, 3001]);
  const p3000 = sample[0];
  assert.equal(p3000.is_loopback, false, '任一通配地址 ⇒ 非回环');
  assert.equal(p3000.listen_addr, '127.0.0.1,0.0.0.0');
  assert.equal(p3000.pid, 412);
  assert.equal(p3000.started_ms, EXPECTED_START_MS, 'started_ms = btime + starttime/100（击杀复核的锚点）');
  assert.equal(sample[1].pid, null);
  assert.equal(sample[1].ambiguous, false);
});

test('①c 同端口跨 uid（SO_REUSEPORT / 撞车）⇒ ambiguous 标记（击杀闸的依据）', (t) => {
  const { root, homeDir } = makeProc(t, {
    entries: [
      { port: 3000, inode: 11, addr: '00000000', uid: 1000, pid: 412, cwd: 'x', cmd: 'node a' },
      { port: 3000, inode: 12, addr: '00000000', uid: 1001 },
    ],
  });
  const sample = collectListenerSample({ procPath: root, home: homeDir, setuid: NOOP_SETUID });
  assert.equal(sample[0].ambiguous, true);
});

// ---------------------------------------------------------------------------
// ①/② 判定层
// ---------------------------------------------------------------------------
test('①d 回环监听：忽略（不杀也不告警），未 claim 也一样', () => {
  const loop = { ...completeObs(), listen_addr: '127.0.0.1', is_loopback: true };
  const out = decideSweep({ sample: [loop], claims: [], claimsPresent: true });
  assert.deepEqual(out.map((d) => [d.verdict, d.reason]), [['ignore', 'loopback']]);
});

test('② claim 集缺失 / 过期 ⇒ 一切非法只 warn（§10.2 红线：宁告不误杀）', () => {
  const missing = decideSweep(baseInput({ claims: null, claimsPresent: false }));
  assert.deepEqual(missing.map((d) => [d.verdict, d.reason]), [['warn', 'unclaimed_port:claims_missing']]);
  // 过期：claim 集仍可用但可能已旧 ⇒ 非法（未 claim 端口）只 warn；匹配的监听照常 ok。
  const stale = decideSweep(baseInput({ claims: [], claimsStale: true }));
  assert.deepEqual(stale.map((d) => [d.verdict, d.reason]), [['warn', 'unclaimed_port:claims_stale']]);
  const staleMatch = decideSweep(baseInput({ claimsStale: true }));
  assert.deepEqual(staleMatch.map((d) => d.verdict), ['ok'], 'claim 匹配与新鲜度无关：合法就是合法');
});

test('③ 合法与非法的边界：claimed 匹配 ⇒ ok；cwd 出目录 / cmdline 不匹配 ⇒ kill（claim 完整时）', () => {
  const ok = decideSweep(baseInput({ claims: [{ ...CLAIM_3000, status: 'pending' }] }));
  assert.deepEqual(ok.map((d) => d.verdict), ['ok'], 'pending claim 也算预留：匹配进程不杀不告');
  const cwdOut = decideSweep(baseInput({ sample: [completeObs({ cwd: '~/projects/other' })] }));
  assert.deepEqual(cwdOut.map((d) => [d.verdict, d.reason]), [['kill', 'claim_cwd_mismatch']]);
  const cmdBad = decideSweep(baseInput({ sample: [completeObs({ cmd: 'python -m http.server' })] }));
  assert.deepEqual(cmdBad.map((d) => [d.verdict, d.reason]), [['kill', 'claim_cmd_mismatch']]);
  const noClaim = decideSweep(baseInput({ claims: [] }));
  assert.deepEqual(noClaim.map((d) => [d.verdict, d.reason]), [['kill', 'unclaimed_port']]);
});

test('④ 击杀闸：观测不完整 / 歧义 / PID 1 / agentd 自身 / 平台进程 ⇒ 只 warn', () => {
  const cases = [
    [completeObs({ cwd: null }), 'observation_incomplete'],
    [completeObs({ started_ms: null }), 'observation_incomplete'],
    [completeObs({ ambiguous: true }), 'ambiguous_owner'],
    [completeObs({ pid: 1 }), 'protected_process'],
    [completeObs({ cwd: '/opt/erix/runner', cmd: 'node worker.js' }), 'protected_process'],
  ];
  for (const [obs, expect] of cases) {
    const noClaim = decideSweep({ sample: [obs], claims: [] });
    assert.equal(noClaim[0].verdict, 'warn', `未 claim + 闸不过 ⇒ warn：${expect}`);
    assert.ok(noClaim[0].reason.endsWith(expect), `${expect} 实际 ${noClaim[0].reason}`);
  }
  const selfPid = decideSweep({ sample: [completeObs({ pid: 7 })], claims: [], selfPid: 7 });
  assert.equal(selfPid[0].verdict, 'warn');
  assert.ok(selfPid[0].reason.endsWith('protected_process'));
});

test('④b launch/claim 数据不全（无 launch_command/app_dir）⇒ warn 不杀', () => {
  const out = decideSweep(baseInput({ claims: [{ ...CLAIM_3000, launch_command: null }] }));
  assert.deepEqual(out.map((d) => [d.verdict, d.reason]), [['warn', 'claim_cmd_mismatch:claim_no_launch_command']]);
  const noDir = decideSweep(baseInput({ claims: [{ ...CLAIM_3000, app_dir: null }] }));
  assert.equal(noDir[0].verdict, 'warn');
});

// ---------------------------------------------------------------------------
// launch/cwd 匹配规则（未决项初版判据，逐条钉住）
// ---------------------------------------------------------------------------
test('launchCommandMatches：连续 token 子序列 + 含 `/` 的 token 按 basename；cwdInsideAppDir 归一 ~/', () => {
  assert.ok(launchCommandMatches('/usr/local/bin/npm run dev --port 3000', 'npm run dev'));
  assert.ok(launchCommandMatches('node server.js', 'node server.js'));
  assert.ok(!launchCommandMatches('node other.js server.js', 'node server.js'), 'token 必须连续');
  assert.ok(!launchCommandMatches('python app.py', 'node server.js'));
  assert.ok(!launchCommandMatches('', 'node'));
  assert.ok(cwdInsideAppDir('~/projects/app-a/sub', '~/projects/app-a'));
  assert.ok(cwdInsideAppDir('~/projects/app-a', '~/projects/app-a'), '目录本身也算内');
  assert.ok(!cwdInsideAppDir('~/projects/app-ab', '~/projects/app-a'), '前缀撞名不算内');
  assert.ok(cwdInsideAppDir('/home/erix/p/a', '/home/erix/p/a/x', null) === false);
  assert.ok(observationComplete(completeObs()));
  assert.ok(!observationComplete(completeObs({ cmd: '' })));
  assert.ok(isPlatformProcess({ cwd: '/opt/erix/runner/x', cmd: 'node' }));
  assert.ok(isPlatformProcess({ cwd: '/x', cmd: '/opt/erix/runner/worker.js' }));
  assert.ok(!isPlatformProcess({ cwd: '/opt/erix-app', cmd: 'node /opt/erix-app/x.js' }), '近名目录（/opt/erix-app）不误判成平台');
});

// ---------------------------------------------------------------------------
// ⑤/⑥ 执行层（信号顺序 / 宽限 / PID 复用 / warn-only）
// ---------------------------------------------------------------------------
const NO_SLEEP = async () => {};

test('⑥ 默认 warn-only：非法只产生 warn 事件（reason 带 :warn_only），零信号零击杀', async () => {
  const rec = [];
  const events = await sweepOnce({
    sample: [completeObs()], claims: [], warnOnly: true,
    signal: (pid, sig) => { rec.push(sig); return true; }, sleep: NO_SLEEP, procStartMs: () => EXPECTED_START_MS,
  });
  assert.deepEqual(rec, [], 'warn-only 不发任何信号');
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'warn');
  assert.equal(events[0].reason, 'unclaimed_port:warn_only');
});

test('⑤ enforce：SIGTERM → 宽限 → 仍活着 ⇒ SIGKILL；事件记 signals 两条', async () => {
  const rec = [];
  const sleeps = [];
  const events = await sweepOnce({
    sample: [completeObs()], claims: [], warnOnly: false, graceMs: SWEEP_GRACE_MS_DEFAULT,
    signal: (pid, sig) => { rec.push([pid, sig]); return true; },
    sleep: async (ms) => { sleeps.push(ms); },
    procStartMs: () => EXPECTED_START_MS, // 复核恒等 ⇒ 「还是那个进程、还活着」
  });
  assert.deepEqual(rec, [[4242, 'SIGTERM'], [4242, 'SIGKILL']], '先 TERM 后 KILL（§10.2）');
  assert.deepEqual(sleeps, [SWEEP_GRACE_MS_DEFAULT], '中间有宽限');
  assert.equal(events[0].event, 'killed');
  assert.deepEqual(events[0].signals, ['SIGTERM', 'SIGKILL']);
});

test('⑤b TERM 后就退 ⇒ 只发 SIGTERM（不升级）', async () => {
  const rec = [];
  let procMsCalls = 0;
  const events = await sweepOnce({
    sample: [completeObs()], claims: [], warnOnly: false,
    signal: (pid, sig) => { rec.push(sig); return true; }, sleep: NO_SLEEP,
    // 击杀前复核：还在（可杀）；TERM 后复核：已退 ⇒ 不升级 SIGKILL。
    procStartMs: () => (++procMsCalls === 1 ? EXPECTED_START_MS : null),
  });
  assert.deepEqual(rec, ['SIGTERM']);
  assert.equal(events[0].event, 'killed');
  assert.deepEqual(events[0].signals, ['SIGTERM']);
});

test('⑤c 击杀前复核发现启动时刻变了 ⇒ 疑似 PID 复用，不杀只 warn', async () => {
  const rec = [];
  const events = await sweepOnce({
    sample: [completeObs()], claims: [], warnOnly: false,
    signal: (pid, sig) => { rec.push(sig); return true; }, sleep: NO_SLEEP,
    procStartMs: () => EXPECTED_START_MS + 999, // 采样与击杀之间换了主人
  });
  assert.deepEqual(rec, [], '对复用同一 pid 的新进程零信号');
  assert.equal(events[0].event, 'warn');
  assert.ok(events[0].reason.endsWith('pid_reuse_or_gone'));
});

test('⑤d SIGTERM 投不出去（EPERM/已没）⇒ warn，不发 SIGKILL', async () => {
  const rec = [];
  const events = await sweepOnce({
    sample: [completeObs()], claims: [], warnOnly: false,
    signal: (pid, sig) => { rec.push(sig); return false; }, sleep: NO_SLEEP,
    procStartMs: () => EXPECTED_START_MS,
  });
  assert.deepEqual(rec, ['SIGTERM']);
  assert.equal(events[0].event, 'warn');
  assert.ok(events[0].reason.endsWith('sigterm_failed'));
});

test('⑤ 全链（fixture /proc + claim 匹配放行 + 未 claim 击杀）：合法不动、非法进事件、回环隐身', async (t) => {
  const { root, homeDir } = makeProc(t, {
    entries: [
      { port: 22005, inode: 21, addr: '00000000', pid: 412, cwd: 'projects/app-a', cmd: 'npm run dev' },
      { port: 39999, inode: 22, addr: '00000000', pid: 413, cwd: 'projects/app-a', cmd: 'node rogue.js' },
      { port: 3000, inode: 23, addr: '0100007F', pid: 414, cwd: 'projects/app-a', cmd: 'node local.js' },
    ],
  });
  const sample = collectListenerSample({ procPath: root, home: homeDir, setuid: NOOP_SETUID });
  const rec = [];
  const events = await sweepOnce({
    sample,
    claims: [{ claim_id: 'apc-9', port: 22005, status: 'active', application_id: 'app-a', app_dir: path.join(homeDir, 'projects/app-a'), launch_command: 'npm run dev' }],
    claimsPresent: true, warnOnly: false, home: homeDir,
    signal: (pid, sig) => { rec.push([pid, sig]); return true; }, sleep: NO_SLEEP,
    procStartMs: () => EXPECTED_START_MS,
  });
  assert.equal(events.length, 1, '22005 匹配放行、3000 回环隐身，只有 39999 进事件');
  assert.equal(events[0].port, 39999);
  assert.deepEqual(rec, [[413, 'SIGTERM'], [413, 'SIGKILL']]);
});

// ---------------------------------------------------------------------------
// agentd 侧：claim 集下行应用 / 过期视图 / 上行队列
// ---------------------------------------------------------------------------
test('agentd applyHeartbeatPortClaims：数组（含空）⇒ claim 已知；缺失/null ⇒ 缺失视图；stale 按时间', () => {
  applyHeartbeatPortClaims({ port_claims: { at: 'x', claims: [{ port: 1, status: 'active' }] } });
  let view = portClaimsView();
  assert.deepEqual([view.present, view.stale], [true, false]);
  applyHeartbeatPortClaims({ port_claims: { at: 'x', claims: [] } });
  assert.equal(portClaimsView().present, true, '空数组 = 「确实一个都没有」⇒ 执法可杀');
  applyHeartbeatPortClaims({});
  view = portClaimsView();
  assert.deepEqual([view.present, view.stale], [false, true], '旧 portal/失败 ⇒ 缺失 ⇒ warn-only');
  applyHeartbeatPortClaims({ port_claims: { claims: [{ port: 1 }] } });
  assert.equal(portClaimsView(Date.now() + 61_000).stale, true, '超 staleMs（默认 60s）⇒ 过期');
});

test('agentd 上行队列：drain 取走即清、封顶 16；queue 溢出丢最旧', () => {
  agentdState.portSweepEvents.length = 0;
  agentdState.portSweepEvents.push(...Array.from({ length: 20 }, (_, i) => ({ event: 'warn', port: 22000 + i })));
  const first = drainPortSweepEvents();
  assert.equal(first.length, 16);
  assert.equal(first[0].port, 22000);
  assert.equal(drainPortSweepEvents().length, 4);
  assert.equal(drainPortSweepEvents().length, 0);
});

// ---------------------------------------------------------------------------
// S8（PR #1381 评审）：IPv4-mapped 回环段 `::ffff:127.0.0.0/8` 也判回环
// ---------------------------------------------------------------------------
test('S8 IPv4-mapped 回环（::ffff:127/8）判回环；mapped 非 127 段仍参与执法；纯判据 + 采样面双层钉', (t) => {
  // 判据函数：::ffff:127.0.0.11（Docker DNS 的 v6-mapped 形态）与 ::ffff:127.0.0.1 ⇒ 回环。
  const mapped = (b3, b2, b1, b0) => [...Array(10).fill(0), 0xff, 0xff, b3, b2, b1, b0];
  assert.ok(isV6LoopbackBytes(mapped(127, 0, 0, 1)));
  assert.ok(isV6LoopbackBytes(mapped(127, 0, 0, 11)));
  assert.ok(!isV6LoopbackBytes(mapped(10, 0, 0, 1)), '::ffff:10.0.0.1 不是回环');
  assert.ok(isV6LoopbackBytes([...Array(15).fill(0), 1]), '::1 仍是回环');
  // 采样面：/proc/net/tcp6 的地址段是 4 个 32bit 小端字 ⇒ ::ffff:127.0.0.1 = ...ffff0000|0100007f。
  const { root } = makeProc(t, {
    entries: [
      { port: 3010, inode: 31, family: 'tcp6', addr: '0000000000000000ffff00000100007f' }, // ::ffff:127.0.0.1
      { port: 3011, inode: 32, family: 'tcp6', addr: '0000000000000000ffff00000a000001' }, // ::ffff:1.0.0.10（非回环）
    ],
  });
  const socks = listenSocketsWithAddr(root);
  assert.deepEqual(socks.map((s) => [s.port, s.is_loopback]), [[3010, true], [3011, false]]);
});

test('S8b 判定面：mapped 回环监听即使未 claim 也 ignore（不杀不告）', () => {
  const mappedLoop = { ...completeObs(), listen_addr: '::ffff:127.0.0.1', is_loopback: true };
  const out = decideSweep({ sample: [mappedLoop], claims: [] });
  assert.deepEqual(out.map((d) => [d.verdict, d.reason]), [['ignore', 'loopback']]);
});

// ---------------------------------------------------------------------------
// S5（PR #1381 评审）：claimsPresent 缺省由 Array.isArray(claims) 派生（fail-closed）
// ---------------------------------------------------------------------------
test('S5 claimsPresent 派生：claims 缺失/非数组 ⇒ 只告警不杀（显式 true 也翻不响）；空数组仍是「确实没有」⇒ 可杀', () => {
  // 缺省（旧默认 true 是 fail-open：claims undefined 时拿空集合去判 kill）
  const undef = decideSweep({ sample: [completeObs()] });
  assert.deepEqual(undef.map((d) => [d.verdict, d.reason]), [['warn', 'unclaimed_port:claims_missing']]);
  // 显式 claimsPresent: true 但 claims 非数组 ⇒ 事实面压过声明面 ⇒ 仍 missing
  const lying = decideSweep(baseInput({ claims: null, claimsPresent: true }));
  assert.deepEqual(lying.map((d) => [d.verdict, d.reason]), [['warn', 'unclaimed_port:claims_missing']]);
  const garbage = decideSweep(baseInput({ claims: { port: 3000 } }));
  assert.equal(garbage[0].reason, 'unclaimed_port:claims_missing', '非数组（对象）⇒ 同按缺失');
  // 空数组 = 「确实一个 claim 都没有」⇒ 照旧可杀（不得被派生误伤）
  const empty = decideSweep(baseInput({ claims: [] }));
  assert.deepEqual(empty.map((d) => [d.verdict, d.reason]), [['kill', 'unclaimed_port']]);
});

test('S5b sweepOnce 同口径：claims 缺省（undefined）⇒ enforce 开着也只 warn，零信号', async () => {
  const rec = [];
  const events = await sweepOnce({
    sample: [completeObs()], warnOnly: false,
    signal: (pid, sig) => { rec.push(sig); return true; }, sleep: NO_SLEEP, procStartMs: () => EXPECTED_START_MS,
  });
  assert.deepEqual(rec, [], 'claims 缺失时击杀闸关闭');
  assert.equal(events[0].event, 'warn');
  assert.ok(events[0].reason.includes('claims_missing'));
});

// ---------------------------------------------------------------------------
// S7（PR #1381 评审）：击杀前的启动时刻复核必须认 procPath（ERIX_PROC_PATH 注入时不再恒判 pid_reuse_or_gone）
// ---------------------------------------------------------------------------
test('S7 默认 procStartMs 走注入的 procPath：fixture 里 btime+starttime 对得上 ⇒ 复核通过照杀；不传 procPath 才回落真 /proc', async (t) => {
  const { root, homeDir } = makeProc(t, {
    entries: [{ port: 39999, inode: 41, addr: '00000000', pid: 4242, cwd: 'projects/app-a', cmd: 'node rogue.js' }],
  });
  const sample = collectListenerSample({ procPath: root, home: homeDir, setuid: NOOP_SETUID });
  const rec = [];
  const events = await sweepOnce({
    sample, claims: [], warnOnly: false, home: homeDir, procPath: root, // 不注入 procStartMs：走默认实现 + 注入根
    signal: (pid, sig) => { rec.push(sig); return true; }, sleep: NO_SLEEP,
  });
  assert.equal(events[0].event, 'killed', 'fixture 树复核通过 ⇒ 不再恒判 pid_reuse_or_gone');
  assert.deepEqual(rec, ['SIGTERM', 'SIGKILL']);
  // 对照：pid 不在该 proc 树下（默认复核读不到启动时刻）⇒ 保守只 warn。
  const rec2 = [];
  const ghost = [{ ...completeObs(), pid: 999999 }];
  const events2 = await sweepOnce({
    sample: ghost, claims: [], warnOnly: false, procPath: root,
    signal: (pid, sig) => { rec2.push(sig); return true; }, sleep: NO_SLEEP,
  });
  assert.equal(events2[0].event, 'warn');
  assert.ok(events2[0].reason.endsWith('pid_reuse_or_gone'), '读不到 ⇒ 宁可不杀');
  assert.deepEqual(rec2, []);
});

// ---------------------------------------------------------------------------
// S4（PR #1381 评审）：agentd 侧 sweep 事件去重冷却（warn-only 下 audit_log 不再无界增长）
// ---------------------------------------------------------------------------
test('S4 queuePortSweepEvents：同 {event,port,pid,reason} 冷却窗内只入队一次；窗过重来；任一键变（状态跳变）照常入队', () => {
  agentdState.portSweepEvents.length = 0;
  agentdState.portSweepEventSeen.clear();
  const ev = { event: 'warn', port: 22005, pid: 4242, reason: 'unclaimed_port:warn_only' };
  const t0 = 1_000_000;
  queuePortSweepEvents([ev], { now: t0 });
  queuePortSweepEvents([ev], { now: t0 + 45_000 });   // 下一周期同形事件 ⇒ 抑制
  queuePortSweepEvents([ev], { now: t0 + 599_999 });  // 窗内最后一拍 ⇒ 抑制
  assert.equal(agentdState.portSweepEvents.length, 1, '45s 周期 × 10min 窗 ⇒ 同形事件只留 1 条');
  queuePortSweepEvents([ev], { now: t0 + 600_000 });  // 窗过 ⇒ 重新上报（「还在发生」的信号）
  assert.equal(agentdState.portSweepEvents.length, 2);
  queuePortSweepEvents([
    { ...ev, event: 'killed' },                        // warn→killed 跳变
    { ...ev, pid: 4243 },                              // 换进程
    { ...ev, reason: 'unclaimed_port:pid_reuse_or_gone' }, // 换原因
    { ...ev, port: 22006 },                            // 换端口
  ], { now: t0 + 600_001 });
  assert.equal(agentdState.portSweepEvents.length, 6, '状态跳变不被去重误伤');
  agentdState.portSweepEventSeen.clear();
});

test('S4b 去重默认窗走 CFG 旋钮（600000ms），portSweepOnce 的入队也过闸', async () => {
  agentdState.portSweepEvents.length = 0;
  agentdState.portSweepEventSeen.clear();
  applyHeartbeatPortClaims({ port_claims: { at: 'x', claims: [] } });
  const deps = {
    sample: [completeObs({ port: 22345 })], warnOnly: true,
    signal: () => true, sleep: NO_SLEEP, procStartMs: () => EXPECTED_START_MS,
  };
  const e1 = await portSweepOnce(deps);
  await portSweepOnce(deps);
  assert.equal(e1.length, 1, 'sweepOnce 每轮都产事件（判定层无状态）');
  assert.equal(drainPortSweepEvents().length, 1, '入队层去重：同形事件只上行一次');
  agentdState.portSweepEventSeen.clear();
});
