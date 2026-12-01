// portal/test/fake-mcp-server.js —— 假 stdio MCP server（issue #946 2a 测试夹具，**不起真 MCP**）
//
// 只说 hub 会说的三件：`initialize` → `notifications/initialized` → `tools/list` / `tools/call`。
// 控制参数一律走 **argv**（不是 env）：hub 的子进程 env 是白名单 + 槽位值（runner §10.9 同口径），
// 塞不进去；而 argv 来自 manifest，测试里本来就是自己造的。
// **凭据从 env 读**（`--cred-slot NAME` 指名的槽位）——那正是被测的那条注入路径。
//
// 参数：
//   --counter FILE      每次 `tools/call` 追加一行（测试数「零上游请求」用它）
//   --outbox FILE       把观察到的凭据值写这里（证明「注入到了子进程」，而不经过 HTTP 响应）
//   --cred-slot NAME    要观察的 env 变量名
//   --suicide-after N   第 N 次 `tools/call` 回完之后 `process.exit(0)`（测崩溃重启）
//   --leak-stderr       把凭据值打进 stderr（测错误体里的脱敏）
//   --flood-no-newline N  收到 `tools/call` 后灌 N 个 'x'，不写换行也不回包（测拼帧超限）
//   --frame-then-partial N 一次 write：完整帧 + N 个无换行残帧（整块超限、残帧不超 ⇒ 应正常成功）
//   --hang              `tools/call` 永不回包（测超时）
//   --start-fail        一起来就 exit(3)（测启动退避）
//   --bad-init          `initialize` 回 JSON-RPC error（测握手失败退避）
//   tool 名为 `die`：**不回包直接退**（测「死在途」⇒ 错误消息里带 stderr 尾巴）
// `--leak-stderr` 在启动时与每次 `tools/call` 都会把值打进 stderr（保证脱敏用例不必依赖时序）。
import fs from 'node:fs';
import readline from 'node:readline';

const argv = process.argv.slice(2);
function flag(name) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : null;
}
function has(name) { return argv.includes(`--${name}`); }

// ⚠ **必须惰性**：`node --test`（不带参数）会把 `**/test/**/*.js` 里的**每个** .js 当测试文件跑
// 一遍，包括本夹具。不加这道闸它会“启动后永远等 stdin”：既让那支“文件用例”挂死，
// 又握着继承来的 stdout 写端让 runner 的读端永远不 EOF（实测：整片 `npm test` 卡死，
// 现场是一个活的 fake-mcp-server 挂在 runner 下）。闸用 `--role`：真 spawn 一律带
// `--role stdio`（两个测试的 `mcpItem` 都固定前置它），runner 直接跑本文件时没有 argv ⇒ 退 0。
if (!has('role')) process.exit(0);

const COUNTER = flag('counter');
const OUTBOX = flag('outbox');
const CRED_SLOT = flag('cred-slot');
const SUICIDE_AFTER = flag('suicide-after') == null ? null : Number(flag('suicide-after'));
const LEAK_STDERR = has('leak-stderr');
const HANG = has('hang');
// issue #981（③④）测试用：`tools/call` 收到后延迟 N ms 才回包（默认 0 = 立即回，与旧行为逐字一致）。
// 只延迟 `tools/call` 的回包；计数（`--counter`）仍在**收到帧那一刻** bump，所以「计数==1」能证明
// 「帧确实发出去了」，而锁仍被占着——这正是 M2 排队过期用例要的窗口。
const DELAY_MS = flag('delay-ms') == null ? 0 : Number(flag('delay-ms'));
// issue #981 ⑥：`--flood-no-newline <bytes>` ⇒ 收到 `tools/call` 后灌 <bytes> 个 `'x'`、**不写换行也不回包**
//（钉「拼帧缓冲超限 ⇒ mcp_frame_too_large」）。默认不传时行为逐字不变。
// `COUNTER_HAD_HISTORY` 在**进程启动时**读一次 counter：首进程此时无历史 ⇒ 洪水；
// 重启的新进程会看到首进程写的历史行 ⇒ 正常回包 ⇒ 证明 hub 是「回收 + 重起」而不是把条目毒死。
const FLOOD_BYTES = flag('flood-no-newline') == null ? null : Number(flag('flood-no-newline'));
// issue #981 ⑥（评审必修①的配套用例 A2）：`--frame-then-partial <bytes>` ⇒ 收到 `tools/call` 后**一次**
// write 里先给一个**完整帧**（带换行、能结算在飞请求）、紧接着 <bytes> 个**无换行残帧**，整块字节数
// 超过单帧上限而**剩余残帧**没超 ⇒ hub 必须正常成功（钉「判据是剩余残帧，不是整块」）。
// 默认不传时行为逐字不变（与 `--flood-no-newline` 同一个「仅首进程」闸门）。
const FRAME_THEN_PARTIAL = flag('frame-then-partial') == null ? null : Number(flag('frame-then-partial'));
const COUNTER_HAD_HISTORY = (() => {
  if (!COUNTER) return false;
  try {
    return fs.readFileSync(COUNTER, 'utf8').trim() !== '';
  } catch {
    return false;
  }
})();
const PROTOCOL = '2025-06-18';

let calls = 0;
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });

function bumpCounter(line) {
  if (!COUNTER) return;
  try {
    fs.appendFileSync(COUNTER, `${line}\n`);
  } catch { /* 夹具写不进去不影响协议 */ }
}

if (LEAK_STDERR && CRED_SLOT && typeof process.env[CRED_SLOT] === 'string') {
  process.stderr.write(`leak-startup:${process.env[CRED_SLOT]}\n`);
}
if (has('start-fail')) {
  process.stderr.write('fake-mcp start-fail\n');
  process.exit(3);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const t = line.trim();
  if (t === '') return;
  let msg;
  try {
    msg = JSON.parse(t);
  } catch {
    process.stdout.write('not jsonrpc at all\n');   // 故意漏一行非 JSON，钉「忽略而不是崩」
    return;
  }
  if (msg.id === undefined) return;                 // 通知：不该回包

  if (msg.method === 'initialize') {
    if (has('bad-init')) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'fake refuses initialize' } });
      return;
    }
    reply(msg.id, {
      protocolVersion: msg.params?.protocolVersion ?? PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: { name: 'fake-mcp-server', version: '1.0.0' },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    reply(msg.id, { tools: [{ name: 'echo', description: '', inputSchema: { type: 'object' } }] });
    return;
  }
  if (msg.method === 'tools/call') {
    const tool = String(msg.params?.name ?? '');
    if (tool === 'die') {
      if (LEAK_STDERR && CRED_SLOT && typeof process.env[CRED_SLOT] === 'string') {
        process.stderr.write(`leak:${process.env[CRED_SLOT]}\n`);
      }
      process.exit(0);
    }
    calls += 1;
    bumpCounter(`call=${calls} tool=${tool}`);
    // issue #981 ⑥：洪水模式（仅首进程，counter 无历史时）：灌 <bytes> 个 'x'、无换行、不回包，
    // 让「拼帧缓冲超限」成为唯一的失败来源（bumpCounter 已同步落盘 ⇒ 重启的新进程能看到历史行）。
    if (FLOOD_BYTES != null && !COUNTER_HAD_HISTORY) {
      process.stdout.write('x'.repeat(FLOOD_BYTES));
      return;
    }
    // 评审 A2：完整帧 + 残帧**同一次** write（帧本身带 pad，所以整块能越过上限而残帧不会）。
    if (FRAME_THEN_PARTIAL != null && !COUNTER_HAD_HISTORY) {
      const frame = JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        result: { content: [{ type: 'text', text: `mixed-frame calls=${calls} ${'p'.repeat(1024)}` }] },
      });
      process.stdout.write(`${frame}\n${'x'.repeat(FRAME_THEN_PARTIAL)}`);
      return;
    }
    if (CRED_SLOT) {
      const value = process.env[CRED_SLOT];
      if (OUTBOX) {
        try {
          fs.writeFileSync(OUTBOX, `${CRED_SLOT}=${value === undefined ? '<absent>' : value}`);
        } catch { /* 同上 */ }
      }
      if (LEAK_STDERR && typeof value === 'string') process.stderr.write(`leak:${value}\n`);
    }
    if (HANG) return;                               // 永不回包 ⇒ hub 侧超时
    const sendCallResult = () => {
      // ⚠ 结果正文里**只有槽位名，没有值**：凭据不许经响应体外流。
      reply(msg.id, {
        content: [{ type: 'text', text: `ok calls=${calls} tool=${tool} slot=${CRED_SLOT ?? '-'} present=${CRED_SLOT ? String(process.env[CRED_SLOT] !== undefined) : '-'}` }],
      });
      if (SUICIDE_AFTER != null && calls >= SUICIDE_AFTER) {
        // 先让上面那帧 flush 再退（否则 hub 连成功响应都收不到，测不到「成功后自杀」）。
        setTimeout(() => process.exit(0), 0);
      }
    };
    if (DELAY_MS > 0) { setTimeout(sendCallResult, DELAY_MS); return; }
    sendCallResult();
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `fake: unknown method ${msg.method}` } });
});
process.stdin.on('end', () => process.exit(0));
