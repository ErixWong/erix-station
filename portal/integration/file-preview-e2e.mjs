#!/usr/bin/env node
// @ts-check
// issue #1039：文件预览的**可重复活栈 e2e**（两腿：HTTP 腿总跑 + UI 腿点名才跑）。
//
// 形态依据（不自己发明）：
//   - 骨架 / 两腿结构 / skip 口径 / 凭据读取 → `portal/integration/seat-content-e2e.mjs`
//   - 软跳过 / 点名哨兵 / host 解析 → `./lib/e2e-ui-soft.mjs`
//   - 凭据路径与脚本账号登录名唯一来源 → `./lib/dev-creds.mjs`
//
// 为什么指向「已部署实例」而不是自己构建：本腿打的是活栈（PORTAL_URL），不 build、不起服务。
// 因此开头必须 GET `/api/health` 把「测的是哪一版」打印出来（版本号 + 是否 localBuild），
// 否则事后无法回答「你测的到底是哪份构建」。口径与产品一致：`/api/health` 的 `version` 块只有
// station/revision/builtAt 三格；`localBuild` 的判据就是 `revision === 'unknown'`（读不出构建身份
// 即本地构建），与 portal 管理台「关于」面板同源，不另造一套。
//
// 纪律：口令**绝不打印**；探针目录在 `after` 里删干净；截图落 os.tmpdir()，不提交。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { credsFileCandidates, defaultScriptLogin } from './lib/dev-creds.mjs';
import { shouldSoftSkip, uiSoft, assertNamedLegsRan, hostResolverRules } from './lib/e2e-ui-soft.mjs';
import { PORTAL_USERSPACE_CONTAINER_ROOT } from './lib/e2e-preflight.mjs';

// ---- 坐标（活栈实例；缺省值形态与既有活栈脚本一致） ----
const PORTAL_URL = (process.env.PORTAL_URL
  || `http://127.0.0.1:${process.env.PORTAL_HOST_PORT || '18080'}`).replace(/\/$/, '');
// portal 直读宿主机上「用户空间根」的同路径 bind mount（宿主写 = 容器读）。可用 env 覆盖。
// portal 容器内的 userspace 根（bind mount 右值）——单一来源，不自己拄字面量（#495 ②）。
const USERSPACE_ROOT = process.env.E2E_USERSPACE_ROOT || PORTAL_USERSPACE_CONTAINER_ROOT;
const LOGIN = process.env.E2E_FDE_LOGIN || defaultScriptLogin();
const UI_SOFT = uiSoft();
const PW_CONTAINER = process.env.PLAYWRIGHT_CONTAINER || 'erix_station_playwright';
// 容器内的 playwright 入口（不往仓库加 @playwright/test；playwright 只活在容器里）。形态同既有腿。
const PW_MODULE = '/app/node_modules/playwright/index.mjs';

// ---- 凭据：口令文件候选（env 优先，否则 credsFileCandidates('script') 兜底）；口令绝不打印 ----
const PASSWORD_FILE_CANDIDATES = (process.env.E2E_FDE_PASSWORD_FILE
  ? [process.env.E2E_FDE_PASSWORD_FILE]
  : credsFileCandidates('script'))
  .map((file) => file.replace(/^~/, os.homedir()));
const PASSWORD_FILE_HINT = PASSWORD_FILE_CANDIDATES.map((f) => path.basename(f)).join(' 或 ');

/** 读脚本账号口令；只回 {password,reason}，**绝不把口令本身**放进任何返回值/日志。 */
function readScriptPassword() {
  const misses = [];
  for (const file of PASSWORD_FILE_CANDIDATES) {
    try {
      const password = fs.readFileSync(file, 'utf8').trim();
      if (password) return { password, reason: null };
      misses.push(`口令文件为空：${path.basename(file)}`);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        misses.push(`口令文件不可读：${path.basename(file)}（${String(error?.message || error).split('\n')[0]}）`);
      }
    }
  }
  return {
    password: null,
    reason: misses.length
      ? misses.join('；')
      : `未找到脚本账号口令文件（试过 ${PASSWORD_FILE_HINT}；可用 E2E_FDE_PASSWORD_FILE 指定）`,
  };
}

// ---- HTTP 客户端：手动拼 query；GET 二进制用 Buffer，JSON 用 text 解析 ----
/**
 * @param {URL} target
 * @param {{method?:string, body?:Buffer|string, headers?:Record<string,string>, timeoutMs?:number}} [opts]
 */
function rawRequest(target, { method = 'GET', body, headers = {}, timeoutMs = 30_000 } = {}) {
  const secure = target.protocol === 'https:';
  const transport = secure ? https : http;
  /** @type {Record<string,string>} */
  const base = {
    Accept: 'application/json, application/octet-stream;q=0.9, */*;q=0.8',
    Origin: PORTAL_URL,
    Host: target.host,
    ...headers,
  };
  return new Promise((resolve, reject) => {
    const req = transport.request({
      hostname: target.hostname,
      port: target.port || (secure ? 443 : 80),
      path: target.pathname + target.search,
      method,
      headers: base,
      ...(secure ? { rejectUnauthorized: false } : {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        /** @type {Map<string,string>} */
        const setCookies = new Map();
        for (const value of Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'] : []) {
          const pair = String(value).split(';')[0];
          const eq = pair.indexOf('=');
          if (eq > 0) setCookies.set(pair.slice(0, eq), pair);
        }
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          buf,
          text: buf.toString('utf8'),
          json: (() => { try { return buf.length ? JSON.parse(buf.toString('utf8')) : null; } catch { return null; } })(),
          setCookies,
        });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`ETIMEDOUT ${timeoutMs}ms`)));
    req.on('error', reject);
    req.end(body);
  });
}

/** 用登录态 cookie 打一条 API：把 cookie 拼进请求头，返回 {status,headers,json,text,buf,cookies}。 */
async function apiGet(apiPath, cookies) {
  const target = new URL(apiPath, `${PORTAL_URL}/`);
  const cookieHeader = [...cookies.values()].join('; ');
  return rawRequest(target, { headers: cookieHeader ? { Cookie: cookieHeader } : {} });
}

function errorJsonCode(json) {
  return json?.error?.code ?? json?.code ?? null;
}

// ---- 实例版本记录（总是跑，不需要凭据） ----
test('file-preview: 记录被测实例版本（哪一版 + 是否 localBuild）', async () => {
  const target = new URL('/api/health', `${PORTAL_URL}/`);
  let res;
  try {
    res = await rawRequest(target, { timeoutMs: 8_000 });
  } catch (error) {
    assert.fail(`活栈不可达（${PORTAL_URL}）：${String(error?.message || error).split('\n')[0]}`);
  }
  assert.equal(res.status, 200, `/api/health 应 200，实得 ${res.status}`);
  const v = res.json?.version ?? {};
  const station = String(v.station ?? 'unknown');
  const revision = String(v.revision ?? 'unknown');
  const builtAt = String(v.builtAt ?? 'unknown');
  // localBuild 判据与产品 version-info.isLocalBuild 同源：读不出 revision 即本地构建。
  const localBuild = revision === 'unknown';
  // eslint-disable-next-line no-console
  console.log(`[file-preview-e2e] 被测实例 ${PORTAL_URL} version: station=${station} revision=${revision} builtAt=${builtAt} localBuild=${localBuild}`);
  assert.ok(station.length > 0, '版本号应非空');
});

// ---- 探针脚手架：登录 → 取 fde_name → 在 ~/projects/<随机名> 写探针；after 里删净 ----
/** @type {null | { cookies: Map<string,string>, fdeName: string, projectName: string, projectDir: string, cwd: string, reason: string }} */
let scaffold = null;
let scaffoldPromise = null;
/** 已落地的探针目录（mkdir 成功即登记）：写探针中途失败或 scaffold 没返回时，after 仍能清干净。 */
let projectDirForCleanup = null;

/** 8 行 TS，逐行给 UI 腿数 `[data-line-number]`；无尾随换行（split('\\n') 恰 8 段）。 */
const TS_LINES = [
  'export interface Probe { id: number; name: string }',
  'export function greet(p: Probe): string {',
  "  const prefix = 'hi';",
  '  return `${prefix} ${p.name}`;',
  '}',
  'const value: number = 42;',
  'export default value;',
  '// end',
];
const TS_CONTENT = TS_LINES.join('\n');
// 合法 1×1 PNG。
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
// 最小可辨识 PDF（>4 字节以支撑 Range 0-3）。
const PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n'
  + '2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'utf8',
);
// 文本内含 NUL：预览嗅探应判 415。
const NUL_CONTENT = 'before\u0000after\nsecond line\n';
// 超过预览上限（2MB+）：应判 413。上限见 FILE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024。
const BIG_SIZE = 2 * 1024 * 1024 + 4096;

// ---- UI 腿探针内容 ----
// CSV：表头 4 列，第 2 格是带逗号的引号字段（应被解析成**一格**，故 th=4 且该格含「商品,甲」）。
const CSV_CONTENT = 'id,"商品,甲",qty,note\n1,"widget",2,ok\n';
// Markdown：5 行（切源码态时 [data-line-number] 应=行数）。
const MD_LINES = ['# 预览探针', '', '第一段文字。', '', '第二段文字。'];
const MD_CONTENT = MD_LINES.join('\n');
// 大日志：6000 行 > MAX_RENDER_LINES(5000) ⇒ 不逐行建 DOM（[data-line-number]=0）并给退化提示。
const LOG_LINES = 6000;
const LOG_CONTENT = Array.from({ length: LOG_LINES }, (_, i) => `log line ${i + 1}`).join('\n');
// 清单外二进制：走 other 通道，不发 /api/file。
const BIN_BYTES = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]);

// 纯 JS 造一个「存储法（store，无压缩）」zip，无需外部依赖：JSZip.loadAsync 能解析其中央目录。
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** @param {{name:string,data:Buffer}[]} entries */
function buildZipStore(entries) {
  let offset = 0;
  const locals = [];
  const centrals = [];
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(e.data.length, 18);
    lh.writeUInt32LE(e.data.length, 22); lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    const rec = Buffer.concat([lh, nameBuf, e.data]);
    locals.push(rec); offset += rec.length;
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(0, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(e.data.length, 20); ch.writeUInt32LE(e.data.length, 24); ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset - rec.length, 42);
    centrals.push(Buffer.concat([ch, nameBuf]));
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}
const ZIP_BYTES = buildZipStore([
  { name: 'a.txt', data: Buffer.from('alpha\n', 'utf8') },
  { name: 'b.txt', data: Buffer.from('beta\n', 'utf8') },
  { name: 'dir/c.txt', data: Buffer.from('gamma\n', 'utf8') },
]);

async function buildScaffold() {
  const cred = readScriptPassword();
  if (cred.password === null) return { reason: cred.reason };
  // 登录（口令直通，无第二因素）。
  const loginTarget = new URL('/api/auth/login', `${PORTAL_URL}/`);
  let loginRes;
  try {
    loginRes = await rawRequest(loginTarget, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({ login: LOGIN, password: cred.password }), 'utf8'),
    });
  } catch (error) {
    return { reason: `登录请求失败（活栈不可达）：${String(error?.message || error).split('\n')[0]}` };
  }
  if (loginRes.status !== 200 || !loginRes.setCookies.size) {
    // 凭据/服务问题不是环境级 ⇒ 记为硬失败线索（登录 401 不该被软降级）。
    return {
      reason: `LOGIN_FAILED:HTTP ${loginRes.status} code=${errorJsonCode(loginRes.json)}`,
      hardFail: true,
    };
  }
  const cookies = loginRes.setCookies;
  // 取本人工位目录名（不硬编码），用于写探针到 ~/projects 下。
  const me = await apiGet('/api/me', cookies);
  const fdeName = me.json?.user?.fde_name ?? me.json?.fde_name ?? null;
  if (!fdeName) return { reason: `LOGIN_OK 但 /api/me 无 fde_name（status=${me.status}）` };

  const projectName = `file-preview-e2e-${crypto.randomBytes(4).toString('hex')}`;
  const projectDir = path.join(USERSPACE_ROOT, fdeName, 'projects', projectName);
  fs.mkdirSync(projectDir, { recursive: true });
  // 目录一落地就登记：下面任一条 writeFileSync 抛错时，返回的 reason 对象**不带** projectDir，
  // 收尾钩子就看不到路径 ⇒ 用户空间留残留。登记在这里而不是 return 里，才对得上「先建先记」。
  projectDirForCleanup = projectDir;
  try {
    fs.writeFileSync(path.join(projectDir, 'probe.ts'), TS_CONTENT, 'utf8');
    fs.writeFileSync(path.join(projectDir, 'probe.png'), PNG_BYTES);
    fs.writeFileSync(path.join(projectDir, 'probe.pdf'), PDF_BYTES);
    fs.writeFileSync(path.join(projectDir, 'probe-nul.txt'), NUL_CONTENT, 'utf8');
    fs.writeFileSync(path.join(projectDir, 'probe-big.txt'), Buffer.alloc(BIG_SIZE, 0x61)); // 'a' * (2MB+4KB)
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true }); // 目录级 .git，触发预览 .git 牢笼
    // ---- UI 腿探针 ----
    fs.writeFileSync(path.join(projectDir, 'probe.csv'), CSV_CONTENT, 'utf8');
    fs.writeFileSync(path.join(projectDir, 'probe.md'), MD_CONTENT, 'utf8');
    fs.writeFileSync(path.join(projectDir, 'probe-big.log'), LOG_CONTENT, 'utf8');
    fs.writeFileSync(path.join(projectDir, 'probe.bin'), BIN_BYTES);
    fs.writeFileSync(path.join(projectDir, 'probe.zip'), ZIP_BYTES);
  } catch (error) {
    return { reason: `写探针失败：${String(error?.message || error).split('\n')[0]}` };
  }
  return { cookies, fdeName, projectName, projectDir, cwd: `~/projects/${projectName}`, reason: null };
}

/** 懒建脚手架（首个用例触发，之后复用）。 */
function ensureScaffold() {
  if (!scaffoldPromise) scaffoldPromise = buildScaffold().then((s) => { scaffold = s; return s; });
  return scaffoldPromise;
}

test.after(() => {
  const dir = (scaffold && scaffold.projectDir) || projectDirForCleanup;
  if (dir) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理尽力而为 */
    }
  }
});

/** 取脚手架；缺环境 ⇒ t.skip 并给出实测原因；登录硬失败 ⇒ assert.fail。 */
async function needScaffold(t) {
  const s = await ensureScaffold();
  if (s && s.hardFail) assert.fail(`登录硬失败（不是环境级，不该 skip）：${s.reason}`);
  if (!s || s.reason) {
    t.diagnostic(`HTTP 腿跳过：${s?.reason || '未知原因'}`);
    t.skip(s?.reason || 'scaffold 未就绪');
    return null;
  }
  return s;
}

/** 拼一条 /api/file 查询（用 URLSearchParams 正确转义 path）。 */
function fileUrl(cwd, relPath, mode) {
  const q = new URLSearchParams();
  q.set('cwd', cwd);
  q.set('path', relPath);
  if (mode) q.set('mode', mode);
  return `/api/file?${q.toString()}`;
}

// ============================ HTTP 腿（总是跑） ============================

test('HTTP 腿 · probe.ts mode=json → text 且 data 逐字相等', async (t) => {
  const s = await needScaffold(t);
  if (!s) return;
  const res = await apiGet(fileUrl(s.cwd, 'probe.ts', 'json'), s.cookies);
  assert.equal(res.status, 200, `应 200，实得 ${res.status}（${res.text.slice(0, 120)}）`);
  assert.equal(res.json?.name, 'probe.ts', 'name 应为 probe.ts');
  assert.equal(res.json?.kind, 'text', "kind 应为 'text'");
  assert.ok(typeof res.json?.path === 'string' && res.json.path.length > 0, 'path 应为非空字符串');
  assert.equal(res.json?.data, TS_CONTENT, 'data 应逐字等于写入内容');
});

test('HTTP 腿 · probe.png mode=json → image 且 data 是 png data URL', async (t) => {
  const s = await needScaffold(t);
  if (!s) return;
  const res = await apiGet(fileUrl(s.cwd, 'probe.png', 'json'), s.cookies);
  assert.equal(res.status, 200, `应 200，实得 ${res.status}`);
  assert.equal(res.json?.kind, 'image', "kind 应为 'image'");
  assert.ok(
    typeof res.json?.data === 'string' && res.json.data.startsWith('data:image/png;base64,'),
    'data 应以 data:image/png;base64, 开头',
  );
});

test('HTTP 腿 · probe.pdf mode=stream → 200 + application/pdf', async (t) => {
  const s = await needScaffold(t);
  if (!s) return;
  const res = await apiGet(fileUrl(s.cwd, 'probe.pdf', 'stream'), s.cookies);
  assert.equal(res.status, 200, `应 200，实得 ${res.status}`);
  assert.match(String(res.headers['content-type'] || ''), /application\/pdf/, 'content-type 应为 application/pdf');
  assert.ok(res.buf.length >= PDF_BYTES.length, '流出的字节应不少于源 PDF');
});

test('HTTP 腿 · probe.pdf mode=stream + Range bytes=0-3 → 206', async (t) => {
  const s = await needScaffold(t);
  if (!s) return;
  const target = new URL(fileUrl(s.cwd, 'probe.pdf', 'stream'), `${PORTAL_URL}/`);
  const res = await rawRequest(target, { headers: { Range: 'bytes=0-3', Cookie: [...s.cookies.values()].join('; ') } });
  assert.equal(res.status, 206, `带 Range 应 206，实得 ${res.status}`);
  assert.equal(res.buf.length, 4, 'Range 0-3 应回 4 字节');
  assert.match(String(res.headers['content-range'] || ''), /^bytes 0-3\//, 'content-range 应为 bytes 0-3/*');
});

test('HTTP 腿 · probe.ts mode=download → 200 + attachment', async (t) => {
  const s = await needScaffold(t);
  if (!s) return;
  const res = await apiGet(fileUrl(s.cwd, 'probe.ts', 'download'), s.cookies);
  assert.equal(res.status, 200, `应 200，实得 ${res.status}`);
  assert.match(String(res.headers['content-disposition'] || ''), /attachment/i, 'content-disposition 应含 attachment');
});

test('HTTP 腿 · probe-nul.txt → 415 unsupported_file_type', async (t) => {
  const s = await needScaffold(t);
  if (!s) return;
  const res = await apiGet(fileUrl(s.cwd, 'probe-nul.txt', 'json'), s.cookies);
  assert.equal(res.status, 415, `含 NUL 应 415，实得 ${res.status}`);
  assert.equal(errorJsonCode(res.json), 'unsupported_file_type', '错误码应为 unsupported_file_type');
});

test('HTTP 腿 · probe-big.txt（2MB+）→ 413 file_too_large', async (t) => {
  const s = await needScaffold(t);
  if (!s) return;
  const res = await apiGet(fileUrl(s.cwd, 'probe-big.txt', 'json'), s.cookies);
  assert.equal(res.status, 413, `超上限应 413，实得 ${res.status}`);
  assert.equal(errorJsonCode(res.json), 'file_too_large', '错误码应为 file_too_large');
});

test('HTTP 腿 · 路径牢笼 `..` 越根 → 4xx（码按实现，不写死）', async (t) => {
  const s = await needScaffold(t);
  if (!s) return;
  const res = await apiGet(fileUrl(s.cwd, '../escape-probe.txt', 'json'), s.cookies);
  assert.ok(res.status >= 400 && res.status < 500, `越根应 4xx，实得 ${res.status}`);
  t.diagnostic(`越根实得：status=${res.status} code=${errorJsonCode(res.json)}`);
});

test('HTTP 腿 · 路径牢笼 `.git` → 4xx（码按实现，不写死）', async (t) => {
  const s = await needScaffold(t);
  if (!s) return;
  const res = await apiGet(fileUrl(s.cwd, '.git', 'json'), s.cookies);
  assert.ok(res.status >= 400 && res.status < 500, `进入 .git 应 4xx，实得 ${res.status}`);
  t.diagnostic(`.git 牢笼实得：status=${res.status} code=${errorJsonCode(res.json)}`);
});

test('HTTP 腿 · cwd 只给目录名（非 ~/projects/<name> 形态）→ 400 validation_failed', async (t) => {
  const s = await needScaffold(t);
  if (!s) return;
  // 故意用裸目录名当 cwd，不符合 CWD_RE ⇒ 校验应判 validation_failed。
  const res = await apiGet(fileUrl(s.projectName, 'probe.ts', 'json'), s.cookies);
  assert.equal(res.status, 400, `cwd 形态非法应 400，实得 ${res.status}`);
  assert.equal(errorJsonCode(res.json), 'validation_failed', '错误码应为 validation_failed');
});

// ============================ UI 腿（仅 E2E_UI=1 且 playwright 容器在跑） ============================
// 口径沿用既有腿：未点名整只 skip；点名了却缺口令/容器/入口不通 ⇒ 先分类再决定降级还是判红
// （点名即硬要求，退回 skip 要 E2E_UI_SOFT=1 且原因是环境级）。**不许**把「打不开/没渲染」当 skip。

const UI_ENABLED = process.env.E2E_UI === '1';
// 截图落宿主临时目录，不提交（SHOT_KEEP=1 保留供人工复核）。
const SHOT_HOST = path.join(os.tmpdir(), `file-preview-e2e-${process.pid}-${crypto.randomBytes(4).toString('hex')}.png`);
const SHOT_CONTAINER = `/tmp/file-preview-e2e-${process.pid}.png`;
// console error 白名单（良性噪声）：只放确实与本预览面无关或**就是本测试故意制造**的条目。
const CONSOLE_ALLOW = [
  'favicon.ico', // 静态资源 404，与预览无关
  'Download the Vue Devtools',
  'Source map error',
  // 415 是 probe-nul.txt（含 NUL）自发的预期错码：Chromium 会把 4xx 拉取记为一条 console error。
  'status of 415',
];
// 只放「登录完成**之前**」的 401：那是登录页未认证 bootstrap 请求的噪声，与预览面无关。
// 登录之后出现的 401 **不放行**——那可能是鉴权回归，被消息子串无条件吞掉就变成假绿。
const CONSOLE_ALLOW_PRE_LOGIN = ['status of 401'];

/** 跑一条 docker（失败抛）。命令按空白切分（本脚本拼的命令无含空格的参数）。 */
function dockerRun(argsStr, { timeout = 120_000 } = {}) {
  return execFileSync('docker', argsStr.split(/\s+/).filter(Boolean), { encoding: 'utf8', timeout, maxBuffer: 64 << 20 });
}
function tryQuiet(fn) { try { fn(); } catch { /* 尽力而为 */ } }

function dockerAvailable() {
  try { dockerRun('version --format {{.Server.Version}}', { timeout: 15_000 }); return true; } catch { return false; }
}
function containerRunning(name) {
  try { return String(dockerRun(`inspect -f {{.State.Running}} ${name}`, { timeout: 15_000 })).trim() === 'true'; }
  catch { return false; }
}

let uiAvail; // 缓存
function uiAvailability() {
  if (uiAvail !== undefined) return uiAvail;
  if (!dockerAvailable()) { uiAvail = 'docker 不可用'; return uiAvail; }
  if (!containerRunning(PW_CONTAINER)) { uiAvail = `playwright 容器 ${PW_CONTAINER} 没在跑`; return uiAvail; }
  try { dockerRun(`exec ${PW_CONTAINER} test -f ${PW_MODULE}`, { timeout: 20_000 }); }
  catch { uiAvail = `playwright 在容器 ${PW_CONTAINER} 里没有（缺 ${PW_MODULE}）`; return uiAvail; }
  uiAvail = null; return uiAvail;
}

/**
 * 跑在 playwright 容器里的采集脚本（自包含，仓库不加 playwright 依赖）。只收事实打 `REPORT:<json>`，断言在外面。
 * 配置走 argv[2] 临时文件（口令不进命令行）。容器是 host 网络 ⇒ base 直用 127.0.0.1，无需 host-resolver。
 */
const CONTAINER_SCRIPT = String.raw`
import { chromium } from '__PW_MODULE__';
import { readFileSync, statSync } from 'node:fs';

const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
let loginDone = false;
const r = {
  fatal: null, loginHash: '',
  ts: {}, csv: {}, md: {}, biglog: {}, zip: {}, png: {}, bin: {}, nul: {},
  role: {}, requests: [], pageErrors: [], consoleErrors: [], shotBytes: 0,
};
let browser = null;
try {
  browser = await chromium.launch({ channel: 'chromium', args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const page = await ctx.newPage();
  page.on('request', (req) => r.requests.push({ method: req.method(), url: req.url() }));
  page.on('pageerror', (e) => r.pageErrors.push(String(e && e.message ? e.message : e)));
  // 带阶段标记：401 只在登录完成前放行（登录后 401 = 鉴权回归，必须红）。
  page.on('console', (m) => {
    if (m.type() === 'error') r.consoleErrors.push({ text: String(m.text ? m.text() : ''), preLogin: !loginDone });
  });

  await page.goto(cfg.base + '/#/login', { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.waitForSelector('#loginName', { timeout: 20_000 });
  await page.fill('#loginName', cfg.login);
  await page.fill('#loginPass', cfg.password);
  await page.click('button[type=submit]');
  await page.waitForFunction(() => !location.hash.includes('/login'), null, { timeout: 20_000 });
  r.loginHash = await page.evaluate(() => location.hash);
  loginDone = true;

  await page.goto(cfg.base + '/#/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.waitForSelector('#dirSel', { timeout: 20_000 });
  await page.selectOption('#dirSel', cfg.cwd);
  // 目录树标题默认折叠（▸），必须先点开才会渲染节点。
  await page.getByRole('button', { name: /Directory tree|目录树/i }).first().click();
  // 等树里出现该项目的文件节点（根层直接是项目内容）。
  await page.waitForFunction(
    (n) => [...document.querySelectorAll('button')].some((b) => b.textContent && b.textContent.includes('📄' + n)),
    'probe.ts', { timeout: 20_000 },
  );

  const panel = () => page.locator('[role="region"], [role="dialog"]').last();
  async function openFile(name) {
    const btn = page.locator('button').filter({ hasText: '📄' + name }).first();
    await btn.click();
    // 等面板出现且不在 loading（有内容或错误）。
    await page.waitForFunction(() => {
      const p = document.querySelector('[role="region"]') || document.querySelector('[role="dialog"]');
      return !!p;
    }, null, { timeout: 20_000 });
    await page.waitForTimeout(600);
    return panel();
  }

  // probe.ts：行号数=8，有语法 token。
  let p = await openFile('probe.ts');
  r.ts.lineNumbers = await page.locator('[data-line-number]').count();
  r.ts.tokens = await p.locator('.token').count();

  // probe.csv：4 个 th，无源码视图，表头第 2 格含「商品,甲」。
  p = await openFile('probe.csv');
  r.csv.th = await p.locator('th').count();
  r.csv.sourcePre = await p.locator('pre.file-source-pre').count();
  r.csv.th2 = (await p.locator('th').nth(1).innerText().catch(() => '')).trim();

  // probe.md：默认渲染 .md 无源码 pre；切源码有行号，再切回 .md。
  p = await openFile('probe.md');
  r.md.defaultMd = await p.locator('.md').count();
  r.md.defaultSrcPre = await p.locator('pre.file-source-pre').count();
  await p.locator('[aria-pressed]').first().click();
  await page.waitForFunction(() => {
    const q = document.querySelector('[role="region"]') || document.querySelector('[role="dialog"]');
    return !!q && !!q.querySelector('pre.file-source-pre');
  }, null, { timeout: 15_000 }).catch(() => {});
  r.md.srcPre = await p.locator('pre.file-source-pre').count();
  r.md.srcLineNumbers = await p.locator('[data-line-number]').count();
  await p.locator('[aria-pressed]').first().click();
  await page.waitForTimeout(400);
  r.md.afterToggleMd = await p.locator('.md').count();

  // probe-big.log（6000 行）：不逐行建 DOM，有退化提示。
  p = await openFile('probe-big.log');
  r.biglog.lineNumbers = await p.locator('[data-line-number]').count();
  r.biglog.degraded = await p.locator('.file-source-degraded').count();

  // probe.zip：只列目录的表格，表头 >= 3。
  p = await openFile('probe.zip');
  await page.waitForFunction(() => {
    const q = document.querySelector('[role="region"]') || document.querySelector('[role="dialog"]');
    return !!q && !!q.querySelector('table');
  }, null, { timeout: 15_000 }).catch(() => {});
  r.zip.table = await p.locator('table').count();
  r.zip.th = await p.locator('th').count();

  // probe.png：data: 图一张。
  p = await openFile('probe.png');
  r.png.imgData = await p.locator('img[src^="data:"]').count();

  // probe.bin：清单外不发 /api/file；正文含「不支持」。
  const beforeBin = r.requests.filter((x) => /\/api\/file/.test(x.url) && /probe\.bin/.test(x.url)).length;
  p = await openFile('probe.bin');
  await page.waitForTimeout(600);
  r.bin.apiFileReq = r.requests.filter((x) => /\/api\/file/.test(x.url) && /probe\.bin/.test(x.url)).length - beforeBin;
  r.bin.text = (await p.innerText().catch(() => ''));

  // probe-nul.txt：415 错误面有 role=alert。
  p = await openFile('probe-nul.txt');
  r.nul.roleAlert = await p.locator('[role="alert"]').count();

  // 面板语义：宽视口 region 且无 aria-modal；窄视口 dialog 且 aria-modal=true。
  p = await openFile('probe.ts');
  r.role.wide = await panel().getAttribute('role');
  r.role.wideModal = await panel().getAttribute('aria-modal');
  await page.setViewportSize({ width: 800, height: 700 });
  await page.waitForTimeout(400);
  r.role.narrow = await panel().getAttribute('role');
  r.role.narrowModal = await panel().getAttribute('aria-modal');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: cfg.shotPath, fullPage: false });
  try { r.shotBytes = statSync(cfg.shotPath).size; } catch { r.shotBytes = 0; }
} catch (err) {
  r.fatal = String(err && err.message ? err.message : err).split('\n')[0].slice(0, 300);
} finally {
  if (browser) { try { await browser.close(); } catch { /* 收台失败不算判据 */ } }
}
process.stdout.write('\nREPORT:' + JSON.stringify(r) + '\n');
process.exit(0);
`;

test('UI 腿 · 进工作台逐个点文件的 DOM 判据（行号/token/表格/退化/zip/图/other/alert + region↔dialog）',
  { skip: !UI_ENABLED, timeout: 420_000 },
  async (t) => {
    if (!UI_ENABLED) {
      t.diagnostic('浏览器腿要点名才跑（E2E_UI=1）。点名后缺口令/容器/入口不通：先分类，仅环境级且 E2E_UI_SOFT=1 才降级，否则判红。');
      t.skip();
      return;
    }
    const avail = uiAvailability();
    if (avail) {
      if (shouldSoftSkip({ soft: UI_SOFT, phase: 'probe', message: avail })) {
        t.diagnostic(`E2E_UI_SOFT=1 ⇒ 按环境形状 skip：${avail}`);
        t.skip();
        return;
      }
      assert.fail(`E2E_UI=1 点名要跑，但环境不齐：${avail}。点名却静默 skip 会让 rc=0 与真跑同色（假通过）⇒ 判失败。`);
    }
    const cred = readScriptPassword();
    if (cred.password === null) {
      t.diagnostic(`UI 腿缺口令文件（试过 ${PASSWORD_FILE_HINT}）⇒ skip（口令属凭据面，与产品渲染无关）`);
      t.skip();
      return;
    }
    // 复用脚手架：它登录并把探针写到 ~/projects 下，UI 腿拿它的 cwd。容器另在页面里表单登录。
    const s = await ensureScaffold();
    if (s && s.hardFail) assert.fail(`登录硬失败（不该 skip）：${s.reason}`);
    if (!s || s.reason) {
      if (shouldSoftSkip({ soft: UI_SOFT, phase: 'probe', message: s && s.reason })) { t.diagnostic(`软降级：${s && s.reason}`); t.skip(); return; }
      assert.fail(`UI 腿脚手架未就绪：${s && s.reason}`);
    }

    const uid = `${process.pid}-${Date.now()}`;
    const scriptHost = path.join(os.tmpdir(), `file-preview-e2e-${uid}.mjs`);
    const cfgHost = path.join(os.tmpdir(), `file-preview-e2e-${uid}.json`);
    const scriptIn = `/tmp/file-preview-e2e-${uid}.mjs`;
    const cfgIn = `/tmp/file-preview-e2e-${uid}.json`;
    fs.writeFileSync(scriptHost, CONTAINER_SCRIPT.replace('__PW_MODULE__', PW_MODULE), { mode: 0o600 });
    fs.writeFileSync(cfgHost, JSON.stringify({ base: PORTAL_URL, login: LOGIN, password: cred.password, cwd: s.cwd, shotPath: SHOT_CONTAINER }), { mode: 0o600 });

    try {
      dockerRun(`cp ${scriptHost} ${PW_CONTAINER}:${scriptIn}`, { timeout: 60_000 });
      dockerRun(`cp ${cfgHost} ${PW_CONTAINER}:${cfgIn}`, { timeout: 60_000 });
      const out = dockerRun(`exec ${PW_CONTAINER} node ${scriptIn} ${cfgIn}`, { timeout: 300_000 });
      const m = out.match(/REPORT:(\{.*\})/);
      assert.ok(m, `容器里的采集脚本没交出 REPORT（tail=${out.slice(-400)}）`);
      const rep = JSON.parse(m[1]);

      if (rep.fatal) {
        const entryUnreachable = /net::|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|getaddrinfo|handshake/i.test(String(rep.fatal));
        if (entryUnreachable && shouldSoftSkip({ soft: UI_SOFT, phase: 'run', message: rep.fatal })) {
          t.diagnostic(`E2E_UI_SOFT=1 ⇒ 按环境形状 skip（run 阶段本不降级）：${rep.fatal}`);
          t.skip();
          return;
        }
        assert.fail(`E2E_UI=1 点名要跑：容器里连入口 ${PORTAL_URL} 都没跑通（run 阶段 fatal 一律判红）：${rep.fatal}`);
      }
      assert.match(String(rep.loginHash || ''), /#\/(?!login)/, `登录后没离开 /login，hash=${JSON.stringify(rep.loginHash)}`);

      assert.equal(rep.ts.lineNumbers, 8, `probe.ts 行号数应为 8（实得 ${rep.ts.lineNumbers}）`);
      assert.ok(rep.ts.tokens > 0, `probe.ts 应有语法 token（实得 ${rep.ts.tokens}）`);

      assert.equal(rep.csv.th, 4, `probe.csv 表头 th 应为 4（实得 ${rep.csv.th}）`);
      assert.equal(rep.csv.sourcePre, 0, `probe.csv 不该出现源码 pre（走表格不走源码，实得 ${rep.csv.sourcePre}）`);
      assert.ok(String(rep.csv.th2 || '').includes('商品,甲'), `probe.csv 表头第 2 格应含「商品,甲」（实得 ${JSON.stringify(rep.csv.th2)}）`);

      assert.ok(rep.md.defaultMd > 0, `probe.md 默认应有 .md 渲染容器（实得 ${rep.md.defaultMd}）`);
      assert.equal(rep.md.defaultSrcPre, 0, `probe.md 默认不该有源码 pre（实得 ${rep.md.defaultSrcPre}）`);
      assert.ok(rep.md.srcPre > 0, `切源码态后应有 pre.file-source-pre（实得 ${rep.md.srcPre}）`);
      assert.equal(rep.md.srcLineNumbers, MD_LINES.length, `probe.md 源码态行号数应为 ${MD_LINES.length}（实得 ${rep.md.srcLineNumbers}）`);
      assert.ok(rep.md.afterToggleMd > 0, `再切回应有 .md 渲染容器（实得 ${rep.md.afterToggleMd}）`);

      assert.equal(rep.biglog.lineNumbers, 0, `probe-big.log 应不逐行建 DOM，[data-line-number]=0（实得 ${rep.biglog.lineNumbers}）`);
      assert.ok(rep.biglog.degraded > 0, `probe-big.log 应有退化提示 .file-source-degraded（实得 ${rep.biglog.degraded}）`);

      assert.ok(rep.zip.table > 0, `probe.zip 应有 <table>（实得 ${rep.zip.table}）`);
      assert.ok(rep.zip.th >= 3, `probe.zip 表头应 >= 3 列（实得 ${rep.zip.th}）`);

      assert.equal(rep.png.imgData, 1, `probe.png 应有 1 张 data: 图（实得 ${rep.png.imgData}）`);

      assert.equal(rep.bin.apiFileReq, 0, `probe.bin 清单外不应发 /api/file 请求（实得 ${rep.bin.apiFileReq}）`);
      assert.ok(/不支持|cannot be previewed|not on the preview/i.test(String(rep.bin.text || '')), `probe.bin 正文应是「不支持预览」面（实得 ${JSON.stringify(String(rep.bin.text || '').slice(0, 80))}）`);

      assert.ok(rep.nul.roleAlert > 0, `probe-nul.txt 应有 role=alert（415 错误面，实得 ${rep.nul.roleAlert}）`);

      assert.equal(rep.role.wide, 'region', `宽视口面板 role 应为 region（实得 ${rep.role.wide}）`);
      assert.equal(rep.role.wideModal, null, `宽视口面板不应有 aria-modal（实得 ${JSON.stringify(rep.role.wideModal)}）`);
      assert.equal(rep.role.narrow, 'dialog', `窄视口面板 role 应为 dialog（实得 ${rep.role.narrow}）`);
      assert.equal(rep.role.narrowModal, 'true', `窄视口面板 aria-modal 应为 true（实得 ${JSON.stringify(rep.role.narrowModal)}）`);

      assert.deepEqual(rep.pageErrors, [], `有 pageerror：${(rep.pageErrors || []).slice(0, 3).join(' / ')}`);
      const badConsole = (rep.consoleErrors || []).filter((entry) => {
        const text = String(entry?.text ?? '');
        if (CONSOLE_ALLOW.some((w) => text.includes(w))) return false;
        // 401 只在「登录完成前」放行：登录后的 401 是鉴权回归线索，不许被消息子串吞掉。
        if (entry?.preLogin === true && CONSOLE_ALLOW_PRE_LOGIN.some((w) => text.includes(w))) return false;
        return true;
      });
      assert.deepEqual(badConsole, [], `白名单外 console error：${badConsole.slice(0, 5).map((x) => JSON.stringify(x)).join(' / ')}`);

      tryQuiet(() => fs.rmSync(SHOT_HOST, { force: true }));
      dockerRun(`cp ${PW_CONTAINER}:${SHOT_CONTAINER} ${SHOT_HOST}`, { timeout: 60_000 });
      const bytes = fs.statSync(SHOT_HOST).size;
      assert.ok(bytes > 1024, `截图只有 ${bytes} 字节（${SHOT_HOST}）`);
      t.diagnostic(`截图：${SHOT_HOST}（${bytes} 字节）；ts行号=${rep.ts.lineNumbers} token=${rep.ts.tokens}；csv th=${rep.csv.th}；md 源码行=${rep.md.srcLineNumbers}；big.log 行号=${rep.biglog.lineNumbers} 退化=${rep.biglog.degraded}；zip th=${rep.zip.th}；png=${rep.png.imgData} bin请求=${rep.bin.apiFileReq}；nul alert=${rep.nul.roleAlert}；role ${rep.role.wide}/${rep.role.narrow}`);
    } finally {
      tryQuiet(() => dockerRun(`exec ${PW_CONTAINER} rm -f ${scriptIn} ${cfgIn} ${SHOT_CONTAINER}`, { timeout: 30_000 }));
      tryQuiet(() => fs.rmSync(scriptHost, { force: true }));
      tryQuiet(() => fs.rmSync(cfgHost, { force: true }));
      if (process.env.SHOT_KEEP !== '1') tryQuiet(() => fs.rmSync(SHOT_HOST, { force: true }));
    }
  });

// ---- 哨兵：禁止「点名了却整腿静默 skip」的假通过（形态同 seat-content-e2e） ----
const E2E_REQUESTED = UI_ENABLED || process.env.E2E_HTTP === '1';
test('哨兵：点名要跑时口令文件必须存在（禁止静默全 skip）', { timeout: 10_000 }, (t) => {
  if (!E2E_REQUESTED) { t.diagnostic('未点名 ⇒ 允许 skip（本地没有 dev 栈也能跑 npm test）'); return; }
  if (readScriptPassword().password === null) {
    assert.fail(`点名要跑却没找到口令文件（试过 ${PASSWORD_FILE_HINT}）：全腿静默 skip 会让 rc=0 与真跑同色（假通过）⇒ 判失败。`);
  }
});

test('哨兵 UI（总是跑）：点名 E2E_UI 却因环境缺项静默 skip ⇒ 判红（先分类再降级）', { timeout: 10_000 }, (t) => {
  if (!UI_ENABLED) { t.diagnostic('未点名 E2E_UI ⇒ 允许 UI 腿 skip'); return; }
  const avail = uiAvailability();
  const legs = [{ name: 'UI · 文件预览工作台', skipped: !!avail, reason: avail || '' }];
  const res = assertNamedLegsRan({ requested: UI_ENABLED, phase: 'ui', legs, soft: UI_SOFT });
  for (const d of res.downgraded) t.diagnostic(`已软降级（E2E_UI_SOFT=1 且环境级）：${d.name} ← ${d.reason}`);
  if (!res.ok) assert.fail(res.message);
});
