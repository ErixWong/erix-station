// agent-api 真机活栈 e2e（issue #270102-23）。
//
// 验的是「本机活着的那套 portal + 真 DB + 真 worker + 真模型」这条完整对外链路：
// 一把 agent_api 令牌从签发到吊销的全生命周期，外加会话 / 工具中继 / 续会话 /
// 取消 / 吊销连带取消在途 run。坐标全 env 可覆盖，缺省指向部署机默认入口；缺口令 /
// 入口连不上 ⇒ 按 live-stack 惯例 skip（环境形状不算产品红）。
//
// 沿用 seat-content-e2e 的口径：HTTP 走 node:http/https（自签证书只在本进程关校验），
// cookie 手动存发给管理台，令牌明文只留在内存、绝不 print；口令走 lib/dev-creds。
//
// 为什么是一整支串行 test：a→g 共享同一把令牌与同一条会话/SSE，且吊销令牌必须排在
// 最后（吊销后 Bearer 立刻 401），拆成并列 test 反而要为「谁先吊销」再造状态机。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { credsFileCandidates, defaultScriptLogin } from './lib/dev-creds.mjs';

// 默认入口可能是自签证书：只在这个测试进程里关掉 TLS 校验。
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

// ---------------------------------------------------------------------------
// 坐标（全部 env 可覆盖；缺省值是部署机默认入口，本机跑用 E2E_BASE 指到隔离栈）
// ---------------------------------------------------------------------------
const BASE = (process.env.E2E_BASE || 'https://admin.fde.erix.vip:9443').replace(/\/$/, '');
const ADMIN_LOGIN = process.env.ADMIN_LOGIN || 'admin';
// 令牌的属主（被管理台代签的那个脚本账号）：它自己不必登录——令牌就是它的凭证。
const AGENT_LOGIN = process.env.E2E_AGENT_LOGIN || defaultScriptLogin();

const ADMIN_PASSWORD_FILE_CANDIDATES = (process.env.ADMIN_PASSWORD_FILE
  ? [process.env.ADMIN_PASSWORD_FILE]
  : credsFileCandidates('admin'))
  .map((p) => p.replace(/^~/, os.homedir()));
const ADMIN_PASSWORD_FILE = ADMIN_PASSWORD_FILE_CANDIDATES.join(' 或 ');

// caller 工具声明：真实模型可能不听话，提示词写死「必须先调工具」，工具名与结果都钉死。
const WEATHER_TOOL = Object.freeze({
  name: 'lookup_weather',
  description: '查询指定城市的实时天气，返回温度与天气的纯文本。',
  input_schema: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
});
const TOOLS = [WEATHER_TOOL];
// 真实模型可能不听话直接凭记忆作答：prompt 逐级加强，配合 helper 的「无工具调用就换更强语气重试」。
// 断言不放宽——仍要求一次真实的 lookup_weather 调用。
const FORCE_PROMPTS = [
  '第一步你必须调用 lookup_weather 工具（city 传 "杭州"）来查询天气，拿到工具结果后再据结果回答杭州天气。禁止凭记忆或猜测直接作答。',
  '强制要求：回答之前你的第一个动作必须是调用 lookup_weather（city="杭州"）。在收到它的返回之前，不要给出任何关于天气的结论。收到结果后据实汇报。',
  '现在立即调用 lookup_weather 工具（city="杭州"），不要先回答。任何情况下都不要跳过工具调用；等工具返回后，再依据返回内容回答杭州天气。',
];
// 真实模型措辞可能不同，只要把回带的温度数值带进正文即可。
const TOOL_RESULT_TEXT = '杭州 26 度晴';

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 先新后旧取第一个存在的口令；空文件视同没有。 */
function readAdminPassword() {
  const file = ADMIN_PASSWORD_FILE_CANDIDATES.find((p) => fs.existsSync(p));
  if (!file) return null;
  const value = fs.readFileSync(file, 'utf8').trim();
  return value === '' ? null : value;
}

/** 用 node:http/https 打一个 JSON 请求：拿不到 HTTP 响应才抛（那才是「环境没起」的形状）。 */
async function httpRequest(urlStr, { method = 'GET', body, headers = {}, timeoutMs = 20_000 } = {}) {
  const u = new URL(urlStr);
  const secure = u.protocol === 'https:';
  const transport = secure ? https : http;
  const allHeaders = { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers, Host: u.host };
  return new Promise((resolve, reject) => {
    const req = transport.request({
      hostname: u.hostname,
      port: u.port || (secure ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers: allHeaders,
      ...(secure ? { servername: u.hostname, rejectUnauthorized: false } : {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        text: Buffer.concat(chunks).toString('utf8'),
        cookies: (res.headers['set-cookie'] || []).map((c) => String(c).split(';')[0]).filter(Boolean),
      }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`ETIMEDOUT ${timeoutMs}ms`)));
    req.on('error', reject);
    if (body !== undefined) req.end(JSON.stringify(body)); else req.end();
  });
}

async function fetchJson(url, { method = 'GET', body, headers = {}, timeoutMs = 20_000, retries = 2 } = {}) {
  let last = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await httpRequest(url, { method, body, headers, timeoutMs });
      let json = null;
      try { json = res.text ? JSON.parse(res.text) : null; } catch { /* 只报状态码，不在这里猜形状 */ }
      return { status: res.status, json, text: res.text, cookies: res.cookies };
    } catch (err) {
      last = err;
      if (i < retries) await sleep(500 * (i + 1));
    }
  }
  const cause = last?.code || last?.cause?.code || last?.cause?.message || last?.message || String(last);
  const e = new Error(`${url} 连不上：${cause}`);
  e.transport = true;
  throw e;
}

/** 会话 cookie 桶：登录时喂进来，管理台请求时原样发回。 */
const cookies = new Set();
function absorbCookies(list) { for (const c of list || []) cookies.add(c); }
function cookieHeader() { return [...cookies].join('; '); }
const ORIGIN = BASE;

/** 管理台（带会话 cookie + 同源 Origin）请求。 */
function adminReq(p, { method = 'GET', body } = {}) {
  return fetchJson(BASE + p, { method, body, headers: { Cookie: cookieHeader(), Origin: ORIGIN } });
}
/** agent-api（Bearer + 每次 POST 一个新的幂等键）请求。 */
function agentReq(bearer, p, { method = 'GET', body } = {}) {
  const headers = { Authorization: `Bearer ${bearer}`, Origin: ORIGIN };
  if (method === 'POST') headers['Idempotency-Key'] = randomUUID();
  return fetchJson(BASE + p, { method, body, headers });
}

/**
 * SSE 客户端：开一条 Bearer 事件流，按空行切帧，解析 event/data/id 行，
 * 逐帧入队并唤醒匹配的等待者。连接在整条链路里保持打开（run_end、tool 事件都从同一条流收），
 * 用完在 finally 里关掉。
 */
class SseClient {
  constructor(url, bearer) {
    this.url = url;
    this.bearer = bearer;
    this.events = [];
    this.waiters = new Set();
    this.buffer = '';
    this.status = null;
    this.error = null;
    this.finished = false;
  }

  start() {
    const u = new URL(this.url);
    const secure = u.protocol === 'https:';
    const transport = secure ? https : http;
    this.req = transport.request({
      hostname: u.hostname,
      port: u.port || (secure ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: { Accept: 'text/event-stream', Authorization: `Bearer ${this.bearer}`, Host: u.host, 'Cache-Control': 'no-cache' },
      ...(secure ? { servername: u.hostname, rejectUnauthorized: false } : {}),
    }, (res) => {
      this.status = res.statusCode;
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => this._finish(new Error(`SSE 未拿到 200（HTTP ${res.statusCode}）：${Buffer.concat(chunks).toString('utf8').slice(0, 160)}`)));
        res.on('error', (e) => this._finish(e));
        return;
      }
      res.setEncoding('utf8');
      res.on('data', (c) => this._onData(c));
      res.on('end', () => this._finish(new Error('SSE 流已结束（服务端关闭连接）')));
      res.on('error', (e) => this._finish(e));
    });
    this.req.on('error', (e) => this._finish(e));
    this.req.end();
  }

  _onData(chunk) {
    this.buffer += chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    let idx;
    while ((idx = this.buffer.indexOf('\n\n')) >= 0) {
      const frame = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      this._dispatch(frame);
    }
  }

  _dispatch(frame) {
    let event = 'message';
    const dataLines = [];
    let id = null;
    for (let line of frame.split('\n')) {
      if (line === '' || line.startsWith(':')) continue; // 注释帧（connected / ping）
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
      else if (line.startsWith('id:')) id = line.slice(3).trim();
      // retry: 等其它字段忽略
    }
    if (dataLines.length === 0) return; // 只有 event/retry、无 data ⇒ 无信息量
    const raw = dataLines.join('\n');
    let data = raw;
    try { data = JSON.parse(raw); } catch { /* 非 JSON data 原样留 */ }
    const ev = { event, data, id };
    this.events.push(ev);
    for (const w of [...this.waiters]) {
      if (w.pred(ev)) this._resolve(w, ev);
    }
  }

  /** 等一个满足 pred 的事件（已收到过的也算）。超时抛错并列出已收到的事件名，便于诊断。 */
  waitFor(pred, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      const existing = this.events.find(pred);
      if (existing) { resolve(existing); return; }
      if (this.finished) { reject(this.error || new Error(`SSE 已关闭，等不到 ${label}`)); return; }
      const w = { pred };
      const timer = setTimeout(() => {
        this.waiters.delete(w);
        reject(new Error(`等 SSE 事件超时（${timeoutMs}ms）：${label}｜已收到=${this.events.map((e) => e.event).join(',') || '无'}`));
      }, timeoutMs);
      w.resolve = (v) => { clearTimeout(timer); resolve(v); };
      w.reject = (e) => { clearTimeout(timer); reject(e); };
      this.waiters.add(w);
    });
  }

  _resolve(w, ev) { this.waiters.delete(w); w.resolve(ev); }

  _finish(err) {
    if (this.finished) return;
    this.finished = true;
    this.error = err;
    for (const w of [...this.waiters]) { this.waiters.delete(w); w.reject(err); }
  }

  close() {
    this._finish(new Error('SSE 连接已由测试关闭'));
    try { this.req?.destroy(); } catch { /* 尽力 */ }
  }
}

// ---------------------------------------------------------------------------
// 探测：模块加载时先试一次 admin 登录；登不进去就整支 skip（环境形状，不算产品红）。
// ---------------------------------------------------------------------------
const probe = { reason: null, loginStatus: null };
async function gather() {
  const password = readAdminPassword();
  if (password === null) {
    probe.reason = `缺管理员口令文件 ${ADMIN_PASSWORD_FILE}（明文不入库）`;
    return;
  }
  let login;
  try {
    login = await fetchJson(`${BASE}/api/auth/login`, { method: 'POST', body: { login: ADMIN_LOGIN, password } });
  } catch (err) {
    probe.reason = err.message;
    return;
  }
  probe.loginStatus = login.status;
  if (login.status !== 200 || login.cookies.length === 0) {
    const code = login.json?.error?.code;
    probe.reason = `登录没拿到会话 cookie（HTTP ${login.status}${code ? ` ${code}` : ''}）`;
    return;
  }
  absorbCookies(login.cookies);
}
await gather();
console.log(probe.reason ? `[agent-api-e2e] SKIP：${probe.reason}` : `[agent-api-e2e] 开跑（BASE 已配、admin 已登）`);

/** 轮询直到 pred 为真，返回最后一次读数；超时抛错带上最后一次读数。 */
async function pollUntil(fn, pred, { timeoutMs, everyMs = 1500, label }) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    last = await fn();
    if (pred(last)) return last;
    if (Date.now() >= deadline) {
      throw new Error(`轮询超时（${timeoutMs}ms）：${label}｜最后读数=${JSON.stringify(last).slice(0, 400)}`);
    }
    await sleep(everyMs);
  }
}

// 真实模型每轮几秒到几十秒，整条链路要 4~5 次模型往回：实机实测 ~216s，故 harness 上限给 360s
// （只是不给慢模型造假红；下面各步的断言强度不放宽）。
test('agent-api 真机 e2e：令牌全生命周期 + 会话/工具/续话/取消/吊销连带取消',
  { skip: probe.reason || false, timeout: 360_000 }, async (t) => {
    assert.equal(probe.loginStatus, 200, `登录期望 200，得到 ${probe.loginStatus}`);
    assert.ok(cookieHeader(), '登录没带回会话 cookie');

    const openStreams = [];
    let tokenId = null;
    let bearer = null;
    let tokenRevoked = false;

    const openSse = (sessionId) => {
      const s = new SseClient(`${BASE}/api/agent/sessions/${sessionId}/events`, bearer);
      openStreams.push(s);
      s.start();
      return s;
    };

    /**
     * 建一个会话并在 SSE 上等出真实的 lookup_weather 工具调用。
     * 真模型偶尔会凭记忆直接作答就结束 run ⇒ 若 run_end 先到而没等到工具调用，
     * 就换更强硬的 prompt 重试（断言不放宽：仍必须真出现一次工具调用）。
     */
    async function awaitToolCallSession({ attempts = FORCE_PROMPTS.length, perAttemptMs = 60_000, label }) {
      for (let i = 0; i < attempts; i++) {
        const created = await agentReq(bearer, '/api/agent/sessions', {
          method: 'POST', body: { text: FORCE_PROMPTS[Math.min(i, FORCE_PROMPTS.length - 1)], tools: TOOLS },
        });
        assert.equal(created.status, 202, `${label} 建会话期望 202，得到 ${created.status}：${created.text.slice(0, 200)}`);
        const sessionId = created.json?.session_id;
        assert.ok(sessionId, `${label} 建会话缺 session_id（body=${created.text.slice(0, 200)}）`);
        assert.ok(created.json?.run_id, `${label} 建会话缺 run_id`);
        const sse = openSse(sessionId);
        const ev = await sse.waitFor(
          (e) => (e.event === 'agent_tool_call' && e.data && e.data.call_id) || e.event === 'run_end',
          perAttemptMs, `${label} 工具调用或 run_end`,
        );
        if (ev.event === 'agent_tool_call') {
          assert.equal(ev.data.tool, 'lookup_weather', `${label} 工具名应为 lookup_weather，实际 ${ev.data.tool}`);
          assert.ok(ev.data.args, `${label} agent_tool_call 应带 args（data=${JSON.stringify(ev.data).slice(0, 200)}）`);
          if (i > 0) t.diagnostic(`# ${label}：第 ${i + 1} 次尝试才拿到工具调用（前几次模型未听话）`);
          return { sessionId, runId: created.json.run_id, callId: ev.data.call_id, sse };
        }
        // run_end 先到 = 这次没调工具 ⇒ 关掉这条流，换更强 prompt 重试。
        sse.close();
        t.diagnostic(`# ${label}：第 ${i + 1} 次模型没调用工具就结束 run，换更强硬语气重试`);
      }
      throw new Error(`真模型连续 ${attempts} 次都没调用 lookup_weather（${label}）`);
    }

    try {
      // ── 令牌：管理台代签一把 agent_api 令牌（一次性明文只留内存）───────────────
      const mint = await adminReq(`/api/admin/users/${encodeURIComponent(AGENT_LOGIN)}/tokens`, {
        method: 'POST',
        body: { name: `e2e-agent-${Date.now()}`, kind: 'agent_api' },
      });
      assert.equal(mint.status, 201, `签发令牌期望 201，得到 ${mint.status}：${mint.text.slice(0, 200)}`);
      tokenId = mint.json?.id;
      bearer = mint.json?.token;
      assert.ok(tokenId, `签发响应缺 id（body=${mint.text.slice(0, 200)}）`);
      assert.ok(typeof bearer === 'string' && bearer.length > 0, '签发响应缺一次性明文 token');
      t.diagnostic(`# 已为 ${AGENT_LOGIN} 签发 agent_api 令牌（明文不入日志）`);

      // ── a+b) 建会话（强制先调工具）→ 开 SSE 等出真实 lookup_weather 调用 ───────
      const first = await awaitToolCallSession({ label: '会话①' });
      const { sessionId, callId } = first;
      t.diagnostic(`# 会话①拿到 pending 工具调用 ${callId}（tool=lookup_weather）`);

      // ── c) 回带结果 → 200 done；等 run 收敛：history 有 done 记录 + 正文含温度 ──
      const result = await agentReq(bearer, `/api/agent/sessions/${sessionId}/tool-calls/${callId}/result`, {
        method: 'POST', body: { ok: true, content: { text: TOOL_RESULT_TEXT } },
      });
      assert.equal(result.status, 200, `回带结果期望 200，得到 ${result.status}：${result.text.slice(0, 200)}`);
      assert.equal(result.json?.call_id, callId, '回带结果响应 call_id 不符');
      assert.equal(result.json?.status, 'done', `回带结果期望 status=done，实际 ${result.json?.status}`);

      await pollUntil(
        () => agentReq(bearer, `/api/agent/sessions/${sessionId}/messages`),
        (r) => r.status === 200 && r.json?.tool_calls?.some((tc) => tc.call_id === callId && tc.status === 'done')
          && r.json?.messages?.some((m) => m.role === 'assistant' && String(m.content).includes('26')),
        { timeoutMs: 150_000, label: '会话①工具 done + 助手正文含 26' },
      );

      // ── d) 会话回 idle、pending 空；history 三类记录齐 ──────────────────────────
      const sess = await agentReq(bearer, `/api/agent/sessions/${sessionId}`);
      assert.equal(sess.status, 200, `读会话期望 200，得到 ${sess.status}：${sess.text.slice(0, 200)}`);
      assert.notEqual(sess.json?.state, 'busy', `会话应已回到非 busy，实际 state=${sess.json?.state}`);
      assert.ok(Array.isArray(sess.json?.pending_tool_calls) && sess.json.pending_tool_calls.length === 0,
        `pending_tool_calls 应为空（实际=${JSON.stringify(sess.json?.pending_tool_calls)}）`);
      const hist = await agentReq(bearer, `/api/agent/sessions/${sessionId}/messages`);
      assert.equal(hist.status, 200, `读历史期望 200，得到 ${hist.status}`);
      assert.ok(hist.json?.messages?.some((m) => m.role === 'user'), 'history 缺 user 记录');
      assert.ok(hist.json?.messages?.some((m) => m.role === 'assistant'), 'history 缺 assistant 记录');
      assert.ok(hist.json?.tool_calls?.some((tc) => tc.status === 'done'), 'history 缺 done 的工具记录');

      // ── e) continue：只发新消息起新 run，新助手回答仍含 26 ────────────────────
      const prevLastSeq = Number(hist.json?.last_seq ?? 0);
      const cont = await agentReq(bearer, `/api/agent/sessions/${sessionId}/messages`, {
        method: 'POST', body: { text: '刚才工具返回的温度是多少？只答数字和单位。', tools: TOOLS },
      });
      assert.equal(cont.status, 202, `续会话期望 202，得到 ${cont.status}：${cont.text.slice(0, 200)}`);
      const contRunId = cont.json?.run_id;
      assert.ok(contRunId, `续会话响应缺 run_id（body=${cont.text.slice(0, 200)}）`);
      assert.notEqual(contRunId, first.runId, '续会话应起一条新的 run');

      await pollUntil(
        () => agentReq(bearer, `/api/agent/sessions/${sessionId}/messages`),
        (r) => r.status === 200 && r.json?.messages?.some((m) =>
          m.role === 'assistant' && (Number(m.seq) > prevLastSeq || m.run_id === contRunId)
          && String(m.content).includes('26')),
        { timeoutMs: 120_000, label: '续会话新助手回答含 26' },
      );

      // ── f) cancel：不回带，取消 → 202；pending 工具收敛 cancelled、run 结束 ─────
      const s2 = await awaitToolCallSession({ label: '会话②' });
      const { sessionId: session2, runId: runId2, callId: callId2, sse: sse2 } = s2;

      const cancel = await agentReq(bearer, `/api/agent/sessions/${session2}/cancel`, { method: 'POST', body: {} });
      assert.equal(cancel.status, 202, `取消期望 202，得到 ${cancel.status}：${cancel.text.slice(0, 200)}`);
      assert.equal(cancel.json?.run_id, runId2, '取消响应 run_id 与在途 run 不符');

      // run 收敛（此段令牌仍有效，直接轮询历史）：pending 工具变 cancelled、会话不再 busy。
      await pollUntil(
        async () => {
          const h = await agentReq(bearer, `/api/agent/sessions/${session2}/messages`);
          const s = await agentReq(bearer, `/api/agent/sessions/${session2}`);
          return { h: h.json, s: s.json, hs: h.status, ss: s.status };
        },
        (r) => r.hs === 200 && r.ss === 200
          && r.h?.tool_calls?.some((tc) => tc.call_id === callId2 && tc.status === 'cancelled')
          && (r.s?.pending_tool_calls?.length ?? 1) === 0
          && r.s?.state !== 'busy',
        { timeoutMs: 90_000, label: '会话②取消收敛（工具 cancelled + 回 idle）' },
      );
      // run_end 从这条流也收到了（不指定终态词：aborted 记 finished 是设计口径）。
      await sse2.waitFor((e) => e.event === 'run_end', 20_000, '会话② run_end');

      // 迟到回带已取消的 call → 409 tool_call_expired。
      const late = await agentReq(bearer, `/api/agent/sessions/${session2}/tool-calls/${callId2}/result`, {
        method: 'POST', body: { ok: true, content: { text: TOOL_RESULT_TEXT } },
      });
      assert.equal(late.status, 409, `迟到回带期望 409，得到 ${late.status}：${late.text.slice(0, 200)}`);
      assert.equal(late.json?.error?.code, 'tool_call_expired', `迟到回带错误码应为 tool_call_expired，实际 ${late.json?.error?.code}`);

      // ── g) revoke 连带取消在途 run：再建会话、不回带，管理台吊销令牌 ───────────
      const s3 = await awaitToolCallSession({ label: '会话③' });
      const { sessionId: session3, sse: sse3 } = s3;

      const revoke = await adminReq(`/api/admin/users/${encodeURIComponent(AGENT_LOGIN)}/tokens/${tokenId}`, { method: 'DELETE' });
      tokenRevoked = true;
      assert.equal(revoke.status, 200, `吊销令牌期望 200，得到 ${revoke.status}：${revoke.text.slice(0, 200)}`);
      assert.equal(revoke.json?.status, 'revoked', `吊销期望 status=revoked，实际 ${revoke.json?.status}`);
      assert.ok(Number(revoke.json?.runs_cancelled) >= 1, `吊销应连带取消 >=1 个 run（实际 ${revoke.json?.runs_cancelled}）`);

      // 令牌已失效 ⇒ 旧 Bearer 打不动了；从仍打开的 SSE③ 观测该 run 收敛（pending 工具 cancelled）。
      await sse3.waitFor((e) => e.event === 'agent_tool_result' && e.data && e.data.status === 'cancelled',
        60_000, '会话③工具被取消（agent_tool_result cancelled）');
      await sse3.waitFor((e) => e.event === 'run_end', 60_000, '会话③ run_end');

      const after = await agentReq(bearer, '/api/agent/sessions');
      assert.equal(after.status, 401, `吊销后旧 Bearer 期望 401，得到 ${after.status}：${after.text.slice(0, 160)}`);
    } finally {
      for (const s of openStreams) { try { s.close(); } catch { /* 尽力 */ } }
      // 令牌若还没吊销（中途失败），这里补删并确认失效；已删则幂等重删断言 already_revoked。
      if (tokenId) {
        try {
          const del = await adminReq(`/api/admin/users/${encodeURIComponent(AGENT_LOGIN)}/tokens/${tokenId}`, { method: 'DELETE' });
          assert.equal(del.status, 200, `收尾吊销令牌期望 200，得到 ${del.status}`);
          if (tokenRevoked) {
            assert.equal(del.json?.already_revoked, true, '收尾重删应命中 already_revoked');
          }
        } catch (err) {
          t.diagnostic(`# 收尾吊销令牌没成功（不影响判据）：${String(err?.message || err).split('\n')[0]}`);
        }
        if (bearer) {
          const dead = await agentReq(bearer, '/api/agent/sessions');
          assert.equal(dead.status, 401, `令牌吊销后旧 Bearer 期望 401，得到 ${dead.status}`);
        }
      }
    }
  });
