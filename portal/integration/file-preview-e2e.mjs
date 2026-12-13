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
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { credsFileCandidates, defaultScriptLogin } from './lib/dev-creds.mjs';
import { shouldSoftSkip, uiSoft, assertNamedLegsRan, hostResolverRules } from './lib/e2e-ui-soft.mjs';

// ---- 坐标（活栈实例；缺省值形态与既有活栈脚本一致） ----
const PORTAL_URL = (process.env.PORTAL_URL
  || `http://127.0.0.1:${process.env.PORTAL_HOST_PORT || '18080'}`).replace(/\/$/, '');
// portal 直读宿主机上「用户空间根」的同路径 bind mount（宿主写 = 容器读）。可用 env 覆盖。
const USERSPACE_ROOT = process.env.E2E_USERSPACE_ROOT || '/srv/erix/users';
const LOGIN = process.env.E2E_FDE_LOGIN || defaultScriptLogin();
const UI_SOFT = uiSoft();
const PW_CONTAINER = process.env.PLAYWRIGHT_CONTAINER || 'erix_station_playwright';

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
  try {
    fs.writeFileSync(path.join(projectDir, 'probe.ts'), TS_CONTENT, 'utf8');
    fs.writeFileSync(path.join(projectDir, 'probe.png'), PNG_BYTES);
    fs.writeFileSync(path.join(projectDir, 'probe.pdf'), PDF_BYTES);
    fs.writeFileSync(path.join(projectDir, 'probe-nul.txt'), NUL_CONTENT, 'utf8');
    fs.writeFileSync(path.join(projectDir, 'probe-big.txt'), Buffer.alloc(BIG_SIZE, 0x61)); // 'a' * (2MB+4KB)
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true }); // 目录级 .git，触发预览 .git 牢笼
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
  if (scaffold && scaffold.projectDir) {
    try {
      fs.rmSync(scaffold.projectDir, { recursive: true, force: true });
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
