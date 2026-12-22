#!/usr/bin/env node
// @ts-check
// #1011: live-stack coverage for case-insensitive login/email uniqueness and lookups.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { credsFileCandidates } from './lib/dev-creds.mjs';
import { hostResolverRules, shouldSoftSkip, uiSoft } from './lib/e2e-ui-soft.mjs';
import { slotAcceptsType } from '../shared/llm-slots.js';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASE = (process.env.E2E_BASE || process.env.E2E_UI_BASE || '').replace(/\/$/, '');
const ORIGIN = BASE ? new URL(BASE).origin : '';
const ADMIN_LOGIN = process.env.ADMIN_LOGIN || 'admin';
const PASSWORD_FILE_CANDIDATES = (process.env.ADMIN_PASSWORD_FILE
  ? [process.env.ADMIN_PASSWORD_FILE]
  : credsFileCandidates('admin'))
  .map((file) => file.replace(/^~/, os.homedir()));
const PASSWORD_FILE_HINT = PASSWORD_FILE_CANDIDATES.join(' 或 ');
const UI_ENABLED = process.env.E2E_UI === '1';
// E2E_SHOT=<宿主机路径> ⇒ 浏览器腿把 PNG 回拷到该路径（只在真机跑时用；不进 CI，CI 无浏览器）。
// 严格真机验收的跑法：**设 `E2E_UI=1`，并且不要设 `E2E_UI_SOFT=1`**——后者会把「浏览器环境不齐」
// 降级成 skip（整条腿仍可 rc=0，但第 7 格根本没跑）。旧路径 `/api/login` 的 307 归应用层覆盖
//（`portal/test/http.test.js:804`），本腿只管管理台入口这一条路，不兼顾旧路径。
const SHOT_HOST = process.env.E2E_SHOT ? path.resolve(process.env.E2E_SHOT) : '';
const SHOT_REMOTE_BASE = `/tmp/login-case-e2e-shot-${process.pid}-${crypto.randomBytes(4).toString('hex')}.png`;
const UI_SOFT = uiSoft();
const PW_CONTAINER = process.env.PLAYWRIGHT_CONTAINER || 'erix_station_playwright';
const PW_MODULE = '/app/node_modules/playwright/index.mjs';
const { rules: HOST_RESOLVER_RULES, entries: HOST_ENTRIES, retired: HOST_MAP_RETIRED } =
  hostResolverRules();
const HOST_MAP = Object.fromEntries(HOST_ENTRIES.map(({ host, ip }) => [host, ip]));

function readAdminPassword() {
  const failures = [];
  for (const file of PASSWORD_FILE_CANDIDATES) {
    try {
      const password = fs.readFileSync(file, 'utf8').trim();
      if (password) return { password, reason: null };
      failures.push(`口令文件为空：${file}`);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        failures.push(`口令文件不可读：${file}（${String(error?.message || error).split('\n')[0]}）`);
      }
    }
  }
  return {
    password: null,
    reason: failures.length
      ? failures.join('；')
      : `未找到管理员口令文件（试过 ${PASSWORD_FILE_HINT}；可用 ADMIN_PASSWORD_FILE 指定）`,
  };
}

const ADMIN_CREDENTIAL = readAdminPassword();

function mappedHost(hostname) {
  return HOST_MAP[hostname] || hostname;
}

function httpRequest(url, { method = 'GET', body, cookies, timeoutMs = 20_000 } = {}) {
  const target = new URL(url);
  const secure = target.protocol === 'https:';
  const transport = secure ? https : http;
  const bodyText = body === undefined ? undefined : JSON.stringify(body);
  const headers = {
    Accept: 'application/json',
    ...(bodyText === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(method === 'GET' || method === 'HEAD' ? {} : { Origin: ORIGIN }),
    ...(cookies?.size ? { Cookie: [...cookies.values()].join('; ') } : {}),
    Host: target.host,
  };

  return new Promise((resolve, reject) => {
    const request = transport.request({
      hostname: mappedHost(target.hostname),
      port: target.port || (secure ? 443 : 80),
      path: target.pathname + target.search,
      method,
      headers,
      ...(secure ? { servername: target.hostname, rejectUnauthorized: false } : {}),
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode || 0,
        headers: response.headers,
        text: Buffer.concat(chunks).toString('utf8'),
        setCookies: Array.isArray(response.headers['set-cookie'])
          ? response.headers['set-cookie'].map((value) => String(value).split(';')[0]).filter(Boolean)
          : [],
      }));
      response.on('error', reject);
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`ETIMEDOUT ${timeoutMs}ms`)));
    request.on('error', reject);
    request.end(bodyText);
  });
}

async function requestJson(apiPath, { method = 'GET', body, cookies = new Map(), timeoutMs = 20_000 } = {}) {
  let target = new URL(apiPath, `${BASE}/`);
  const origin = target.origin;
  for (let redirects = 0; redirects <= 2; redirects += 1) {
    const response = await httpRequest(target.href, { method, body, cookies, timeoutMs });
    for (const value of response.setCookies) {
      const separator = value.indexOf('=');
      if (separator > 0) cookies.set(value.slice(0, separator), value);
    }
    if ((response.status === 307 || response.status === 308) && response.headers.location) {
      const redirected = new URL(String(response.headers.location), target);
      if (redirected.origin !== origin) {
        throw new Error(`拒绝跨 Origin 跟随重定向：${redirected.origin}`);
      }
      if (redirects === 2) throw new Error('API 重定向超过上限');
      target = redirected;
      continue;
    }
    let json = null;
    try {
      json = response.text ? JSON.parse(response.text) : null;
    } catch {
      // Status and error.code are the assertions; malformed response bodies stay null.
    }
    return { ...response, json, cookies };
  }
  throw new Error('API 重定向超过上限');
}

function errorCode(response) {
  return response?.json?.error?.code ?? null;
}

function statusMessage(response) {
  const code = errorCode(response);
  return `HTTP ${response?.status ?? 'no response'}${code ? ` error.code=${code}` : ''}`;
}

function matchingLogin(items, login) {
  const folded = login.toLowerCase();
  return items.filter((item) => typeof item?.login === 'string' && item.login.toLowerCase() === folded);
}

/**
 * 按 login 取用户行（issue #1213：`GET /api/admin/users` 是**页码式**分页——默认每页 10 条，
 * 且按 `created_at ASC` 排，**新建的用户在最后** ⇒ 直接 `items.find(login === …)` 会查不到）。
 *
 * 所以这里带 `q=<login>` 收窄，并按 `pagination.total_pages` 翻完（`q` 是大小写无关**子串**匹配，
 * 候选可能超过一页，比如 `eric` 也命中 `erica`），最后再按 login 精确过滤。
 */
async function fetchUsersByLogin(loginValue, cookies) {
  const rows = [];
  for (let page = 1; page <= 50; page += 1) {
    const query = new URLSearchParams({ q: loginValue, page: String(page), page_size: '100' });
    const response = await requestJson(`/api/admin/users?${query}`, { cookies });
    assert.equal(response.status, 200, `管理员用户列表不可用：${statusMessage(response)}`);
    assert.ok(Array.isArray(response.json?.items), 'GET /api/admin/users 未返回 items 列表');
    rows.push(...response.json.items);
    const totalPages = Number(response.json?.pagination?.total_pages ?? 0);
    if (!Number.isFinite(totalPages) || page >= totalPages) break;
  }
  return matchingLogin(rows, loginValue);
}

function shQuote(value) {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

let dockerMode = null;
function dockerProbe() {
  for (const mode of ['plain', 'sg']) {
    try {
      if (mode === 'plain') {
        execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, cwd: REPO_ROOT,
        });
      } else {
        execFileSync('sg', ['docker', '-c', 'docker version --format {{.Server.Version}}'], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, cwd: REPO_ROOT,
        });
      }
      dockerMode = mode;
      return null;
    } catch (error) {
      if (mode === 'sg') {
        return `docker 不可用（直连与 docker 组重跑都失败）：${String(error?.message || error).split('\n')[0]}`;
      }
    }
  }
  return 'docker 不可用';
}

function dockerRun(args, { timeout = 60_000 } = {}) {
  if (!dockerMode) throw new Error('docker 尚未探测');
  if (args.some((arg) => /[\r\n]/.test(arg))) throw new Error('docker 参数不许含换行');
  if (dockerMode === 'plain') {
    return execFileSync('docker', args, {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, cwd: REPO_ROOT,
    });
  }
  const command = ['docker', ...args].map(shQuote).join(' ');
  return execFileSync('sh', ['-c', `sg docker -c ${shQuote(command)}`], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, cwd: REPO_ROOT,
  });
}

function containerRunning(name) {
  try {
    const names = dockerRun(['ps', '--format', '{{.Names}}'], { timeout: 15_000 });
    return names.split('\n').some((line) => line.trim() === name);
  } catch {
    return false;
  }
}

function probeBrowser() {
  const dockerReason = dockerProbe();
  if (dockerReason) return dockerReason;
  if (!containerRunning(PW_CONTAINER)) return `Playwright 容器 ${PW_CONTAINER} 不在跑`;
  try {
    dockerRun(['exec', PW_CONTAINER, 'test', '-f', PW_MODULE], { timeout: 15_000 });
  } catch {
    return `Playwright 容器里没有 ${PW_MODULE}`;
  }
  return null;
}

const BROWSER_SCRIPT = String.raw`
import { readFileSync } from 'node:fs';
import { chromium } from '__PW_MODULE__';

const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const report = { fatal: null, rowText: null, confirmDisabledBefore: null, confirmationValue: null, confirmEnabledAfter: null };
let browser = null;
try {
  const args = ['--no-sandbox'];
  if (cfg.hostResolverRules) args.push('--host-resolver-rules=' + cfg.hostResolverRules);
  browser = await chromium.launch({ channel: 'chromium', args });
  const context = await browser.newContext({ locale: 'zh-CN', ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await page.goto(cfg.base + '/#/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#loginName, input[autocomplete="username"]', { timeout: 20000 });
  await page.fill('#loginName, input[autocomplete="username"]', cfg.adminLogin);
  await page.fill('#loginPass', cfg.adminPassword);
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => !location.hash.includes('/login'), null, { timeout: 20000 });
  await page.goto(cfg.base + '/#/admin/users', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('table[data-test="user-table"]', { timeout: 20000 });

  const rows = page.locator('[data-test="user-row"]').filter({ hasText: cfg.login });
  await rows.first().waitFor({ state: 'visible', timeout: 20000 });
  if (await rows.count() !== 1) throw new Error('测试用户行不是唯一一行');
  report.rowText = await rows.first().innerText();
  await rows.first().locator('[data-test="edit-user"]').click();
  await page.click('[data-test="edit-tab-danger"]');
  await page.click('[data-test="open-user-delete"]');
  await page.waitForSelector('[data-test="user-delete-modal"]', { timeout: 15000 });
  const confirm = page.locator('[data-test="confirm-user-delete"]');
  report.confirmDisabledBefore = await confirm.isDisabled();
  await page.fill('[data-test="delete-login-confirmation"]', cfg.upperLogin);
  report.confirmationValue = await page.inputValue('[data-test="delete-login-confirmation"]');
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-test="confirm-user-delete"]');
    return button && !button.disabled;
  }, null, { timeout: 10000 });
  report.confirmEnabledAfter = !(await confirm.isDisabled());
  // 证据产物（可选）：断言全过之后拍一张，喂给「看图」这一腿（playwright → 截图 → vision）。
  // 截图失败**不算产品红**：它是证据不是判据，拍不到就如实记 shotError。
  if (cfg.shotRemote) {
    try {
      await page.screenshot({ path: cfg.shotRemote });
      report.shot = cfg.shotRemote;
    } catch (shotError) {
      report.shotError = String(shotError && shotError.message || shotError).split('\n')[0].slice(0, 200);
    }
  }
} catch (error) {
  report.fatal = String(error && error.message || error).split('\n')[0].slice(0, 400);
} finally {
  if (browser) {
    try { await browser.close(); } catch {}
  }
}
process.stdout.write('\nREPORT:' + JSON.stringify(report) + '\n');
`;

test('login/email case-insensitive live-stack acceptance (#1011)', { timeout: 300_000 }, async (t) => {
  const unavailable = [];
  if (!BASE) unavailable.push('缺 E2E_BASE 或 E2E_UI_BASE（管理台入口必须由环境变量提供）');
  if (!ADMIN_CREDENTIAL.password) unavailable.push(ADMIN_CREDENTIAL.reason);
  if (unavailable.length) {
    const reason = unavailable.join('；');
    console.log(`[login-case-e2e] leg=HTTP SKIP：${reason}`);
    if (UI_ENABLED) assert.fail(`E2E_UI=1 点名要跑，但环境不齐：${reason}`);
    t.skip(reason);
    return;
  }
  if (HOST_MAP_RETIRED) assert.fail(HOST_MAP_RETIRED);

  const adminCookies = new Map();
  let login = null;
  let password = null;
  let email = null;
  let fdeName = null;
  let userCreated = false;
  try {
    let adminLoginResponse;
    try {
      adminLoginResponse = await requestJson('/api/auth/login', {
        method: 'POST',
        body: { login: ADMIN_LOGIN, password: ADMIN_CREDENTIAL.password },
        cookies: adminCookies,
      });
    } catch (error) {
      const reason = `管理台入口不可达：${String(error?.message || error).split('\n')[0]}`;
      console.log(`[login-case-e2e] leg=HTTP SKIP：${reason}`);
      if (UI_ENABLED) assert.fail(`E2E_UI=1 点名要跑，但${reason}`);
      t.skip(reason);
      return;
    }
    assert.equal(adminLoginResponse.status, 200, `管理员登录失败：${statusMessage(adminLoginResponse)}`);
    assert.equal(adminLoginResponse.json?.status, 'authenticated',
      `管理员登录未建立会话：${statusMessage(adminLoginResponse)}`);
    assert.ok(adminCookies.size > 0, '管理员登录成功响应没有会话 cookie');

    // 列表已分页（#1213）⇒ 只有存量 `eric` 需要判存在，按 login 查（不再拉全量第一页）。
    const existingUsers = await fetchUsersByLogin('eric', adminCookies);

    // #1213：`/api/admin/git-hosts` 已改页码式；建号下拉/脚本找启用 host 走最小全量读面 `/options`。
    const gitHostsResponse = await requestJson('/api/admin/git-hosts/options', { cookies: adminCookies });
    assert.equal(gitHostsResponse.status, 200, `Git host 目录不可用：${statusMessage(gitHostsResponse)}`);
    const gitHost = gitHostsResponse.json?.items?.find((item) => item.enabled === true && item.provider !== 'azure');
    assert.ok(gitHost, '没有可用于开户的启用 Git host，无法构造合法的 POST /api/admin/users');

    const providersResponse = await requestJson('/api/admin/llm/providers', { cookies: adminCookies });
    assert.equal(providersResponse.status, 200, `LiteLLM provider 目录不可用：${statusMessage(providersResponse)}`);
    // 主模型候选的判据与产品侧同一条，且**调用的是同一个单源的谓词**（`portal/shared/llm-slots.js`，#1091；
    // 口径来自 #1048/PR #1040）：对话类 = text 或 vision（后者是能看图的对话模型），再加 tool_calling。
    // #1174：候选判据与产品侧（`toModel().available`）对齐——四价不全的模型后端绑定时会拒，
    // 这里若把它选上，开户就直接 400。用 `!== false` 兼容尚未下发该字段的旧后端。
    const provider = providersResponse.json?.items?.find((item) =>
      item.models?.some((model) => model.enabled === true && model.available !== false
        && slotAcceptsType('main', model.type) && model.tool_calling === true));
    const model = provider?.models?.find((item) =>
      item.enabled === true && item.available !== false
      && slotAcceptsType('main', item.type) && item.tool_calling === true);
    assert.ok(provider && model, '没有启用的对话类（text/vision）tool-calling 模型，无法构造合法的开户请求');

    const suffix = crypto.randomBytes(6).toString('hex');
    login = `Case${suffix}`;
    password = crypto.randomBytes(18).toString('base64url');
    email = `Case.${suffix}@Example.invalid`;
    fdeName = `login-case-${suffix}`;
    const newUserPayload = (overrides = {}) => ({
      login,
      display_name: login,
      password,
      email,
      fde_name: fdeName,
      git_host_id: gitHost.id,
      llm: {
        provider_id: provider.id,
        main_model_id: model.id,
        embedding_model_id: null,
        vision_model_id: null,
      },
      ...overrides,
    });

    const createResponse = await requestJson('/api/admin/users', {
      method: 'POST',
      body: newUserPayload(),
      cookies: adminCookies,
    });
    userCreated = createResponse.status === 201;
    await t.test('1. admin 创建混合大小写 login 并原样回读', () => {
      assert.equal(createResponse.status, 201, `创建用户失败：${statusMessage(createResponse)}`);
      assert.equal(createResponse.json?.user?.login, login,
        `建号响应 login 必须逐字保留提交值 ${login}`);
    });
    if (!userCreated) return;

    await t.test('2. 全小写与全大写 login 都能用正确口令登录并取得会话', async () => {
      for (const variant of [login.toLowerCase(), login.toUpperCase()]) {
        const userCookies = new Map();
        // 路径必须是 `/api/auth/login`。旧路径 `/api/login` 在**管理台入口**上没路由：
        // 那条入口的允许面由 `portal/src/routes.js:343` 生成（`admin-auth` = `/api/auth` | `/api/me`
        // | `/api/site`，另有 `admin-api` = `/api/admin`），旧路径那道 307 门只挂在用户面入口上
        // ⇒ 在管理台入口打 `/api/login` 实测是 Traefik **404**（不是应用的 307）。
        // 同一机制的先例写在 `routes.js:340-342`：「A1 真机矩阵里 `/api/sessions` 在管理台入口 404
        // 就是这个机制」。（注：`deploy/traefik/dynamic/routes.yml` 是**运行时生成物**，不在仓库里，
        // 要改允许面得改 `routes.js`，别去改那个文件。）
        const response = await requestJson('/api/auth/login', {
          method: 'POST',
          body: { login: variant, password },
          cookies: userCookies,
        });
        assert.ok(response.status >= 200 && response.status < 300,
          `${variant} 登录应为 2xx，实测 ${statusMessage(response)}`);
        assert.ok(userCookies.size > 0, `${variant} 登录未下发会话 cookie`);
        const sessionResponse = await requestJson('/api/me', { cookies: userCookies });
        assert.equal(sessionResponse.status, 200,
          `${variant} 登录响应的 cookie 未建立可用会话：${statusMessage(sessionResponse)}`);
      }
    });

    await t.test('3. 小写 login 配错口令仍返回 401', async () => {
      const response = await requestJson('/api/auth/login', {
        method: 'POST',
        body: { login: login.toLowerCase(), password: `${password}-wrong` },
        cookies: new Map(),
      });
      assert.equal(response.status, 401, `错误口令应返回 401，实测 ${statusMessage(response)}`);
    });

    await t.test('4a. 大写重复 login 返回 login_conflict', async () => {
      const response = await requestJson('/api/admin/users', {
        method: 'POST',
        body: newUserPayload({
          login: login.toUpperCase(),
          display_name: login.toUpperCase(),
          email: `Unique.${suffix}@Example.invalid`,
          fde_name: `login-case-dupe-${suffix}`,
        }),
        cookies: adminCookies,
      });
      assert.equal(response.status, 409, `大小写变体重复 login 应返回 409，实测 ${statusMessage(response)}`);
      assert.equal(errorCode(response), 'login_conflict', '重复 login 的 error.code 必须为 login_conflict');
    });

    await t.test('4b. 大写重复 email 返回 email_conflict', async () => {
      const response = await requestJson('/api/admin/users', {
        method: 'POST',
        body: newUserPayload({
          login: `CaseEmail${suffix}`,
          display_name: `CaseEmail${suffix}`,
          email: email.toUpperCase(),
          fde_name: `login-case-email-${suffix}`,
        }),
        cookies: adminCookies,
      });
      assert.equal(response.status, 409, `大小写变体重复 email 应返回 409，实测 ${statusMessage(response)}`);
      assert.equal(errorCode(response), 'email_conflict', '重复 email 的 error.code 必须为 email_conflict');
    });

    const ericExists = matchingLogin(existingUsers, 'eric').length > 0;
    await t.test('5. EriC 与存量 eric 冲突', async (caseTest) => {
      if (!ericExists) {
        const reason = '存量用户列表中没有 eric，无法验证迁移前账号的大小写冲突';
        console.log(`[login-case-e2e] SKIP 5：${reason}`);
        caseTest.skip(reason);
        return;
      }
      const response = await requestJson('/api/admin/users', {
        method: 'POST',
        body: newUserPayload({
          login: 'EriC',
          display_name: 'EriC',
          email: `Legacy.${suffix}@Example.invalid`,
          fde_name: `login-case-eric-${suffix}`,
        }),
        cookies: adminCookies,
      });
      assert.equal(response.status, 409, `存量 eric 的 EriC 变体应返回 409，实测 ${statusMessage(response)}`);
      assert.equal(errorCode(response), 'login_conflict', 'EriC 与存量 eric 冲突码必须为 login_conflict');
    });

    await t.test('6. actor=ERIC 查询回显存量 actor 原样 eric', async (caseTest) => {
      if (!ericExists) {
        const reason = '存量用户列表中没有 eric，因此没有可验证其审计 actor 大小写的账号';
        console.log(`[login-case-e2e] SKIP 6：${reason}`);
        caseTest.skip(reason);
        return;
      }
      const baseline = await requestJson('/api/admin/audit?actor=eric', { cookies: adminCookies });
      assert.equal(baseline.status, 200, `actor=eric 基线查询失败：${statusMessage(baseline)}`);
      assert.ok(Array.isArray(baseline.json?.items), 'actor=eric 未返回 items 列表');
      if (baseline.json.items.length === 0) {
        const reason = 'actor=eric 没有审计条目，无法验证大小写变体查询';
        console.log(`[login-case-e2e] SKIP 6：${reason}`);
        caseTest.skip(reason);
        return;
      }
      const response = await requestJson('/api/admin/audit?actor=ERIC', { cookies: adminCookies });
      assert.equal(response.status, 200, `actor=ERIC 查询失败：${statusMessage(response)}`);
      assert.ok(Array.isArray(response.json?.items), 'actor=ERIC 未返回 items 列表');
      assert.ok(response.json.items.length > 0,
        'actor=eric 有审计条目但 actor=ERIC 没有返回结果');
      assert.ok(response.json.items.every((item) => item.actor === 'eric'),
        `actor=ERIC 应回显库中原样 eric，实测 ${JSON.stringify(response.json.items.map((item) => item.actor))}`);
    });

    await t.test('7. Playwright 用户行保留 login 原样且大写确认可启用删除按钮', async (uiTest) => {
      if (!UI_ENABLED) {
        const reason = '浏览器腿需显式设 E2E_UI=1 才运行';
        console.log(`[login-case-e2e] leg=UI SKIP：${reason}`);
        uiTest.skip(reason);
        return;
      }
      const reason = probeBrowser();
      if (reason) {
        if (shouldSoftSkip({ soft: UI_SOFT, phase: 'probe', message: reason })) {
          console.log(`[login-case-e2e] leg=UI SKIP（E2E_UI_SOFT=1）：${reason}`);
          uiTest.skip(reason);
          return;
        }
        assert.fail(`E2E_UI=1 点名要跑，但浏览器腿环境不齐：${reason}`);
      }

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-case-e2e-'));
      const remoteBase = `/tmp/login-case-e2e-${process.pid}-${crypto.randomBytes(5).toString('hex')}`;
      const scriptHost = path.join(tempDir, 'browser.mjs');
      const configHost = path.join(tempDir, 'config.json');
      const scriptRemote = `${remoteBase}.mjs`;
      const configRemote = `${remoteBase}.json`;
      const config = {
        base: BASE,
        adminLogin: ADMIN_LOGIN,
        adminPassword: ADMIN_CREDENTIAL.password,
        login,
        upperLogin: login.toUpperCase(),
        hostResolverRules: HOST_RESOLVER_RULES,
        ...(SHOT_HOST ? { shotRemote: SHOT_REMOTE_BASE } : {}),
      };
      let cleanupError = null;
      try {
        fs.writeFileSync(scriptHost, BROWSER_SCRIPT.replace('__PW_MODULE__', PW_MODULE), { mode: 0o600 });
        fs.writeFileSync(configHost, JSON.stringify(config), { mode: 0o600 });
        dockerRun(['cp', scriptHost, `${PW_CONTAINER}:${scriptRemote}`]);
        dockerRun(['cp', configHost, `${PW_CONTAINER}:${configRemote}`]);
        const output = dockerRun(
          ['exec', PW_CONTAINER, 'node', scriptRemote, configRemote],
          { timeout: 120_000 },
        );
        const reportMatch = output.match(/REPORT:(\{.*\})/);
        assert.ok(reportMatch, 'Playwright 浏览器脚本没有返回 DOM 报告');
        const report = JSON.parse(reportMatch[1]);
        assert.equal(report.fatal, null, `Playwright 页面操作失败：${report.fatal}`);
        assert.equal(typeof report.rowText, 'string', '用户列表没有读到测试用户行文本');
        assert.ok(report.rowText.includes(login),
          `用户列表行没有原样显示 ${login}：${report.rowText}`);
        assert.equal(report.confirmDisabledBefore, true, '确认框未输入时删除按钮应禁用');
        assert.equal(report.confirmationValue, login.toUpperCase(), '确认框应逐字填入全大写 login');
        assert.equal(report.confirmEnabledAfter, true, '输入全大写 login 后确认删除按钮应可用');
        if (SHOT_HOST) {
          assert.equal(report.shotError, undefined, `浏览器没拍出截图：${report.shotError}`);
          dockerRun(['cp', `${PW_CONTAINER}:${SHOT_REMOTE_BASE}`, SHOT_HOST], { timeout: 30_000 });
          const buf = fs.readFileSync(SHOT_HOST);
          // 这是**证据交付**判据，不是产品判据：断「拿到了一张 PNG」，不拿字节数当门槛
          //（压缩尺寸随内容与视口变，拿 20KB 当闸会造成「功能绿、证据红」的假红）。
          const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
          assert.ok(buf.subarray(0, 8).equals(PNG_SIGNATURE),
            `回拷的文件不是 PNG（前 8 字节 ${buf.subarray(0, 8).toString('hex')}）：${SHOT_HOST}`);
          console.log(`[login-case-e2e] 证据截图：${SHOT_HOST}（${buf.length} 字节）`);
        }
      } finally {
        try {
          dockerRun(['exec', PW_CONTAINER, 'rm', '-f', scriptRemote, configRemote, SHOT_REMOTE_BASE], { timeout: 15_000 });
        } catch (error) {
          cleanupError = error;
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
        if (cleanupError) {
          assert.fail(`无法清理 Playwright 容器内临时脚本/口令配置：${String(cleanupError?.message || cleanupError).split('\n')[0]}`);
        }
      }
    });
  } finally {
    if (login && adminCookies.size > 0) {
      await t.test('8. 删除本次创建的用户（软停用）并回读确认 status=disabled 且 login 仍原样', async (cleanupTest) => {
        const beforeDeleteItems = await fetchUsersByLogin(login, adminCookies);
        const matches = matchingLogin(beforeDeleteItems, login);
        if (matches.length === 0 && !userCreated) {
          const reason = '本次创建请求未返回 201，列表中也没有本测试账号，无需删除';
          console.log(`[login-case-e2e] SKIP 8：${reason}`);
          cleanupTest.skip(reason);
          return;
        }
        assert.ok(matches.length <= 1, `测试账号在列表中出现多次：${login}`);
        if (matches.length === 1) {
          const deleted = await requestJson(`/api/admin/users/${encodeURIComponent(matches[0].id)}`, {
            method: 'DELETE',
            cookies: adminCookies,
          });
          // 返回码不是「两个都行」：`http.js:2517-2519` 的契约是**排了下线才 202**，
          // 没排就 204。本腿建的号带 onboarding 行 ⇒ 按契约必须 202 + 带 offboarding 回执；
          // 收 204 会把「只停用、没排下线」这一回归放过去（资源留在原地，腿照样绿）。
          // 首步与状态是真机实测值：`{"state":"pending","step":"disable-user"}`。
          assert.equal(deleted.status, 202,
            `测试账号带 onboarding 资源，删除必须排下线并返 202（返 204 = 没排下线）：${statusMessage(deleted)}`);
          assert.equal(deleted.json?.offboarding?.state, 'pending',
            `下线任务没排队（缺 offboarding.state=pending）：${JSON.stringify(deleted.json)}`);
          assert.equal(deleted.json?.offboarding?.step, 'disable-user',
            `下线任务首步不是 disable-user：${JSON.stringify(deleted.json?.offboarding)}`);
        }
        const afterDeleteItems = await fetchUsersByLogin(login, adminCookies);
        // 契约（**现验**于 `portal/src/admin.js:958` 与 `listUsers` 的 SQL：无 status 过滤）：
        // `DELETE /api/admin/users/:id` 是**软停用 + 排下线**（返 202 带 `offboarding`，实测
        // `{state:'pending',step:'disable-user'}`），行照旧在列表里。上一版这里断「列表里已无该
        // login」= 断了一个产品从未承诺的事，会让本腿永久红在错的地方。
        // 现在断真实契约：行在、`status=disabled`，且 `login` 仍是提交时的原样大小写
        //（「原样存」不因停用而变 —— 顺带再证一次 #1011 的存储语义）。
        const rows = matchingLogin(afterDeleteItems, login);
        assert.equal(rows.length, 1, `软停用后该 login 应仍在列表里（实测契约），实际 ${rows.length} 行`);
        assert.equal(rows[0]?.status, 'disabled',
          `软停用没把 status 置成 disabled，实际 ${JSON.stringify(rows[0]?.status)}`);
        assert.equal(rows[0]?.login, login,
          `停用行的 login 应仍是原样大小写，实际 ${JSON.stringify(rows[0]?.login)}`);
        console.log(`[login-case-e2e] 收尾：本腿在库里留一条 disabled 的 ${login}（与存量 e2e 号同类，软停用不摸行）`);
      });
    }
  }
});
