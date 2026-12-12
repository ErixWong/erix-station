#!/usr/bin/env node
// @ts-check
// issue #1034 真 e2e：自助重设口令全链路（忘记口令 → 真收信 → 读码 → 重设 → 新口令能登 → 旧会话全死）。
//
// —— 覆盖 ——
//   ① 主链路：request→200 code_sent→假 SMTP sink 真收到信→正则抠 6 位码→verify→200 ok；
//   ② 新口令能登（该账号未开二因素 ⇒ 口令直通发会话 cookie，且 must_change_password 刻意被置 false
//      ⇒ 断言响应 password_change_required===false）；
//   ③ 旧口令登不上（401）；④ 重设前种的旧会话在重设后 GET /api/me ⇒ 401（全量吊销 login_sessions）；
//   ⑤ 防枚举·响应同形：假 login 的 request 也 200、响应体 JSON.stringify 与真账号那次逐字节相等、不新增信；
//   ⑥ 防枚举·停用账号 / ⑦ 无邮箱：同样 200 同形、不发信；
//   ⑧ verify 失败同形：码错 / login 不存在 / 码过期 / 尝试用尽 ⇒ 四条 {status,body} 全相等且 401 password_reset_code_invalid；
//   ⑨ 单次消费：同一正确码第二次 401；
//   ⑩ 邮件语言以「账号 locale」为权威（zh 账号收到中文、en 账号收到英文），两次请求故意带**相反**的语言线索
//      （一次 Accept-Language: en、一次 Accept-Language: zh-CN）证明是账号语言赢、不是请求语言赢；
//   ⑪ 口令强度：verify 传空 / 超长口令 ⇒ 400 validation_failed 且 details.field==='new_password'，且失败路径不消费码
//      （随后用同一正确码仍能 verify 成功）。
//
// —— 不覆盖 ——
//   * 不发 HTTP 层的限流正例（429）：本 e2e 用 compose env 把发送冷却/日限放宽到不咬（见下「隔离 env」），
//     限流本身的判定归单测（portal/test 的 rate-limit / password-reset 用例）；
//   * TOTP / 邮件二因素登录链：造的用户 totp_secret=NULL、email_2fa_enabled 缺省 false ⇒ 口令直通，不触发；
//   * FDE / LiteLLM 路由 / 预览票据：与口令重设无关，本腿只起栈、不 provision。
//
// —— 运行 ——
//   npm run test:integration:pwreset（node --test portal/integration/password-reset-e2e.mjs）
//   ⚠ 必须带**隔离 env**（与 wp3a/wp3b/wp5/wp6 同一套，判据集中在 lib/isolated-env.mjs；缺 env 直接硬失败）。
//
// —— 隔离 env 清单（本腿额外用到 SMTP_SINK_PORT；其余与 wp 系列同）——
//   STATION_STACK_ID=pwreset-e2e COMPOSE_PROJECT_NAME=pwreset-e2e
//   STATION_DB_DIR=/tmp/station-db-pwreset-e2e（必须在 tmp 下且不存在）
//   STATION_DB_NAME/STATION_PORTAL_NAME/STATION_LITELLM_NAME/STATION_DOCKER_PROXY_NAME/STATION_EDGE_NAME
//     = station-*-pwreset-e2e
//   PORTAL_HOST_PORT=18081 TRAEFIK_WEB_PORT=8091 TRAEFIK_WEBSECURE_PORT=8444 LITELLM_HOST_PORT=4101
//   BACKEND_SUBNET=<非 172.32.0.0/24>（共享栈占用段） FDE_POOL=large（FDE_IPAM_POOLS / FDE_IPAM_POOL_LARGE
//     由 applyStackIpamPoolEnv(栈 id) 派生） STATION_PORTAL_IMAGE/STATION_DOCKER_PROXY_IMAGE/FDE_IMAGE=…
//   SMTP_SINK_PORT=2526（宿主假 SMTP sink 监听口；portal 容器经后端网络网关 IP 回连宿主）
//   ⚠ 冷却/日限放宽：compose up 传 EMAIL_CODE_RESEND_COOLDOWN_SECONDS=0 / EMAIL_CODE_MAX_RESENDS=10000，
//     否则同 IP 第 2 次 request 就被生产默认冷却（60s/daily 3）判 429（键含 pwreset-ip:<ip>）。
//
// —— 本机 quirk ——
//   docker 命令的包装口径与 wp3a 同源（那个包装本身在冷层文档里，本文件只引用不复制命令字面量——
//   本仓禁带本机/内网坐标，`npm run check:doc-portable` 会拦）；DB 直连走 `docker exec psql`。
//   假 SMTP sink 用 node:net 手写在**宿主**上（本仓无现成 sink，不引第三方依赖）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword, hashToken } from '../src/auth.js';
import {
  assertHostPortsAvailable, applyStackIpamPoolEnv, assertIsolatedEnvironment, createDbDirCleaner,
  writeTraefikStatic, writeDynamicStub, deriveIsolationComposeEnv, memoizeOnce,
} from './lib/isolated-env.mjs';
import { COMPOSE_ENV_FILE, assertComposeEnvFile } from './lib/e2e-preflight.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// compose 固定带 --env-file deploy/.env（#495：该文件不入 git ⇒ 模块加载期先预检，避免整轮构建后才报缺文件）。
assertComposeEnvFile({ envFile: COMPOSE_ENV_FILE, cwd: REPO_ROOT, label: 'pwreset-e2e' });
// 两腿 IPAM 段一次派生（放行面 + portal 分配段同源于栈 id；显式传入优先）。
applyStackIpamPoolEnv(process.env);

const COMPOSE = 'docker compose -p "${COMPOSE_PROJECT_NAME:?COMPOSE_PROJECT_NAME required for isolated e2e}" --profile litellm --env-file deploy/.env -f deploy/docker-compose.yml';

// ---- 隔离坐标（缺省值 = 共享栈现状，仅为可读；护栏强制显式传非共享值）----
const STACK_ID = process.env.STATION_STACK_ID || 'station';
const PORTAL_HOST_PORT = process.env.PORTAL_HOST_PORT || '18080';
const PORTAL = `http://127.0.0.1:${PORTAL_HOST_PORT}`;
const TRAEFIK_WEB_PORT = process.env.TRAEFIK_WEB_PORT || '8090';
const TRAEFIK_WEBSECURE_PORT = process.env.TRAEFIK_WEBSECURE_PORT || '8443';
const LITELLM_HOST_PORT = process.env.LITELLM_HOST_PORT || '4100';
const SMTP_SINK_PORT = process.env.SMTP_SINK_PORT || '2526';
const STATION_DB_NAME = process.env.STATION_DB_NAME || 'station-db';
const STATION_PORTAL_NAME = process.env.STATION_PORTAL_NAME || 'station-portal';
const STATION_LITELLM_NAME = process.env.STATION_LITELLM_NAME || 'station-litellm';
// compose 顶层 `networks: backend` 无 external name ⇒ 实际名 = `<project>_backend`（不是共享栈的 station_backend）。
const BACKEND_NETWORK = `${process.env.COMPOSE_PROJECT_NAME || 'station'}_backend`;

// ---- docker / compose / psql 包装（照抄 wp3a 骨架）----
function docker(args) {
  return execSync(`sg docker -c ${JSON.stringify(`docker ${args}`)}`, { encoding: 'utf8', stdio: 'pipe', cwd: REPO_ROOT });
}
function dockerStdin(args, input) {
  return execSync(`sg docker -c ${JSON.stringify(`docker ${args}`)}`, {
    encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], cwd: REPO_ROOT,
  });
}
const { removeDbDir } = createDbDirCleaner({ docker });

// 无 FDE：ownFdeNetwork 只是「从 IPAM 保留段扫描里排除」用的名字（本腿不建该网络），传一个不存在的名即可。
const isolationComposeEnv = memoizeOnce(() => (process.env.IPAM_RESERVED_SUBNETS
  ? {}
  : deriveIsolationComposeEnv({ docker, ownFdeNetwork: `fde-nonexistent-${STACK_ID}` })));

function stackPaths() {
  const p = {
    ERIX_USERSPACE_ROOT_HOST: S.userspaceRoot,
    TRAEFIK_DYNAMIC_DIR_HOST: S.dynamicRoot,
    TRAEFIK_STATIC_HOST: S.staticFile,
  };
  return Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined && v !== null));
}
function compose(args, env = {}) {
  return execSync(`sg docker -c ${JSON.stringify(`${COMPOSE} ${args}`)}`, {
    encoding: 'utf8', stdio: 'pipe', cwd: REPO_ROOT,
    env: { ...process.env, ...isolationComposeEnv(), ...stackPaths(), ...env },
  });
}
function psql(query) {
  return docker(`exec -i ${STATION_DB_NAME} psql -U station -d station -tAc ${JSON.stringify(query)}`).trim();
}
function psqlStdin(sql) {
  dockerStdin(`exec -i ${STATION_DB_NAME} psql -U station -d station -v ON_ERROR_STOP=1`, sql);
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function safe(fn) { try { return fn(); } catch { return null; } }
async function waitFor(fn, { timeoutMs = 120000, intervalMs = 500, label = 'condition' } = {}) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

// ---- 假 SMTP sink（node:net，宿主监听）----
// 只懂 EHLO/HELO、MAIL FROM、RCPT TO、DATA（读到单独的 `.` 行为止）、QUIT；每封 push {to,from,data}。
// 绑 0.0.0.0；portal 在容器里经后端网络网关 IP 回连宿主。不advertise STARTTLS/AUTH ⇒ nodemailer 走明文、无认证。
function createSmtpSink(port) {
  const mails = [];
  const server = net.createServer((sock) => {
    const state = { to: null, from: null, data: null, collecting: false };
    let buf = '';
    sock.setEncoding('utf8');
    const send = (line) => sock.write(`${line}\r\n`);
    sock.on('error', () => safe(() => sock.destroy()));
    // 标准 SMTP 服会在连接建立时主动发一行 `220 <domain> Service ready` 横幅；nodemailer 连上后先等这行，
    // 收不到就报 "Greeting never received" 超时。必须在收到任何命令之前先吐这行。
    send('220 pwreset-e2e sink ESMTP ready');
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        let line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (state.collecting) {
          if (line === '.') {
            state.collecting = false;
            mails.push({ to: state.to, from: state.from, data: state.data });
            state.data = null;
            send('250 Ok: queued');
          } else {
            // dot-stuffing：以 `..` 开头的线还原成 `.`（RFC 5321）。
            state.data += (line.startsWith('..') ? line.slice(1) : line) + '\r\n';
          }
          continue;
        }
        const verb = line.split(' ')[0].toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') send('250 pwreset-e2e sink Hello');
        else if (verb === 'MAIL') { state.from = line; send('250 Ok'); }
        else if (verb === 'RCPT') { state.to = line; send('250 Ok'); }
        else if (verb === 'DATA') { state.data = ''; state.collecting = true; send('354 End data with <CR><LF>.<CR><LF>'); }
        else if (verb === 'RSET') { state.to = null; state.from = null; send('250 Ok'); }
        else if (verb === 'NOOP') send('250 Ok');
        else if (verb === 'QUIT') { send('221 Bye'); safe(() => sock.end()); }
        else send('250 Ok');
      }
    });
  });
  let actualPort = port;
  const listen = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(port), '0.0.0.0', () => { actualPort = server.address().port; resolve(); });
  });
  return {
    listen,
    get port() { return actualPort; },
    get mails() { return mails; },
    get count() { return mails.length; },
    mailsTo(email) { return mails.filter((m) => m.to && m.to.toLowerCase().includes(email.toLowerCase())); },
    async waitForMail({ timeoutMs = 20000 } = {}) {
      await waitFor(() => (mails.length > 0 ? mails[mails.length - 1] : null),
        { timeoutMs, label: 'smtp sink 收到至少 1 封信' });
    },
    async close() { await new Promise((r) => { try { server.closeAllConnections?.(); } catch {} server.close(() => r()); }); },
  };
}

// ---- HTTP：直连 portal（无 Origin/Sec-Fetch-Site ⇒ CSRF no_evidence 放行）----
async function postJson(apiPath, body, { headers = {} } = {}) {
  const res = await fetch(`${PORTAL}${apiPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie()
    : (Array.isArray(res.headers.get('set-cookie')) ? res.headers.get('set-cookie') : []);
  return { status: res.status, text, json, setCookies };
}
async function getRaw(apiPath, { headers = {} } = {}) {
  const res = await fetch(`${PORTAL}${apiPath}`, { method: 'GET', headers });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, text, json };
}
// 每个 request/verify 带唯一 X-Forwarded-For（直连 portal 容器，socket 源 IP=后端网关=受信代理 ⇒ clientIp 取 XFF）；
// 冷却/日限已由 compose env 放宽，XFF 只是双保险，让 pwreset-ip 键天然不撞。
let xffSeq = 0;
function nextXff() { xffSeq += 1; return `203.0.113.${(xffSeq % 250) + 1}`; }

// ---- 造数据坐标 ----
const USERS = {
  A: { login: 'pwreset-zh', email: 'pwreset-zh@example.test', locale: 'zh-CN', oldPw: 'old-pass-A-12345', newPw: 'new-pass-A-99999' },
  B: { login: 'pwreset-en', email: 'pwreset-en@example.test', locale: 'en', oldPw: 'old-pass-B-12345' },
  C: { login: 'pwreset-disabled', email: 'pwreset-disabled@example.test', locale: 'en', oldPw: 'old-pass-C-12345', status: 'disabled' },
  D: { login: 'pwreset-noemail', email: null, locale: 'en', oldPw: 'old-pass-D-12345' },
  E: { login: 'pwreset-exp', email: 'pwreset-exp@example.test', locale: 'en', oldPw: 'old-pass-E-12345' },
  F: { login: 'pwreset-att', email: 'pwreset-att@example.test', locale: 'en', oldPw: 'old-pass-F-12345' },
  G: { login: 'pwreset-wrong', email: 'pwreset-wrong@example.test', locale: 'en', oldPw: 'old-pass-G-12345' },
  H: { login: 'pwreset-onc', email: 'pwreset-onc@example.test', locale: 'en', oldPw: 'old-pass-H-12345' },
  I: { login: 'pwreset-str', email: 'pwreset-str@example.test', locale: 'en', oldPw: 'old-pass-I-12345' },
};
// 重设前给 A 种的旧会话（token 明文固定串，cookie 名从真实 login Set-Cookie 里取）。
const OLD_TOKEN_A = 'e2e-fixed-old-session-token-A';
const S = {
  userspaceRoot: null, dynamicRoot: null, staticRoot: null, staticFile: null,
  cookieName: null, oldSessionCookie: null, gatewayIp: null,
  referenceBody: null, mainCode: null,
  hash: {}, // login -> {passwordHash}
};

// ---- 断言小工具 ----
function assertCodeSent(res, label) {
  assert.equal(res.status, 200, `${label}: 期望 200，实得 ${res.status} body=${res.text}`);
  assert.equal(JSON.stringify(res.json), '{"status":"code_sent"}', `${label}: 响应体应恒为 {"status":"code_sent"}，实得 ${res.text}`);
}
function extractCode(data) {
  const m = String(data).match(/(?<!\d)(\d{6})(?!\d)/);
  assert.ok(m, `未从邮件正文里抠出 6 位码：\n${data}`);
  return m[1];
}
// 邮件正文可能被 nodemailer 编成 base64 / quoted-printable（中文正文会走 base64）。
// 把 DATA 拆成头/体并按 CTE 字节级解码回 UTF-8 文本（语言判定与抠码都要作用在解码后的正文上）。
function decodeMailBody(data) {
  const raw = String(data).replace(/\r\n/g, '\n');
  const sep = raw.indexOf('\n\n');
  const head = sep >= 0 ? raw.slice(0, sep) : '';
  const body = sep >= 0 ? raw.slice(sep + 2) : raw;
  const cte = (head.match(/content-transfer-encoding:\s*([^\s;]+)/i) || [])[1];
  if (cte && cte.toLowerCase() === 'base64') {
    return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  }
  if (cte && cte.toLowerCase() === 'quoted-printable') {
    const bytes = [];
    const soft = body.replace(/=\n/g, '');
    for (let i = 0; i < soft.length; i += 1) {
      if (soft[i] === '=' && /[0-9A-Fa-f]{2}/.test(soft.slice(i + 1, i + 3))) {
        bytes.push(parseInt(soft.slice(i + 1, i + 3), 16)); i += 2;
      } else bytes.push(soft.charCodeAt(i));
    }
    return Buffer.from(bytes).toString('utf8');
  }
  return body;
}
// 取一封已落 sink 的信的「可读正文」（解码 base64/QP）。
function mailText(mail) { return decodeMailBody(mail ? mail.data : ''); }

test('issue #1034 自助重设口令全链路（隔离栈真 e2e）', { timeout: 18 * 60 * 1000 }, async (t) => {
  // ---- 隔离护栏 + 端口可用性 ----
  assertIsolatedEnvironment({ env: process.env, litellm: true, fdeNames: [] });
  await assertHostPortsAvailable([PORTAL_HOST_PORT, TRAEFIK_WEB_PORT, TRAEFIK_WEBSECURE_PORT, LITELLM_HOST_PORT, SMTP_SINK_PORT]);

  // ---- 资源生命周期：cleanup 提到「第一个资源创建」之前，并用 try/finally 覆盖整段 setup（#7）----
  //   旧写法只在 t.after 里清理；mkdtemp / writeTraefikStatic / createSmtpSink 一旦在 t.after 注册之前抛错，
  //   临时目录 / sink 监听 / 容器就漏（t.after 根本没挂上）。现在从建目录那刻起就落在 try 内，finally 必清。
  // 评审返修（#1042 复审 nit）：**不靠 `stackUp` 决定要不要 down**。`compose up` 可能「容器已起来一半
  //   但命令最终失败」——那时 `stackUp` 还是 false，而残留的容器/网络/卷是真会漏的。改为「尝试过 up
  //   就无条件 down -v」（down 对不存在的栈是幂等 no-op，代价只有一次 docker 往返）。
  //   同理 `sink.close()` 要 await：不 await 时监听口可能在进程退出前没释放，下一次跑撞 EADDRINUSE。
  let upAttempted = false;
  let sink = null;
  const cleanup = async () => {
    if (sink) await sink.close().catch(() => {});
    if (upAttempted) safe(() => compose('down -v'));
    for (const k of ['userspaceRoot', 'dynamicRoot', 'staticRoot']) {
      if (S[k]) safe(() => fs.rmSync(S[k], { recursive: true, force: true }));
    }
    safe(() => removeDbDir());
  };

  const t0 = Date.now();
  try {
    // ---- 临时目录 + Traefik 静态/动态桩（已在 try/finally 覆盖之下）----
    S.userspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-users-pwreset-'));
    S.dynamicRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-dynamic-pwreset-'));
    S.staticRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-static-pwreset-'));
    S.staticFile = writeTraefikStatic(S.staticRoot, {
      repoRoot: REPO_ROOT, webPort: TRAEFIK_WEB_PORT, websecurePort: TRAEFIK_WEBSECURE_PORT,
      adminPort: process.env.TRAEFIK_ADMIN_PORT || '19443',
    });
    for (const d of [S.userspaceRoot, S.dynamicRoot, S.staticRoot]) fs.chmodSync(d, 0o755);
    writeDynamicStub(S.dynamicRoot);

    sink = createSmtpSink(SMTP_SINK_PORT);
    // ① 预清理 + 起假 SMTP sink + 起栈
    await t.test('phase: ① 预清理 + 起 SMTP sink + 起栈 + 等就绪', async () => {
      safe(() => compose('down -v'));
      safe(() => removeDbDir());
      await sink.listen;
      assert.equal(sink.port, Number(SMTP_SINK_PORT), 'SMTP sink 应绑到 SMTP_SINK_PORT');
      // 放宽发送冷却/日限（键含 pwreset-ip:<ip>，否则同 IP 第 2 次 request 判 429）。
      // ⚠ 置位必须在 up **之前**：`compose` 是 `execSync`（同步抛），若它在中途失败，
      //   容器可能已经起来一半而这一行还没执行 ⇒ 残留就没人 down 了（复审 nit 的原话）。
      upAttempted = true;
      compose('up -d --build', {
        MIGRATE_ON_START: '1',
        LLM_GATEWAY_HOST: `http://127.0.0.1:${LITELLM_HOST_PORT}`,
        EMAIL_CODE_RESEND_COOLDOWN_SECONDS: '0',
        EMAIL_CODE_MAX_RESENDS: '10000',
      });
      await waitFor(async () => {
        const r = await fetch(`${PORTAL}/healthz`).catch(() => null);
        return r && r.status === 200 ? true : null;
      }, { label: `portal healthz (${PORTAL})`, timeoutMs: 300000 });
      // 取后端网络网关 IP（portal 容器回连宿主 sink 用）。
      S.gatewayIp = docker(`network inspect ${BACKEND_NETWORK} -f '{{(index .IPAM.Config 0).Gateway}}'`).trim();
      assert.ok(/^\d+\.\d+\.\d+\.\d+$/.test(S.gatewayIp), `后端网关 IP 非法：${S.gatewayIp}`);
      t.diagnostic(`栈起+就绪耗时：${((Date.now() - t0) / 1000).toFixed(1)}s；后端网关=${S.gatewayIp}`);
    });

    // ② mail_settings（单行 id=1）+ 造用户 + 种旧会话 + 取 cookie 名
    await t.test('phase: ② 配 SMTP mail_settings + psql 造用户/旧会话 + 取 cookie 名', async () => {
      // mail_settings：smtp_host=网关 IP、port=sink、secure=false、from 非空（CHECK 要 host+from 都非空）。
      // 必须在任何 request（首个 mailerProvider.get()）之前落库：provider 有 60s 缓存，pre-login 是口令直通不调 get()。
      psqlStdin(`
        INSERT INTO mail_settings (id, transport, smtp_host, smtp_port, smtp_secure, smtp_from, smtp_user, smtp_password)
        VALUES (1, 'smtp', '${S.gatewayIp}', ${SMTP_SINK_PORT}, false, 'e2e@example.test', NULL, NULL)
        ON CONFLICT (id) DO UPDATE SET transport='smtp', smtp_host='${S.gatewayIp}', smtp_port=${SMTP_SINK_PORT},
          smtp_secure=false, smtp_from='e2e@example.test', smtp_user=NULL, smtp_password=NULL;
      `);
      // 口令哈希在宿主侧算（hashPassword async、hashToken 同步）。
      for (const [k, u] of Object.entries(USERS)) {
        S.hash[k] = await hashPassword(u.oldPw);
      }
      const esc = (s) => String(s).replace(/'/g, "''");
      // 手工组 INSERT（disabled 用户覆盖 status）。
      const inserts = Object.entries(USERS).map(([k, u]) => {
        const status = u.status || 'active';
        return `INSERT INTO users (login, display_name, role, fde_name, auth_source, status, email, password_hash, locale)
          VALUES ('${esc(u.login)}', 'E2E ${k}', 'fde', NULL, 'local', '${status}', ${u.email ? `'${u.email}'` : 'NULL'}, '${S.hash[k]}', ${u.locale ? `'${u.locale}'` : 'NULL'});`;
      });
      psqlStdin(inserts.join('\n'));
      // 给 A、B 各种一条旧会话（token_hash=hashToken(固定串)，expires_at=now+1d）。
      const tokenA = hashToken(OLD_TOKEN_A);
      const tokenB = hashToken('e2e-fixed-old-session-token-B');
      psqlStdin(`
        INSERT INTO login_sessions (user_id, token_hash, expires_at)
          SELECT id, '${tokenA}', now() + interval '1 day' FROM users WHERE login='${USERS.A.login}';
        INSERT INTO login_sessions (user_id, token_hash, expires_at)
          SELECT id, '${tokenB}', now() + interval '1 day' FROM users WHERE login='${USERS.B.login}';
      `);
      // ⚠ mailer provider 有 60s 进程内缓存：portal 启动期会先读到迁移默认（transport=disabled）的 mail_settings
      //   行并把「disabled」缓存住；我在同一条 60s 窗口里 upsert smtp 配置也不会被读到（⇒ email_channel_disabled）。
      //   唯一不碰生产代码的失效手段 = 重启 portal 容器（清空进程内缓存；数据在命名卷里，restart 不丢），
      //   于是第一次 get() 重读到我的 smtp 配置。restart 会重跑入口（迁移幂等），再等就绪。
      docker(`restart ${STATION_PORTAL_NAME}`);
      await waitFor(async () => {
        const r = await fetch(`${PORTAL}/healthz`).catch(() => null);
        return r && r.status === 200 ? true : null;
      }, { label: `portal healthz after restart (${PORTAL})`, timeoutMs: 120000 });
      // 取 cookie 名：登录 B（口令直通），从 Set-Cookie 里 parse。
      const loginB = await postJson('/api/auth/login', { login: USERS.B.login, password: USERS.B.oldPw });
      assert.equal(loginB.status, 200, `pre-login B 期望 200（口令直通），实得 ${loginB.status} body=${loginB.text}`);
      assert.ok(loginB.setCookies.length > 0, `pre-login B 未发 Set-Cookie：${JSON.stringify(loginB.setCookies)}`);
      const first = loginB.setCookies[0];
      S.cookieName = first.slice(0, first.indexOf('='));
      S.oldSessionCookie = `${S.cookieName}=${OLD_TOKEN_A}`;
      t.diagnostic(`cookie 名=${S.cookieName}`);
    });

    // ③ 判据 1 主链路
    await t.test('判据1 主链路 request→收信→读码→verify 全 200', async () => {
      // 诊断：从 portal 容器探测到宿主 sink 的连通性（排除「容器连不上宿主」这一类原因）。
      t.diagnostic('容器→sink 连通性：' + String(safe(() => docker(
        `exec ${STATION_PORTAL_NAME} node -e 'require("net").connect(${sink.port},"${S.gatewayIp}").on("connect",()=>{console.log("CONNECT_OK");process.exit(0)}).on("error",(e)=>{console.log("CONNECT_ERR",e.code);process.exit(0)})'`,
      ))).trim());
      const reqRes = await postJson('/api/auth/password-reset/request', { login: USERS.A.login }, { headers: { 'X-Forwarded-For': nextXff() } });
      assertCodeSent(reqRes, '判据1 request');
      S.referenceBody = reqRes.text;
      // 诊断：审计里的发信分叉（account_not_found / email_channel_disabled / send_failed / sent=true…）。
      t.diagnostic('审计 reason：' + psql(`SELECT details FROM audit_log WHERE action='auth.password_reset_requested' AND target='${USERS.A.login}' ORDER BY id DESC LIMIT 1`));
      await sink.waitForMail({ timeoutMs: 30000 });
      const mail = sink.mailsTo(USERS.A.email).at(-1);
      assert.ok(mail, 'A 的重设信未落到 sink');
      S.mainCode = extractCode(mailText(mail));
      const verifyRes = await postJson('/api/auth/password-reset/verify',
        { login: USERS.A.login, code: S.mainCode, new_password: USERS.A.newPw },
        { headers: { 'X-Forwarded-For': nextXff() } });
      assert.equal(verifyRes.status, 200, `判据1 verify 期望 200，实得 ${verifyRes.status} body=${verifyRes.text}`);
      assert.deepEqual(verifyRes.json, { status: 'ok' }, `判据1 verify 响应体应 {"status":"ok"}，实得 ${verifyRes.text}`);
    });

    // ④ 判据 2 新口令能登（且 password_change_required===false）
    await t.test('判据2 新口令能登 + password_change_required=false', async () => {
      const res = await postJson('/api/auth/login', { login: USERS.A.login, password: USERS.A.newPw });
      assert.equal(res.status, 200, `判据2 期望 200，实得 ${res.status} body=${res.text}`);
      assert.ok(res.setCookies.length > 0, '判据2 新口令登录应发会话 cookie');
      assert.equal(res.json?.password_change_required, false, `判据2 本端点应刻意置 false，实得 ${JSON.stringify(res.json)}`);
      // 顺带证明新会话能用（受限态非 403）
      const c = res.setCookies[0].slice(0, res.setCookies[0].indexOf(';'));
      const me = await getRaw('/api/me', { headers: { Cookie: c } });
      assert.equal(me.status, 200, `判据2 新会话 GET /api/me 期望 200，实得 ${me.status}`);
    });

    // ⑤ 判据 3 旧口令登不上
    await t.test('判据3 旧口令登不上 401', async () => {
      const res = await postJson('/api/auth/login', { login: USERS.A.login, password: USERS.A.oldPw });
      assert.equal(res.status, 401, `判据3 期望 401，实得 ${res.status} body=${res.text}`);
    });

    // ⑥ 判据 4 旧会话全死
    await t.test('判据4 重设前种的旧会话 ⇒ /api/me 401', async () => {
      const res = await getRaw('/api/me', { headers: { Cookie: S.oldSessionCookie } });
      assert.equal(res.status, 401, `判据4 期望 401（旧会话已被全量吊销），实得 ${res.status} body=${res.text}`);
    });

    // ⑦ 判据 5 防枚举·响应同形（假 login）
    await t.test('判据5 假 login ⇒ 200 同形 + 不新增信', async () => {
      const before = sink.count;
      const res = await postJson('/api/auth/password-reset/request', { login: 'no-such-user-xyz' }, { headers: { 'X-Forwarded-For': nextXff() } });
      assert.equal(res.status, 200, `判据5 期望 200，实得 ${res.status}`);
      assert.equal(JSON.stringify(res.json), S.referenceBody, `判据5 响应体应与主链路逐字节相等；主=${S.referenceBody} 本次=${res.text}`);
      await sleep(2000);
      assert.equal(sink.count, before, `判据5 假 login 不应新增信（before=${before} after=${sink.count}）`);
    });

    // ⑧ 判据 6 停用账号
    await t.test('判据6 停用账号 ⇒ 200 同形 + 不发信', async () => {
      const before = sink.count;
      const res = await postJson('/api/auth/password-reset/request', { login: USERS.C.login }, { headers: { 'X-Forwarded-For': nextXff() } });
      assert.equal(res.status, 200, `判据6 期望 200，实得 ${res.status}`);
      assert.equal(JSON.stringify(res.json), S.referenceBody, '判据6 响应体应与主链路逐字节相等');
      await sleep(2000);
      assert.equal(sink.count, before, '判据6 停用账号不应发信');
    });

    // ⑨ 判据 7 无邮箱
    await t.test('判据7 无邮箱 active ⇒ 200 同形 + 不发信', async () => {
      const before = sink.count;
      const res = await postJson('/api/auth/password-reset/request', { login: USERS.D.login }, { headers: { 'X-Forwarded-For': nextXff() } });
      assert.equal(res.status, 200, `判据7 期望 200，实得 ${res.status}`);
      assert.equal(JSON.stringify(res.json), S.referenceBody, '判据7 响应体应与主链路逐字节相等');
      await sleep(2000);
      assert.equal(sink.count, before, '判据7 无邮箱账号不应发信');
    });

    // ⑩ 判据 8 verify 失败同形
    await t.test('判据8 verify 四种失败 ⇒ {status,body} 全相等且 401 password_reset_code_invalid', async () => {
      const fresh = async (key) => {
        const r = await postJson('/api/auth/password-reset/request', { login: USERS[key].login }, { headers: { 'X-Forwarded-For': nextXff() } });
        assertCodeSent(r, `判据8 fresh request ${key}`);
        await sleep(500);
        const mail = sink.mailsTo(USERS[key].email).at(-1);
        assert.ok(mail, `判据8 ${key} 未收到信`);
        return extractCode(mailText(mail));
      };
      const fails = [];
      // 码错：G 有活码，提交另一个错码 ⇒ mismatch。
      const codeG = await fresh('G');
      const wrong = codeG === '000000' ? '000001' : '000000';
      fails.push(await postJson('/api/auth/password-reset/verify',
        { login: USERS.G.login, code: wrong, new_password: 'some-new-pass-1' }, { headers: { 'X-Forwarded-For': nextXff() } }));
      // login 不存在：not_found。
      fails.push(await postJson('/api/auth/password-reset/verify',
        { login: 'ghost-user-xyz', code: '123456', new_password: 'some-new-pass-1' }, { headers: { 'X-Forwarded-For': nextXff() } }));
      // 码过期：E 的活码 expires_at 改过去。
      const codeE = await fresh('E');
      psqlStdin(`UPDATE password_reset_codes SET expires_at = now() - interval '1 hour'
        WHERE user_id = (SELECT id FROM users WHERE login='${USERS.E.login}') AND consumed_at IS NULL;`);
      fails.push(await postJson('/api/auth/password-reset/verify',
        { login: USERS.E.login, code: codeE, new_password: 'some-new-pass-1' }, { headers: { 'X-Forwarded-For': nextXff() } }));
      // 尝试用尽：F 的活码 attempts=max_attempts。
      const codeF = await fresh('F');
      psqlStdin(`UPDATE password_reset_codes SET attempts = max_attempts
        WHERE user_id = (SELECT id FROM users WHERE login='${USERS.F.login}') AND consumed_at IS NULL;`);
      fails.push(await postJson('/api/auth/password-reset/verify',
        { login: USERS.F.login, code: codeF, new_password: 'some-new-pass-1' }, { headers: { 'X-Forwarded-For': nextXff() } }));

      for (const f of fails) {
        assert.equal(f.status, 401, `判据8 期望 401，实得 ${f.status} body=${f.text}`);
        assert.equal(f.json?.error?.code, 'password_reset_code_invalid', `判据8 error.code 期望 password_reset_code_invalid，实得 ${f.text}`);
        assert.equal(JSON.stringify(f.json), JSON.stringify(fails[0].json), `判据8 四条 body 应逐字节相等：\n${f.text}\nvs\n${fails[0].text}`);
      }
    });

    // ⑪ 判据 9 单次消费
    await t.test('判据9 同一正确码第二次 401', async () => {
      const r = await postJson('/api/auth/password-reset/request', { login: USERS.H.login }, { headers: { 'X-Forwarded-For': nextXff() } });
      assertCodeSent(r, '判据9 request');
      await sleep(500);
      const mail = sink.mailsTo(USERS.H.email).at(-1);
      const code = extractCode(mailText(mail));
      const first = await postJson('/api/auth/password-reset/verify',
        { login: USERS.H.login, code, new_password: 'first-new-pass-1' }, { headers: { 'X-Forwarded-For': nextXff() } });
      assert.equal(first.status, 200, `判据9 首次 verify 期望 200，实得 ${first.status} body=${first.text}`);
      const second = await postJson('/api/auth/password-reset/verify',
        { login: USERS.H.login, code, new_password: 'second-new-pass-2' }, { headers: { 'X-Forwarded-For': nextXff() } });
      assert.equal(second.status, 401, `判据9 第二次（码已消费）期望 401，实得 ${second.status} body=${second.text}`);
    });

    // ⑬ 判据 10 邮件语言以账号 locale 为权威（故意带相反语言线索）
    await t.test('判据10 邮件语言=账号语言赢（zh 账号收中文、en 账号收英文，请求线索相反）', async () => {
      // 假绿的根因（#5）：旧判据在 60s 冷却内对同一账号再发请求；若被 429，旧写法忽略状态码、
      //   读到的是收件箱里的旧邮件 ⇒ 假绿。对策：用两个**全新账号**（首次请求必 200、不受冷却），
      //   并 ① 断言请求 200 ② 断言该地址邮件数**增加** ③ 只用新到的那封判语言。
      const zhLogin = 'pwreset-loc-zh'; const zhEmail = `${zhLogin}@example.test`;
      const enLogin = 'pwreset-loc-en'; const enEmail = `${enLogin}@example.test`;
      // 口令哈希只是 users.password_hash 非空约束需要的合法值；本判据不发 verify、不靠它登录（复用 A 的哈希）。
      psqlStdin(`
        INSERT INTO users (login, display_name, role, fde_name, auth_source, status, email, password_hash, locale)
          VALUES ('${zhLogin}','E2E loc-zh','fde',NULL,'local','active','${zhEmail}','${S.hash.A}','zh-CN'),
                 ('${enLogin}','E2E loc-en','fde',NULL,'local','active','${enEmail}','${S.hash.A}','en')
        ON CONFLICT DO NOTHING;
      `);

      // 1) zh 账号 + 相反线索 Accept-Language: en → 正文仍应中文、且必须是一封**新到**的信。
      const beforeZh = sink.mailsTo(zhEmail).length;
      assertCodeSent(
        await postJson('/api/auth/password-reset/request', { login: zhLogin }, { headers: { 'X-Forwarded-For': nextXff(), 'Accept-Language': 'en' } }),
        '判据10 zh request 必须 200（不能是被冷却夹的 429）',
      );
      // 异步发信：响应先走、SMTP 后到 ⇒ 等这封新邮件落 sink（用邮件数增加作为到达判据，不靠 sleep）。
      await waitFor(() => (sink.mailsTo(zhEmail).length > beforeZh ? sink.mailsTo(zhEmail).at(-1) : null),
        { timeoutMs: 30000, label: '判据10 zh 新邮件到达' });
      assert.ok(sink.mailsTo(zhEmail).length > beforeZh, '判据10 zh：该地址必须新增一封（否则读到的是旧邮件）');
      const textA = mailText(sink.mailsTo(zhEmail).at(-1));
      // 中文正文不得含英文重设码句子。
      for (const eng of ['Your password reset verification code', 'verification code is', 'Enter it on the password reset page', 'this is not the sign-in code']) {
        assert.ok(!textA.includes(eng), `判据10 zh 正文不应含英文句子「${eng}」：\n${textA}`);
      }
      assert.match(textA, /[\p{Script=Han}]/u, '判据10 zh 正文应含汉字');

      // 2) en 账号 + 相反线索 Accept-Language: zh-CN → 正文仍应英文、且必须是一封**新到**的信。
      const beforeEn = sink.mailsTo(enEmail).length;
      assertCodeSent(
        await postJson('/api/auth/password-reset/request', { login: enLogin }, { headers: { 'X-Forwarded-For': nextXff(), 'Accept-Language': 'zh-CN' } }),
        '判据10 en request 必须 200（不能是被冷却夹的 429）',
      );
      await waitFor(() => (sink.mailsTo(enEmail).length > beforeEn ? sink.mailsTo(enEmail).at(-1) : null),
        { timeoutMs: 30000, label: '判据10 en 新邮件到达' });
      assert.ok(sink.mailsTo(enEmail).length > beforeEn, '判据10 en：该地址必须新增一封（否则读到的是旧邮件）');
      const textB = mailText(sink.mailsTo(enEmail).at(-1));
      assert.ok(!/[\p{Script=Han}]/u.test(textB), `判据10 en 正文不应含汉字：\n${textB}`);
      assert.match(textB, /password reset verification code/i, '判据10 en 正文应是英文重设码信');

      // —— #2 计时侧信道：诊断性实测（只打印不断言，避免拖/抖）——
      //   用 3 个全新可发信账号 vs 3 个不存在登录各测 1 次（共 3+3 样本），量响应耗时；
      //   并对每个可发信账号记「响应返回时邮件是否已到 sink」——应为否（发信已移出同步路径，#2）。
      {
        const sendMs = []; const ghostMs = []; const asyncProofs = [];
        const rnd = () => Math.random().toString(36).slice(2, 8);
        const now = () => Number(process.hrtime.bigint() / 1000n) / 1000; // ms
        for (let i = 0; i < 3; i += 1) {
          const lg = `pwreset-t${i}-${rnd()}`; const em = `${lg}@example.test`;
          psqlStdin(`INSERT INTO users (login, display_name, role, fde_name, auth_source, status, email, password_hash, locale)
            VALUES ('${lg}','E2E t${i}','fde',NULL,'local','active','${em}','${S.hash.A}','en') ON CONFLICT DO NOTHING;`);
          const b = sink.mailsTo(em).length;
          const r1 = now();
          const rs = await postJson('/api/auth/password-reset/request', { login: lg }, { headers: { 'X-Forwarded-For': nextXff() } });
          const r2 = now();
          assertCodeSent(rs, `#2 计时 sendable ${i} 必须 200`);
          sendMs.push(r2 - r1);
          const arrivedBefore = sink.mailsTo(em).length > b; // 响应刚回来时邮件应尚未落 sink
          await waitFor(() => (sink.mailsTo(em).length > b ? sink.mailsTo(em).at(-1) : null), { timeoutMs: 30000, label: `#2 sendable ${i} 新邮件到达` });
          asyncProofs.push({ arrivedBefore, lagMs: Math.round(now() - r2) });
          // 不存在账号（同新 XFF ⇒ 不撞限流）。
          const gh = `pwreset-ghost-${i}-${rnd()}`;
          const g1 = now();
          await postJson('/api/auth/password-reset/request', { login: gh }, { headers: { 'X-Forwarded-For': nextXff() } });
          ghostMs.push(now() - g1);
        }
        const avg = (a) => (a.reduce((x, y) => x + y, 0) / a.length).toFixed(1);
        t.diagnostic(`#2 计时侧信道实测：存在可发信账号响应 ${sendMs.map((x) => x.toFixed(1)).join('/')} ms（均 ${avg(sendMs)}ms）；` +
          `不存在账号 ${ghostMs.map((x) => x.toFixed(1)).join('/')} ms（均 ${avg(ghostMs)}ms）；` +
          `发信异步证据（响应时邮件已达?=应全 false）：${JSON.stringify(asyncProofs)}`);
      }
    });

    // ⑬ 判据 11 口令强度（失败路径不消费码）
    await t.test('判据11 空/超长口令 ⇒ 400 validation_failed details.field=new_password 且不消费码', async () => {
      const r = await postJson('/api/auth/password-reset/request', { login: USERS.I.login }, { headers: { 'X-Forwarded-For': nextXff() } });
      assertCodeSent(r, '判据11 request');
      await sleep(500);
      const code = extractCode(mailText(sink.mailsTo(USERS.I.email).at(-1)));
      const oversized = 'x'.repeat(300);
      for (const bad of ['', oversized]) {
        const res = await postJson('/api/auth/password-reset/verify',
          { login: USERS.I.login, code, new_password: bad }, { headers: { 'X-Forwarded-For': nextXff() } });
        assert.equal(res.status, 400, `判据11 口令「${bad === '' ? '空' : '超长(300)'}」期望 400，实得 ${res.status} body=${res.text}`);
        assert.equal(res.json?.error?.code, 'validation_failed', `判据11 error.code 期望 validation_failed，实得 ${res.text}`);
        assert.equal(res.json?.error?.details?.field, 'new_password', `判据11 details.field 期望 new_password，实得 ${res.text}`);
      }
      // 码没被消费：同一个正确码 + 合法新口令仍能成功。
      const ok = await postJson('/api/auth/password-reset/verify',
        { login: USERS.I.login, code, new_password: 'valid-new-pass-1' }, { headers: { 'X-Forwarded-For': nextXff() } });
      assert.equal(ok.status, 200, `判据11 失败路径不应消费码；随后同码应仍可 200，实得 ${ok.status} body=${ok.text}`);
    });
  } catch (err) {
    // 失败时 dump 关键日志，便于定位（不改生产码，只观察）。
    t.diagnostic('—— portal 日志尾部 ——\n' + safe(() => docker(`logs --tail 120 ${STATION_PORTAL_NAME}`)) );
    t.diagnostic('—— sink 收到信数 ——\n' + String(sink?.count ?? 0));
    throw err;
  } finally {
    // #7：cleanup 从 t.after 挪进 finally ⇒ 覆盖 setup 全程（中途失败也不漏容器/目录/sink）。
    cleanup();
    await sleep(1000);
  }

  t.diagnostic(`总耗时：${((Date.now() - t0) / 1000).toFixed(1)}s；SMTP sink 共收到 ${sink.count} 封信`);
});
