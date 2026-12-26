// issue #1290 P1：worker 的 spawn 规格必须经 `setpriv` 清掉 ambient/inheritable caps。
//
// 症状（实测）：agentd（UID 1001）由 `runner/entrypoint.sh` 保留了 ambient caps
// `SETUID|SETGID|KILL`，而 `spawnWorker` 只用 `fork({uid, gid})` —— 那一步只 setuid(2)、**不清
// capability** ⇒ worker（UID 1002）CapEff/CapAmb 仍是 `0xe0`，进程内 `setpriv --reuid=0 id` 直接
// 得到 `uid=0(root)`，且 `lib/shell-tools.js` 的 `spawn('bash')` 一路继承。所以「argv 里有没有
// 那三项清 caps」是本单的**承重事实**，必须钉在单测里（真机 caps 验证只能证「有」，证不了「没」）。
//
// 隔离约定（同 agentd-cwd.test.js）：agentd 经 direct-run 守卫被 import（不启动主循环）；
// token / tmp 家目录注入；`fetch` 打桩，release 走假 HTTP。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.ERIX_STATION_TOKEN = 'test-token';
process.env.FDE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-agentd-spawn-'));
const agentd = await import('../agentd.js');
const { buildWorkerSpawn, failWorkerSpawn, testMakeRunCtx, state } = agentd;

test.after(() => {
  fs.rmSync(process.env.FDE_HOME, { recursive: true, force: true });
});

const NODE = '/usr/local/bin/node';
const WORKER = '/opt/erix/worker.js';
// 生产口径（容器内：agentd 是 1001，worker 是 1002 ⇒ 身份切换必须真的发生）。
const PROD = { workerUid: 1002, workerGid: 1000, nodePath: NODE, workerPath: WORKER, currentUid: 1001 };

test('生产 argv：execPath=setpriv，切 UID/GID + 清 caps + no-new-privs，末尾是 node + worker 路径', () => {
  const { execPath, execArgv } = buildWorkerSpawn(PROD);
  assert.equal(execPath, 'setpriv', '必须是 setpriv：UID 切换与清 caps 要在同一次 exec 里完成');
  for (const want of [
    '--reuid=1002', '--regid=1000', '--init-groups',
    '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs',
  ]) {
    assert.ok(execArgv.includes(want), `argv 缺 ${want}：${execArgv.join(' ')}`);
  }
  // fork 的 argv 形状是 `file=execPath` + `[...execArgv, modulePath]` ⇒ setpriv 之后 exec 的命令
  // 必须由 execArgv 自己带全：末两项就是 `node <workerPath>`，且顺序不能反。
  assert.deepEqual(execArgv.slice(-2), [NODE, WORKER], `argv 末尾必须是 node + worker：${execArgv.join(' ')}`);
  // `--ambient-caps=-all` 必须在 `--reuid` 之后由同一个 setpriv 调用带上（分开两次调用就会被 setuid 重新点亮）
  assert.ok(execArgv.indexOf('--reuid=1002') < execArgv.indexOf('--ambient-caps=-all'),
    '身份切换在清 caps 之前，且都在同一次 setpriv 里');
});

test('开发分支（currentUid === workerUid）：省掉身份切换三项，但清 caps 三项仍在', () => {
  // 开发机直跑 agentd：既没有 root（setpriv 换身份会 EPERM），也没有 erix-worker 用户。
  const { execPath, execArgv } = buildWorkerSpawn({
    workerUid: 1002, workerGid: 1000, nodePath: NODE, workerPath: WORKER, currentUid: 1002,
  });
  assert.equal(execPath, 'setpriv');
  for (const gone of ['--reuid=1002', '--regid=1000', '--init-groups']) {
    assert.ok(!execArgv.includes(gone), `开发分支不该带 ${gone}（非 root 下 setpriv 会失败）：${execArgv.join(' ')}`);
  }
  for (const keep of ['--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs']) {
    assert.ok(execArgv.includes(keep), `清 caps 不需要特权，开发分支也必须保留 ${keep}`);
  }
  assert.deepEqual(execArgv.slice(-2), [NODE, WORKER]);
});

test('currentUid=null（非 POSIX 平台 / 取不到 uid）：按生产口径带上身份切换', () => {
  const { execArgv } = buildWorkerSpawn({
    workerUid: 1002, workerGid: 1000, nodePath: NODE, workerPath: WORKER, currentUid: null,
  });
  assert.ok(execArgv.includes('--reuid=1002'), '取不到当前 uid 时不得猜成开发机（宁可在 dev 上失败，不要在容器里漏 caps）');
});

// —— 源码级守卫：组装点必须真的用上这份规格 ——
// `spawnWorker` 没导出（在一个巨型流程内部），单测拿不到真 fork ⇒ 只能从源码断言那几行还在。
// 这一条是「回退成裸 fork(uid/gid) 就立刻红」的钉子（裸 fork 就是 #1290 本体的成因）。
test('spawnWorker 真的走这份规格，且不再用 fork 的 uid/gid 选项', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../agentd.js', import.meta.url)), 'utf8');
  const body = src.slice(src.indexOf('function spawnWorker(ctx, runStart)'), src.indexOf("child.on('error'"));
  assert.ok(body, '找不到 spawnWorker 的函数体');
  assert.ok(body.includes('buildWorkerSpawn({'), 'spawnWorker 必须经 buildWorkerSpawn 取规格');
  assert.ok(body.includes('execPath: spec.execPath') && body.includes('execArgv: spec.execArgv'),
    'fork 的 execPath/execArgv 必须来自规格（否则 setpriv 不会生效）');
  assert.ok(!/^\s*(uid|gid):\s/m.test(body), 'fork 的 uid/gid 选项必须去掉：它只 setuid，不清 caps');
});

// —— fail-closed：setpriv 起不来时不回退裸 fork，按现有 fork 失败路径 release + 释放 capacity ——
test('failWorkerSpawn：按 fork_failed release 一次、清 worker、释放 capacity，重复调用不二次上报', async () => {
  const calls = [];
  const killed = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    return { status: 200, async text() { return '{}'; } };
  };
  const ctx = testMakeRunCtx('run-spawn-priv-failed');
  ctx.worker = { connected: true, kill: (sig) => { killed.push(sig); return true; } };
  ctx.workerPid = 4321;
  state.runs.set(ctx.runId, ctx);
  try {
    failWorkerSpawn(ctx);
    assert.equal(ctx.spawnFailed, true, '已置 spawnFailed（onWorkerExit 据此不再二次 release）');
    assert.equal(ctx.worker, null, '进程根本没起来 ⇒ 不得对它发信号');
    assert.equal(ctx.workerPid, null);

    const deadline = Date.now() + 3000;
    while (state.runs.has(ctx.runId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(state.runs.has(ctx.runId), false, 'capacity 必须释放（否则 capacity=1 下 claim 循环永久停摆）');
    assert.deepEqual(killed, [], '不得对没起来的 worker 发 SIGTERM');
    assert.equal(calls.length, 1, `必须按 fork_failed release 一次：${JSON.stringify(calls)}`);
    assert.ok(calls[0].url.endsWith('/runs/run-spawn-priv-failed/release'), calls[0].url);
    assert.deepEqual(calls[0].body, { reason: 'fork_failed' }, '失败原因必须是 fork_failed（与 prepare 失败同一口径，不新增 portal 侧词汇）');

    failWorkerSpawn(ctx); // 'error' 与 'exit' 都到（setpriv 起了又非零退出）⇒ 只报一次
    assert.equal(calls.length, 1, 'spawn 失败只上报一次');
  } finally {
    globalThis.fetch = realFetch;
    state.runs.delete(ctx.runId);
  }
});
