/**
 * issue #986 片 D：登录失败审计（`portal/src/login-audit.js`）。
 *
 * 两类用例：
 *   1) 单元：直接打 `recordLoginFailure` / `resetLoginFailure`，用记录型假池（照
 *      `audit-coverage-writes.test.js` 的 `RecorderPool`）捕获「真正发给 DB 的 INSERT + 参数」，
 *      逐字面量钉 action / target / details 形状、去重语义、有界、红线（不记口令/验证码）。
 *   2) HTTP：`createServer` + `FakePool`（照 `http.test.js` 的既有写法）——口令错一次 ⇒ 401
 *      且 `audit_log` 多一行 `auth.login_failed`。
 *
 * 不连真库（docs/testing.md §2.1：注入假池，SQL 能否被 PG 执行由带 `TEST_DATABASE_URL` 的用例兜底）。
 */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  recordLoginFailure,
  resetLoginFailure,
  resetLoginAuditForTest,
  __size,
  __drain,
  LOGIN_FAILURE_LIMITS,
} from '../src/login-audit.js';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import { FakePool } from './fake-pool.js';

const QUIET_LOG = { log() {}, warn() {}, error() {} };

/** 记录所有 `query` 调用的假池（照 `audit-coverage-writes.test.js` 的 `RecorderPool`）。 */
class RecorderPool {
  constructor(handler) {
    this.handler = handler;
    this.calls = [];
  }

  async query(sql, params = []) {
    this.calls.push({ sql, params });
    return this.handler ? this.handler(sql, params, this.calls) : { rows: [] };
  }
}

/** 找到「写 audit_log」的语句（本模块只有 best-effort 单条 INSERT）。 */
function auditCalls(pool) {
  return pool.calls.filter((c) => /INSERT INTO audit_log/.test(c.sql));
}
/** 把某条 audit INSERT 的参数解成 {actorId, action, target, details(已 parse)}。 */
function decodeAudit(call) {
  const [actorId, action, target, detailsJson] = call.params;
  return { actorId, action, target, detailsJson, details: JSON.parse(detailsJson) };
}

// 模块级去重表会跨用例残留：每条用例开头清空（`__size()` 断言的「有界」也依赖干净起点）。
beforeEach(() => resetLoginAuditForTest());

test('四个 reason 各一条：action / target / actor_id=null / details 恰为 {reason, suppressed_count:0}', async () => {
  for (const reason of ['invalid_credentials', 'totp_invalid', 'email_code_invalid', 'rate_limited']) {
    resetLoginAuditForTest();
    const pool = new RecorderPool();
    await recordLoginFailure({ pool, log: QUIET_LOG, login: 'alice', ip: '1.2.3.4', reason, now: 1000 });
    await __drain();
    const audits = auditCalls(pool);
    assert.equal(audits.length, 1, `${reason}：应恰好写一条 audit_log`);
    const a = decodeAudit(audits[0]);
    assert.equal(a.actorId, null, `${reason}：未认证 ⇒ actor_id 为 null`);
    assert.equal(a.action, 'auth.login_failed');
    assert.equal(a.target, 'alice');
    assert.deepEqual(a.details, { reason, suppressed_count: 0 });
  }
});

test('totp_replay 也是合法 reason（重放信号，与 totp_invalid 并列）', async () => {
  const pool = new RecorderPool();
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'bob', ip: '5.6.7.8', reason: 'totp_replay', now: 1000 });
  await __drain();
  const a = decodeAudit(auditCalls(pool)[0]);
  assert.equal(a.action, 'auth.login_failed');
  assert.deepEqual(a.details, { reason: 'totp_replay', suppressed_count: 0 });
});

test('防刷：同一 login+IP 连打 20 次 ⇒ 账上恰好 2 条，第 2 条 suppressed_count=9', async () => {
  const pool = new RecorderPool();
  // now 每次 +1ms：既不跨 10 分钟窗口，也不满足「距上次入账 ≥ 60s」，只让「首条 / 每再满 10 次」生效。
  for (let i = 0; i < 20; i++) {
    await recordLoginFailure({ pool, log: QUIET_LOG, login: 'alice', ip: '1.2.3.4', reason: 'invalid_credentials', now: 1_000_000 + i });
  }
  await __drain();
  const audits = auditCalls(pool);
  // 语义写死：去重条件 ② 是「自上次入账再满 10 次」（入账后计数归零），故 20 次落在**第 1 次与第 11 次**
  //（第 1 次之后的第 10 次失败），**恰好 2 条**——这正对应工单「第 1 次 + 第 10 次」的意图；
  // 第 2 条合并了第 2..10 次共 **9** 条 ⇒ suppressed_count=9（对应工单写的 8~9 中的 9 这一支）。
  assert.equal(audits.length, 2, '20 次 rapid 失败 ⇒ 恰好 2 条');
  assert.deepEqual(decodeAudit(audits[0]).details, { reason: 'invalid_credentials', suppressed_count: 0 });
  assert.deepEqual(decodeAudit(audits[1]).details, { reason: 'invalid_credentials', suppressed_count: 9 });
});

test('成功清零：失败 1 次 → resetLoginFailure → 再失败 1 次 ⇒ 账上 2 条（重新从第 1 次起算）', async () => {
  const pool = new RecorderPool();
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'alice', ip: '1.2.3.4', reason: 'invalid_credentials', now: 900_000 });
  resetLoginFailure('alice', '1.2.3.4');
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'alice', ip: '1.2.3.4', reason: 'invalid_credentials', now: 900_001 });
  await __drain();
  const audits = auditCalls(pool);
  assert.equal(audits.length, 2, '成功清键后下一次失败重新记（否则被去重吃掉）');
  // 两条都应是「第 1 次」形态（suppressed_count=0），证明计数确实被 reset 归零。
  assert.deepEqual(decodeAudit(audits[0]).details, { reason: 'invalid_credentials', suppressed_count: 0 });
  assert.deepEqual(decodeAudit(audits[1]).details, { reason: 'invalid_credentials', suppressed_count: 0 });
});

test('不同 IP 不互相去重：同 login 两个 ip 各 1 次 ⇒ 2 条', async () => {
  const pool = new RecorderPool();
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'alice', ip: '1.2.3.4', reason: 'invalid_credentials', now: 5000 });
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'alice', ip: '9.9.9.9', reason: 'invalid_credentials', now: 5000 });
  await __drain();
  assert.equal(auditCalls(pool).length, 2, '去重键含 ip ⇒ 不同源各记一条');
});

test('红线：details 的 JSON 里只有 {reason, suppressed_count}，不含口令/验证码等敏感串', async () => {
  const pool = new RecorderPool();
  const SECRET = 'hunter2-topsecret-totp-9931';
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'alice', ip: '1.2.3.4', reason: 'invalid_credentials', now: 6000 });
  await __drain();
  const call = auditCalls(pool)[0];
  const a = decodeAudit(call);
  // 键集合封闭：只有 reason + suppressed_count，给不了口令/验证码留位置。
  assert.deepEqual(Object.keys(a.details).sort(), ['reason', 'suppressed_count']);
  // 整条 INSERT 的参数里（除 target=login 这个既定值外）不得出现哨兵口令串。
  const serialized = JSON.stringify(call.params);
  assert.ok(!serialized.includes(SECRET), 'audit 参数绝不含口令/验证码哨兵串');
  assert.ok(!call.params.some((p) => typeof p === 'string' && p.includes(SECRET)));
});

test('有界：造 MAX+2 个不同键 ⇒ 去重表封顶（__size() ≤ MAX_ENTRIES），不无限增长', async () => {
  const pool = new RecorderPool();
  const MAX = LOGIN_FAILURE_LIMITS.MAX_ENTRIES;
  assert.equal(MAX, 5000, '上限常量按里程碑 2 定为 5000');
  // 同一个 now ⇒ 没有「已过期」项可清 ⇒ 触发的是「到顶 FIFO 淘汰最旧」这条兜底路径。
  for (let i = 0; i < MAX + 2; i++) {
    await recordLoginFailure({ pool, log: QUIET_LOG, login: `u${i}`, ip: '1.1.1.1', reason: 'rate_limited', now: 7000 });
  }
  assert.ok(__size() <= MAX, `__size()=${__size()} 必须 ≤ MAX_ENTRIES=${MAX}`);
});

// ── HTTP 级：口令错一次 ⇒ 401 且 audit_log 多一行 auth.login_failed ──────────

test('HTTP：口令错 ⇒ 401 且写一行 auth.login_failed（details 不含口令）', async () => {
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-audit-static-'));
  const rightPassword = 'right-pw-please';
  const wrongPassword = 'wrong-secret-12345';
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
    auth_source: 'local', status: 'active',
    password_hash: await auth.hashPassword(rightPassword),
    totp_secret: null, last_totp_step: null,
  };
  const pool = new FakePool({ users: [user] });
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, perTokenMaxFailures: 5, maxEntries: 10000 },
    kdfConcurrency: 2,
    kdfQueueLimit: 100,
    kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128,
    maxPasswordLength: 256,
    staticDir,
  };
  const server = createServer({ pool, config, llmGateway: { async listCredentials() { return { credentials: [] }; }, async listModels() { return { data: [] }; } } });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const before = pool.audit.filter((a) => a.action === 'auth.login_failed').length;
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password: wrongPassword }),
    });
    assert.equal(res.status, 401, '口令错 ⇒ 401');
    await __drain();
    const failed = pool.audit.filter((a) => a.action === 'auth.login_failed');
    assert.equal(failed.length, before + 1, 'audit_log 应多恰好一行 auth.login_failed');
    const row = failed[failed.length - 1];
    assert.equal(row.target, 'alice');
    const details = typeof row.details === 'string' ? JSON.parse(row.details) : row.details;
    assert.equal(details.reason, 'invalid_credentials');
    assert.equal(details.suppressed_count, 0);
    const serialized = JSON.stringify(row.details);
    assert.ok(!serialized.includes(wrongPassword), 'audit details 绝不含明文口令');
  } finally {
    await new Promise((res) => server.close(res));
    fs.rmSync(staticDir, { recursive: true, force: true });
  }
});

// ── 新增：容量淘汰 / 控制字符 / __drain() ────────────────────────────────────

test('容量淘汰：FIFO 只淘汰最旧一批，不牵连其他键（vs 旧 clear() 会清空全部）', async () => {
  const pool = new RecorderPool();
  const MAX = LOGIN_FAILURE_LIMITS.MAX_ENTRIES;
  // 造满 MAX 个键，每个第 1 次即入账，用固定 now 避免过期。
  for (let i = 0; i < MAX; i++) {
    await recordLoginFailure({ pool, log: QUIET_LOG, login: `u${i}`, ip: '1.1.1.1', reason: 'rate_limited', now: 7000 });
  }
  assert.equal(__size(), MAX, '刚好填满，尚未触发淘汰');
  // 再加 1 个新键 ⇒ 触发 FIFO 淘汰（最旧的先走）。
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'newcomer', ip: '1.1.1.1', reason: 'rate_limited', now: 7000 });
  await __drain();
  const size = __size();
  assert.ok(size <= MAX, `size=${size} 必须 ≤ MAX=${MAX}`);
  assert.ok(size > MAX * 0.8, `size=${size} 应 > MAX*0.8=${MAX * 0.8}（FIFO 只淘汰一批，不是全部）`);
  // 最早那个键已被淘汰：再次 recordLoginFailure 它应该是「第 1 次」并立刻入账。
  const before = auditCalls(pool).length;
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'u0', ip: '1.1.1.1', reason: 'rate_limited', now: 7000 });
  await __drain();
  const after = auditCalls(pool).length;
  assert.equal(after, before + 1, 'u0 被淘汰后重新从第 1 次起算，应立刻入账');
  // 但未被淘汰的键仍保留计数：u4999 不应重新入账。
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'u4999', ip: '1.1.1.1', reason: 'rate_limited', now: 7000 });
  await __drain();
  assert.equal(auditCalls(pool).length, after, 'u4999 仍在表中（计数=2），被去重吃掉，不写新行');
});

test('控制字符过滤：login 带 \\u0000/\\u001f 时被规范化，去重键与 target 同用规范化值', async () => {
  const pool = new RecorderPool();
  // 'a\u0000b\u001f' → auditLogin → 'ab'
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'a\u0000b\u001f', ip: '1.2.3.4', reason: 'invalid_credentials', now: 8000 });
  await __drain();
  const audits = auditCalls(pool);
  assert.equal(audits.length, 1);
  const a = decodeAudit(audits[0]);
  assert.equal(a.target, 'ab', 'target 应为去控制字符后的值');
  // 同 IP + login='ab' 应与上面的键完全相同（共享计数），不写新行。
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'ab', ip: '1.2.3.4', reason: 'invalid_credentials', now: 8001 });
  await __drain();
  assert.equal(auditCalls(pool).length, 1, '规范化后同一键 ⇒ 去重生效，不写第二条');
  // resetLoginFailure('ab', ip) 应能清掉 'a\u0000b\u001f' 的键（二者规范化后相同）。
  resetLoginFailure('ab', '1.2.3.4');
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'a\u0000b\u001f', ip: '1.2.3.4', reason: 'invalid_credentials', now: 8002 });
  await __drain();
  assert.equal(auditCalls(pool).length, 2, 'resetLoginFailure(‘ab’) 清掉了 a\u0000b\u001f 的键 ⇒ 重新从第 1 次起算');
});

test('__drain()：fire-and-forget 后 await __drain() 可看到写入', async () => {
  const pool = new RecorderPool();
  // recordLoginFailure 现在「入队即返回」，不阻塞；此时 INSERT 尚未执行。
  await recordLoginFailure({ pool, log: QUIET_LOG, login: 'drain-test', ip: '9.8.7.6', reason: 'invalid_credentials', now: 9000 });
  // fire-and-forget：此时 DB 写可能还没跑完（取决于微任务调度）。
  // 等待链尾确保写入完成。
  await __drain();
  const audits = auditCalls(pool);
  assert.equal(audits.length, 1, '__drain() 后应能看到写入');
  const a = decodeAudit(audits[0]);
  assert.equal(a.target, 'drain-test');
  assert.equal(a.action, 'auth.login_failed');
});
