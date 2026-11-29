// portal/test/fake-mcp-hub-host.js —— HA-10 的「宿主进程」夹具：起一个 hub、调一次、然后**直接退出**
//
// 存在的理由：要钉的性质是「宿主没调 `shutdown()` 就退出时，MCP 子进程不许活下来」。
// 这只能在**另一个进程**里测（本进程的其它用例还在用同一个 hub），所以做成夹具：
//   node fake-mcp-hub-host.js --hub-src <mcp-hub.js> --fake-server <fake-mcp-server.js> --pid-file <f> [--no-shutdown]
// `--no-shutdown`（默认就是不退干净）：跳过 `shutdown()`，走 `process.on('exit')` 兜底那条路。
import fs from 'node:fs';
import { createMcpHub } from '../../portal/src/mcp-hub.js';

const argv = process.argv.slice(2);
function flag(name) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : null;
}
const fakeServer = flag('fake-server');
const pidFile = flag('pid-file');
const doShutdown = has('shutdown');
function has(name) { return argv.includes(`--${name}`); }

// ⚠ 同 `fake-mcp-server.js`：被 `node --test` 当测试文件直接跑时（没有 argv 契约）必须**惰性退 0**，
// 否则 top-level 的 `writeFileSync(undefined, …)` 会把这条“空用例”打红。
if (!fakeServer || !pidFile) process.exit(0);

const pool = {
  async query(sql, params = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT id, slug, kind, state, manifest')) {
      return {
        rows: [{
          id: 'item-acme-search', slug: 'acme-search', kind: 'mcp', state: 'published',
          manifest: { transport: 'stdio', command: process.execPath, args: [fakeServer, '--role', 'stdio'] },
        }],
      };
    }
    if (s.startsWith('SELECT name, inject, required')) return { rows: [] };
    throw new Error(`host: unexpected sql: ${s}`);
  },
};

const hub = createMcpHub({ pool, credsDir: '/', callTimeoutMs: 5000 });
await hub.callTool({ slug: 'acme-search', tool: 'echo', args: {} });
const pid = hub.health('acme-search').pid;
fs.writeFileSync(pidFile, String(pid));
if (doShutdown) await hub.shutdown();
process.exit(0);
