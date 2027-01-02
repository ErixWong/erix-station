// 单测：issue #1031 第 4 片——**管理面**错误文案的「中文原文 + 英文对」从 **HTTP 面** 钉住。
// 仿 `market-delegation-messages-i18n.test.js`（S2-G）的起服务与两腿写法：
//   · `Cookie: <session>; locale=en` ⇒ `error.message` **逐字**等于抛点新增 `en` 透出的英文；
//   · 不带 locale cookie ⇒ **逐字**等于中文原文（`Error.message` 是日志与既有断言的依赖，不许动）。
// 两腿另钉：`code` / HTTP 状态码 / 错误体键集合逐字相同，`en` 不许外泄进响应。
//
// 覆盖的抛点（本片改的管理面文案里能从 HTTP 命中的全部）：
//   `llm.js`：`:1462` GET /api/admin/fdes/:fde/llm、`:1605` 与 `:1648` budget/usage 的 FDE 不存在、
//     `:1608` budget 的「没有生效的 LiteLLM 绑定」。
//   `delegation.js`：`:401` 会话形状非法、`:414` 父 run 不属该会话、`:602` 名册缺件、`:617` 账本缺件。
// 命不中 HTTP 的两处（`admin.js` 自助改密的 `unauthorized` 两条）在文件末尾以直调钉 `en` 与 `httpStatus`。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import * as delegation from '../src/delegation.js';
import * as admin from '../src/admin.js';
import { FakePool } from './fake-pool.js';

const SELF_UID = process.getuid?.() ?? 1000;
const SELF_GID = process.getgid?.() ?? 1000;

const ADMIN = {
  id: 'a0000000-0000-4000-8000-00000000000a', login: 'root', display_name: 'Root',
  role: 'admin', fde_name: 'alice', auth_source: 'local', status: 'active',
};
const ADMIN_TOKEN = 'tok-1031d-admin';

const SESSION_A = '10000000-0000-4000-8000-00000000000a';
// issue #1086 评审必修⑤（nit1）：这里原先写的是 `…000z`（**不是合法 UUID**）⇒ 第二个请求实际被
// `delegation.js:401` 的**形状非法**分支接住，名字里的「会话查不到」根本没覆盖到。
// 换成一个形状合法、但**不在夹具 `chatSessions` 里**的 id ⇒ 真走到「查无会话」那条 404。
const SESSION_GONE = '90000000-0000-4000-8000-0000000000ff';
const PARENT_RUN = '20000000-0000-4000-8000-00000000000a';
const RUN_NOT_IN_SESSION = '20000000-0000-4000-8000-00000000000b';
const CHILD = 'sub-30000000-0000-4000-8000-00000000000c';
/** 名册里没有的子：`FdePool` 对它（非 CHILD 的子会话 uuid）SINGLE_CHILD 返回空行 → not_in_roster。 */
const CHILD_NOT_ROSTERED = 'sub-90000000-0000-4000-8000-000000000009';
/** `FdePool` 的父 run 行：`runId` 归属会话 `SESSION_A`。 */
const PARENT_RUN_ROW = { id: PARENT_RUN, session_id: SESSION_A, status: 'running' };

async function hit(base, { method = 'GET', p, cookie, ct = 'application/json', body }) {
  const headers = {};
  if (ct) headers['content-type'] = ct;
  if (cookie) headers['cookie'] = cookie;
  const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
  const res = await fetch(base + p, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON：留 null */ }
  return { status: res.status, error: json?.error };
}

/** 两腿：`locale=en` 出英文、缺省出中文；其余（码、状态、错误体键集合）逐字相同。 */
async function twoLeg(s, req, { code, enMsg, zhMsg, http }) {
  const en = await hit(s.base, { ...req, cookie: `${req.cookie}; locale=en` });
  assert.ok(en.error, `en 腿应返回错误信封：${req.method} ${req.p}`);
  assert.equal(en.status, http, `en 腿 httpStatus 语义变了：${req.p}`);
  assert.equal(en.error.code, code, `en 腿 code 不符：${req.p}`);
  assert.equal(en.error.message, enMsg, `en 腿文案不符：${req.p}`);
  assert.ok(!('en' in en.error), `en 不得出现在错误体（en 腿）：${req.p}`);

  const zh = await hit(s.base, { ...req });
  assert.ok(zh.error, `缺省腿应返回错误信封：${req.method} ${req.p}`);
  assert.equal(zh.status, http, `缺省腿 httpStatus 语义变了：${req.p}`);
  assert.equal(zh.error.code, code, `缺省腿 code 不符：${req.p}`);
  assert.equal(zh.error.message, zhMsg, `缺省腿文案不符：${req.p}`);
  assert.ok(!('en' in zh.error), `en 不得出现在错误体（缺省腿）：${req.p}`);

  assert.deepEqual(Object.keys(en.error).sort(), Object.keys(zh.error).sort(),
    `两腿错误体键集合不同：${req.p}`);
  return { en, zh };
}

function baseConfig(userspace) {
  return {
    cookie: cookieSettings('dev-1031d', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    loginRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 100, maxEntries: 10000 },
    kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128, maxPasswordLength: 256,
    totp: { issuer: 'erix-station-test', digits: 6, period: 30, window: 1 },
    dockerHost: 'tcp://127.0.0.1:1',
    staticDir: fs.mkdtempSync(path.join(os.tmpdir(), 'station-1031d-static-')),
    userSpaceRoot: userspace, fdeUid: SELF_UID, fdeGid: SELF_GID, fileUploadMaxBytes: 32 * 1024 * 1024,
    traefikDynamicDir: fs.mkdtempSync(path.join(os.tmpdir(), 'station-1031d-tls-')),
  };
}

/**
 * `FdePool`：认两条本单要用的查询——
 *   · `SELECT id FROM users WHERE fde_name = $1 …`（`llm.js` 的 FDE 查找）：`alice` 给一行、别的给空；
 *   · 委派那三条（属主会话 / 会话×users×runs join / `fde_name` 回查）——拄自
 *     `market-delegation-messages-i18n.test.js` 的 `DelegationPool`，否则会被 `fetchSession` 的 404 先接住。
 * 其余回落 `FakePool`（未识别 SELECT ⇒ 空行 ⇒ 「配置不存在」等分支）。
 */
class FdePool extends FakePool {
  constructor({ runs = [] } = {}) {
    super({ users: [ADMIN] });
    this.chatSessions = [{ id: SESSION_A, user_id: ADMIN.id, status: 'active' }];
    this.runs = runs; // [{ id, session_id, status }]
    this.sessions.push({
      id: 'ls-admin', user_id: ADMIN.id, token_hash: auth.hashToken(ADMIN_TOKEN),
      created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000), last_seen_at: new Date(), revoked_at: null,
    });
  }

  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT id FROM users WHERE fde_name = $1')) {
      return { rows: params[0] === ADMIN.fde_name ? [{ id: ADMIN.id }] : [] };
    }
    // 委派：会话×users×runs 的 join（`delegation.js#resolveScopeWithRunStatus`）。
    if (s.includes('AS run_status')) {
      const sess = this.chatSessions.find((x) => x.id === params[0]);
      if (!sess) return { rows: [] };
      const run = params[1] == null ? null : this.runs.find((r) => r.id === params[1] && r.session_id === sess.id);
      return {
        rows: [{
          id: sess.id, user_id: sess.user_id, status: sess.status, fde_name: ADMIN.fde_name,
          run_id: run ? run.id : null, run_status: run ? run.status : null,
        }],
      };
    }
    // ── DB 读侧子联表 + 探针（抢在 fetchSession 前：子 SELECT 也含 `FROM chat_sessions s`）。
    // 本文件不写文件；名册缺件用 CHILD_NOT_ROSTERED、账本缺件用 CHILD（SINGLE 命中、探针 0 行）。
    if (s.includes('AS child_session_id') && s.includes('parent_session_id = $2')) {
      const childSessionId = CHILD.slice('sub-'.length);
      const [cid, sid] = params;
      return { rows: cid === childSessionId && sid === SESSION_A
        ? [{ child_session_id: childSessionId, parent_run_id: PARENT_RUN, cwd: '/w', run_id: 'rc', model: 'm', termination: { reason: 'end_turn' }, status: 'finished', error: null, queued_at: new Date(1000), started_at: new Date(1100), ended_at: new Date(2000), parent_session_id: SESSION_A }] : [] };
    }
    if (s.includes('AS child_session_id') && s.includes('parent_session_id = $1')) {
      return { rows: [] };
    }
    if (s.includes('octet_length') || s.includes('transcript_key')) {
      return { rows: [] }; // 账本不存在 → no_transcript
    }
    // 委派：属主校验（`delegation.js` 直接复用 `sessions.js#fetchSession`）。
    if (s.includes('FROM chat_sessions s')) {
      const row = this.chatSessions.find((x) => x.id === params[0]);
      return { rows: row ? [{ ...row, project_id: null, cwd: '~/projects/p', title: '', title_source: 'auto', model: null, last_seq: 0 }] : [] };
    }
    if (s.includes('fde_name FROM users')) {
      return { rows: [{ fde_name: ADMIN.fde_name }] };
    }
    // 委派：父 run 归属（`delegation.js#resolveScope`）——不补这条会被它的 404（无 details）先接住。
    if (s.includes('FROM runs WHERE id = $1 AND session_id = $2')) {
      return { rows: this.runs.some((r) => r.id === params[0] && r.session_id === params[1]) ? [{ '?column?': 1 }] : [] };
    }
    return super.query(sql, params);
  }
}

async function startServer({ runs, pool } = {}) {
  const userspace = fs.mkdtempSync(path.join(os.tmpdir(), 'station-1031d-space-'));
  const config = baseConfig(userspace);
  const server = createServer({
    pool: pool ?? new FdePool({ runs }), config, docker: null, llmGateway: null,
    log: { error: () => {}, warn: () => {}, log: () => {}, debug: () => {} },
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    adminCookie: `${config.cookie.name}=${ADMIN_TOKEN}`,
    userspace,
    close: () => new Promise((res) => server.close(res))
      .finally(() => fs.rmSync(userspace, { recursive: true, force: true })),
  };
}

// ── `llm.js`（管理面 LLM 端点）─────────────────────────────────────────────────

test('#1031·LLM·FDE 不存在（GET /api/admin/fdes/:fde/llm → 404，llm.js:1462）', async () => {
  const s = await startServer();
  try {
    await twoLeg(s, { p: '/api/admin/fdes/ghost/llm', cookie: s.adminCookie, ct: null }, {
      code: 'not_found', http: 404, enMsg: 'not found', zhMsg: '不存在',
    });
  } finally { await s.close(); }
});

test('#1031·LLM·FDE 不存在（GET …/llm/budget 与 …/llm/usage → 404，llm.js:1605/1648）', async () => {
  const s = await startServer();
  try {
    await twoLeg(s, { p: '/api/admin/fdes/ghost/llm/budget', cookie: s.adminCookie, ct: null }, {
      code: 'not_found', http: 404, enMsg: 'not found', zhMsg: '不存在',
    });
    await twoLeg(s, { p: '/api/admin/fdes/ghost/llm/usage?days=30', cookie: s.adminCookie, ct: null }, {
      code: 'not_found', http: 404, enMsg: 'not found', zhMsg: '不存在',
    });
  } finally { await s.close(); }
});

test('#1031·LLM·无生效绑定（GET /api/admin/fdes/alice/llm/budget → 404，llm.js:1608）', async () => {
  const s = await startServer();
  try {
    await twoLeg(s, { p: '/api/admin/fdes/alice/llm/budget', cookie: s.adminCookie, ct: null }, {
      code: 'not_found', http: 404, enMsg: 'no active litellm binding', zhMsg: '没有生效的 LiteLLM 绑定',
    });
  } finally { await s.close(); }
});

// ── `delegation.js`（子 run 名册与账本）───────────────────────────────────────

test('#1031·委派·会话不存在（形状非法 / 会话查不到 → 404，delegation.js:401 与 http.js#decodeUuid、sessions.js#fetchSession 同口径）', async () => {
  const s = await startServer();
  try {
    await twoLeg(s, {
      p: `/api/sessions/not-a-uuid/delegates?runId=${PARENT_RUN}`, cookie: s.adminCookie, ct: null,
    }, { code: 'not_found', http: 404, enMsg: 'session not found', zhMsg: '会话不存在' });
    await twoLeg(s, {
      p: `/api/sessions/${SESSION_GONE}/delegates?runId=${PARENT_RUN}`, cookie: s.adminCookie, ct: null,
    }, { code: 'not_found', http: 404, enMsg: 'session not found', zhMsg: '会话不存在' });
    // 形状非法那条（nit1 补的回归锚）：与上面同文案，但走的是 `SESSION_ID_RE` 分支、不进 SQL。
    await twoLeg(s, {
      p: `/api/sessions/not-a-uuid-either/delegates?runId=${PARENT_RUN}`, cookie: s.adminCookie, ct: null,
    }, { code: 'not_found', http: 404, enMsg: 'session not found', zhMsg: '会话不存在' });
  } finally { await s.close(); }
});

test('#1031·委派·父 run 不属该会话（runId 合法但归属查不到 → 404，delegation.js:381 与 activity=1 的 :414）', async () => {
  const s = await startServer();
  try {
    await twoLeg(s, {
      p: `/api/sessions/${SESSION_A}/delegates?runId=${RUN_NOT_IN_SESSION}`, cookie: s.adminCookie, ct: null,
    }, { code: 'not_found', http: 404, enMsg: 'delegate not found', zhMsg: '子 run 不存在' });
    // `activity=1` 走另一条前置（`resolveScopeWithRunStatus`）⇒ 同一个文案的另一抛点 :414。
    await twoLeg(s, {
      p: `/api/sessions/${SESSION_A}/delegates?runId=${RUN_NOT_IN_SESSION}&activity=1`, cookie: s.adminCookie, ct: null,
    }, { code: 'not_found', http: 404, enMsg: 'delegate not found', zhMsg: '子 run 不存在' });
  } finally { await s.close(); }
});

test('#1031·委派·名册缺件（父 run 在、名册文件没有这个子 run → 404 + details.reason，delegation.js:602）', async () => {
  const s = await startServer({ runs: [PARENT_RUN_ROW] });
  try {
    const req = {
      p: `/api/sessions/${SESSION_A}/delegates/${CHILD_NOT_ROSTERED}?runId=${PARENT_RUN}`, cookie: s.adminCookie, ct: null,
    };
    const { en } = await twoLeg(s, req, {
      code: 'not_found', http: 404, enMsg: 'delegate not found', zhMsg: '子 run 不存在',
    });
    assert.equal(en.error.details.reason, 'not_in_roster', 'details.reason 不随 locale 变');
  } finally { await s.close(); }
});

test('#1031·委派·账本缺件（名册有件、账本文件不在 → 404，delegation.js:617）', async () => {
  const s = await startServer({ runs: [PARENT_RUN_ROW] });
  try {
    const roster = path.join(s.userspace, ADMIN.fde_name, 'home', 'delegation', 'roster', PARENT_RUN);
    fs.mkdirSync(roster, { recursive: true });
    fs.writeFileSync(path.join(roster, `${CHILD}.json`), JSON.stringify({ state: 'done' }));
    const req = {
      p: `/api/sessions/${SESSION_A}/delegates/${CHILD}?runId=${PARENT_RUN}`, cookie: s.adminCookie, ct: null,
    };
    const { en } = await twoLeg(s, req, {
      code: 'not_found', http: 404, enMsg: 'delegate transcript not found', zhMsg: '子 run 账本不存在',
    });
    assert.equal(en.error.details.reason, 'no_transcript', 'details.reason 不随 locale 变');
    assert.ok(delegation.DELEGATE_TRANSCRIPT_MAX_BYTES > 0);
  } finally { await s.close(); }
});

// ── 直调：`admin.js` 自助改密的两条 `unauthorized` 从 HTTP 命不中（`currentSessionId` 恒有值、
//    以及 UPDATE ... RETURNING 要走到才有空行），故直调钉「中文 + `en` 对 + 401」形状不变。
test('#1031·管理面·自助改密缺会话 id ⇒ 401 未认证（admin.js:1141/1190 的 en 对）', async () => {
  const err = await admin.changeOwnPassword(new FakePool({ users: [ADMIN] }), ADMIN.id, 'old-pw', 'new-pw-9', {})
    .then(() => null, (e) => e);
  assert.ok(err instanceof admin.AdminError, '缺 currentSessionId 应抛 AdminError');
  assert.equal(err.code, 'unauthorized');
  assert.equal(err.httpStatus, 401, 'httpStatus 一字不动');
  assert.equal(err.message, '未认证');
  assert.equal(err.en, 'unauthorized');
});

// ---------------------------------------------------------------------------
// #1031 第 4 片·补漏：手搓错误对象（`new Error` + `err.code`/`err.httpStatus`）不走 AdminError 类，
// `en` 必须自己挂。这两条 `last_admin` 是 provisioner / offboarding 抛的。
// ⚠ 口径更正（#1086 必修⑤ nit2）：**只有 `provisioner.js` 那条走 `http.js` 的 `err.code === 'last_admin'`
//   分支**（provision 是同步 HTTP 端点）；`offboarding.js` 那条是**异步下线队列**里抛的，
//   它经 `saveFailure` 落 `fde_offboarding.last_error`，再由 `offboardingStatus` 的 DTO 原样返回，
//   **不经过那个 HTTP 分支**（它的英文腿见必修②的 `errorEn`）。本用例只扫源码，不验透传；
//   透传的真请求见文件末尾那条 provision 端点用例。
// 少了 `err.en` 时：中文管理员看到英文原文（就是修之前的状态）。
// ---------------------------------------------------------------------------

test('#1031 手搓 last_admin（provisioner / offboarding）自带中文 + en 对', () => {
  for (const [file, zhFragment, enFragment] of [
    ['provisioner.js', '没有 active 管理员', 'this is the last active administrator'],
    ['offboarding.js', '没有 active 管理员', 'this is the last active administrator'],
  ]) {
    // 相对 import.meta 解析（原来写 cwd 相对 'portal/src'：`cd portal && node --test` 下直接 ENOENT）。
    const src = fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    const at = src.indexOf("err.code = 'last_admin'");
    assert.ok(at > 0, `${file} 应有 last_admin 手搓错误`);
    // 往前 6 行内必须同时出现中文 message 与 err.en
    const window = src.slice(Math.max(0, at - 700), at);
    assert.match(window, new RegExp(zhFragment), `${file} 的 last_admin 中文腿`);
    assert.match(window, /err\.en = /, `${file} 的 last_admin 必须挂 err.en（否则中文管理员看英文）`);
    assert.match(window, new RegExp(enFragment), `${file} 的 last_admin 英文腿`);
  }
});

// ---------------------------------------------------------------------------
// #1086 评审必修⑤（nit2）：上面那条只**扫源码文本**，扫不出「`http.js:3094` 有没有真把 `err.en`
// 透下去」。这里打一条**真请求**：
//   `POST /api/admin/fdes/alice/provision` 走 `onboardFde` 的**只读预判**
//   （`provisioner.js:1133` → `git-credential.js#assertNotLastActiveAdminOnDeactivate`，抛带 `en` 的
//   `GitCredentialError('last_admin')`）⇒ `http.js` 的 `err.code === 'last_admin'` 分支重包成
//   `HttpError` 时必须把 `en` 带上。该预判在任何副作用（IPAM 分配、容器 INSERT）之前 ⇒ 不需要 docker。
// 少了那行 `en: err.en` 时：`locale=en` 的管理员拿到中文（就是修之前的状态）。
// ---------------------------------------------------------------------------

/** provision 端点专用的最小夹具（只认 `onboardFde` 到预判之前那四条 SELECT）。 */
const GIT_HOST_ID = 'b0000000-0000-4000-8000-00000000000b';
const LAST_ADMIN_ZH = '这是最后一名 active 管理员，撤销/未配置凭据会把他移出 active admin 集合（管理台将无人可进）';
const LAST_ADMIN_EN = 'this is the last active administrator, so removing its credential (which deactivates the account) would leave no one in the admin console';

class ProvisionPool extends FakePool {
  constructor() {
    super({ users: [ADMIN] });
    this.sessions.push({
      id: 'ls-admin-provision', user_id: ADMIN.id, token_hash: auth.hashToken(ADMIN_TOKEN),
      created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000), last_seen_at: new Date(), revoked_at: null,
    });
  }

  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    // `provisioner.js#onboardFde` 的用户查找。
    if (s.startsWith('SELECT id, fde_name, login, status FROM users WHERE fde_name = $1')) {
      return { rows: params[0] === ADMIN.fde_name
        ? [{ id: ADMIN.id, fde_name: ADMIN.fde_name, login: ADMIN.login, status: 'active' }] : [] };
    }
    // git 主机：`per_fde_pat` 且已启用 ⇒ 下面要对齐凭据。
    if (s.startsWith('SELECT id, provider, base_url, admin_key, mode, enabled FROM git_hosts WHERE id = $1')) {
      return { rows: [{ id: params[0], provider: 'gitea', base_url: 'http://git.example.test/', admin_key: 'k', mode: 'per_fde_pat', enabled: true }] };
    }
    // 没有任何 git 账户（无 remote_login / token_ref）⇒ 会把 active admin 翻成 awaiting_credential。
    if (s.startsWith('SELECT git_host_id, remote_login, token_ref FROM fde_git_accounts WHERE fde_id = $1')) {
      return { rows: [] };
    }
    // `assertNotLastActiveAdminOnDeactivate` 的只读计数：唯一 active admin（others=0）⇒ 报 last_admin。
    if (s.includes('::int AS others')) {
      return { rows: [{ is_admin: true, status: 'active', others: 0 }] };
    }
    return super.query(sql, params);
  }
}

test('#1086 真请求·provision 的 last_admin：http.js 重包时必须透传 err.en（:3094）', async () => {
  const s = await startServer({ pool: new ProvisionPool() });
  try {
    await twoLeg(s, {
      method: 'POST',
      p: `/api/admin/fdes/${ADMIN.fde_name}/provision`,
      cookie: s.adminCookie,
      body: { git_host_id: GIT_HOST_ID },
    }, {
      code: 'last_admin', http: 409, enMsg: LAST_ADMIN_EN, zhMsg: LAST_ADMIN_ZH,
    });
    // details 不随 locale 变（透传口径与上片一致）。
    const en = await hit(s.base, {
      method: 'POST', p: `/api/admin/fdes/${ADMIN.fde_name}/provision`,
      cookie: `${s.adminCookie}; locale=en`, body: { git_host_id: GIT_HOST_ID },
    });
    assert.equal(en.error.details.userId, ADMIN.id, 'details.userId 必须透传');
    assert.equal(en.error.details.host, 'git.example.test', 'details.host 必须透传');
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------
// #1086 评审阻断项：`http.js` 的 provision 兜底以前把 `err.en` 丢掉 ⇒ `onboardFde` 里那些**已带
// 英文对**的错误（`GitMintError` 等）在 `locale=en` 下只会出中文（英文管理员看中文 = 回归）。
// 现在按 `last_admin` 分支同样式透传：码 / 状态 / message 一字不动，只多一条英文腿。
// ---------------------------------------------------------------------------

class MintFailurePool extends ProvisionPool {
  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    // 让上面那四条 SELECT 落到「不需要 git 主机」的路径：用户查到，但 git 主机行缺失
    // ⇒ `onboardFde` 抛 `git host does not exist`（不带 en，验缺 en 时行为不变）。
    if (s.startsWith('SELECT id, provider, base_url, admin_key, mode, enabled FROM git_hosts WHERE id = $1')) {
      return { rows: [] };
    }
    return super.query(sql, params);
  }
}

test('#1086 真请求·provision 兜底（provision_failed）：有 en 就透传，没 en 照旧出中文', async () => {
  const s = await startServer({ pool: new MintFailurePool() });
  try {
    // 没带 en 的普通失败：两腿同文案（行为与改前逐字相同）。
    await twoLeg(s, {
      method: 'POST',
      p: `/api/admin/fdes/${ADMIN.fde_name}/provision`,
      cookie: s.adminCookie,
      body: { git_host_id: GIT_HOST_ID },
    }, {
      code: 'provision_failed', http: 500,
      enMsg: 'git host does not exist', zhMsg: 'git host does not exist',
    });
  } finally { await s.close(); }
});

// 带 en 的抛点（本单的核心判据：Git 代铸失败）——`GitMintError` 在 `http.js` 没有专支，
// 以前被包成 500 后 `en` 丢失。这里用真请求钉：`locale=en` ⇒ 英文，缺省 ⇒ 中文。
class GitMintFailurePool extends ProvisionPool {
  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('::int AS others')) {
      // 把「唯一 active admin」的预判改成抛一个**带 en 的** GitMintError（代铸失败的形状）。
      const { GitMintError } = await import('../src/git-mint.js');
      throw new GitMintError('git_host_request_failed', 'gitea API 请求失败（HTTP 502）', {
        en: 'gitea API request failed (HTTP 502)',
      });
    }
    return super.query(sql, params);
  }
}

test('#1086 真请求·Git 代铸失败：英文管理员看到英文（不再是中文）', async () => {
  const s = await startServer({ pool: new GitMintFailurePool() });
  try {
    await twoLeg(s, {
      method: 'POST',
      p: `/api/admin/fdes/${ADMIN.fde_name}/provision`,
      cookie: s.adminCookie,
      body: { git_host_id: GIT_HOST_ID },
    }, {
      code: 'provision_failed', http: 500,
      enMsg: 'gitea API request failed (HTTP 502)',
      zhMsg: 'gitea API 请求失败（HTTP 502）',
    });
  } finally { await s.close(); }
});
