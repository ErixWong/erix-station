// issue #1081：`chat_sessions.model` 接上线——改成**按 FDE 绑定派生**（读时子查询），并删掉写入侧。
//
// 唯一真相源 = `fde_llm_bindings.main_model_name`（`fde_id` 就是 `user.id`）。这个值回答的是
// 「**下一个 run 会用哪个模型**」，不是「当前这个 run 正在用哪个」：
//   * run 内部永不变 —— `runner/worker.js:650` 的 `resolveRunModel` 在 run 开始处算一次、只塞进
//     引擎 config（`:718`），引擎每轮 LLM 调用复用它 ⇒ 长 run 全程锁在 RUN_START 那一刻的快照上；
//   * 下一个 run 生效 —— 心跳默认 15000ms（`runner/agentd.js:62` 的 `ERIX_HEARTBEAT_MS`）⇒
//     改绑定后最多 15s，下一个 RUN_START 带新名；
//   * run 进行中改绑定后端直接拒（`portal/src/llm.js` 的 `409 active_run_conflict`，需 `force=true`）。
// 「当前 run 正在用哪个」前端拿不到实时真值：`runs.model`（#1088，迁移 0057）是 **claim 时刻的快照**、
// 不是 runner 回报的真值，而 `run_start` 也不在 SSE 白名单 ⇒ 运行中的模型从不以实时事件到达前端。
//
// 隔离约定（docs/testing.md §2.1）：内存桩池，不碰真实 DB。派生列的模拟集中在
// `./fake-session-model-derive.js`（按 SQL 说的做：漏片段/漏谓词都会当场红或抛）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getSession, listSessions, createSession, updateSession } from '../src/sessions.js';
import { claimRun } from '../src/internal.js';
import { getFdeLlmHeartbeatModels, sessionBoundModelSelectSql, SESSION_BOUND_MODEL_COLUMN } from '../src/llm.js';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import { FakePool } from './fake-pool.js';
import { seedClaimable } from './fake-internal-pool.js';
import {
  deriveSessionBoundModelColumn, hasSessionBoundModelColumn, sharedHeartbeatPredicateLiterals,
} from './fake-session-model-derive.js';

const UID = '00000000-0000-4000-8000-000000001081';
const SID = '10811081-1111-4111-8111-abcdefabcdef';
const TOKEN = 'tok-1081-model-derive';
const HTTP_USER = {
  id: UID, login: 'alice', display_name: 'alice', role: 'fde', fde_name: 'alice',
  auth_source: 'local', status: 'active',
};

/** active LiteLLM 绑定桩行（列形状同 `getFdeLlmHeartbeatModels` 读的那张表）。 */
const binding = (over = {}) => ({
  fde_id: UID, state: 'active', gateway: 'litellm', api_key: 'sk-bound-key',
  main_model_id: 'model-info-id-1', main_model_name: 'deepseek-flash',
  embedding_model_id: null, vision_model_id: null,
  ...over,
});

/** 会话桩行：`model` 是**已退役的旧列值**，派生生效后它不得再出现在任何 DTO 里。 */
function sessionRow(over = {}) {
  return {
    id: SID, user_id: UID, project_id: null, cwd: '~/projects/demo',
    title: '旧标题', title_source: 'auto', model: 'legacy-stale-column-value',
    status: 'active', last_seq: 0, origin: 'human', message_count: 0,
    created_at: new Date('2026-12-01T00:00:00.000Z'),
    updated_at: new Date('2026-12-01T00:00:00.000Z'),
    ...over,
  };
}

/**
 * 桩池：真按 SQL 派生——`chat_sessions` 行本身带旧列值 `legacy-stale-column-value`，
 * 只有 SQL 里写了那段派生子查询时才会拿到绑定名（旧列值与派生值**不同**，读错列立刻红）。
 */
class ModelPool extends FakePool {
  constructor({ bindings = [], rows = [] } = {}) {
    super({ users: [HTTP_USER] });
    this.bindings = bindings;
    this.chatSessions = rows;
    this.queries = [];
  }

  #derived(row, sql) {
    return { ...row, ...deriveSessionBoundModelColumn(sql, { ownerUserId: row.user_id, bindings: this.bindings }) };
  }

  async query(sql, params = []) {
    this.queries.push({ sql, params });
    if (sql.includes('SELECT fde_name FROM users')) return { rows: [{ fde_name: 'alice' }] };
    // #270102-29 M2：POST 腿的 subject 解析（defaultSubjectDeps 经 pool）——两条行查询按 resolver 同侧真值建模。
    if (/FROM applications WHERE id = \$1/.test(sql)) {
      return { rows: [{ id: params[0], owner_user_id: UID, kind: 'playground', status: 'active' }] };
    }
    if (/SELECT id, supervisor_id, status FROM users WHERE id = \$1/.test(sql)) {
      return { rows: [{ id: params[0], supervisor_id: null, status: 'active' }] };
    }
    if (/^\s*INSERT INTO chat_sessions/.test(sql)) {
      const cols = /INSERT INTO chat_sessions \(([^)]*)\)/.exec(sql)[1].split(',').map((c) => c.trim());
      const row = {
        id: crypto.randomUUID(), status: 'active', last_seq: 0, origin: 'human',
        project_id: null,
        created_at: new Date('2026-12-02T00:00:00.000Z'),
        updated_at: new Date('2026-12-02T00:00:00.000Z'),
      };
      cols.forEach((c, i) => { row[c] = params[i]; });
      this.chatSessions.push(row);
      return { rows: [this.#derived(row, sql)] };
    }
    if (/^\s*UPDATE chat_sessions/.test(sql)) {
      const row = this.chatSessions.find((r) => r.id === params[0]);
      if (!row) return { rows: [] };
      row.title = params[1];
      row.title_source = 'manual';
      return { rows: [this.#derived(row, sql)] };
    }
    if (sql.includes('FROM chat_sessions s')) {
      const rows = /WHERE s\.id = \$1/.test(sql)
        ? this.chatSessions.filter((r) => r.id === params[0])
        : this.chatSessions.filter((r) => r.user_id === params[0] && r.status === 'active');
      return { rows: rows.map((r) => this.#derived(r, sql)) };
    }
    return super.query(sql, params);
  }
}

/** 起一台只带桩池的 HTTP 服务（POST /api/sessions 判据用）。 */
async function startHttp(pool) {
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-1081-'));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'INDEX');
  const userSpaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'station-1081-space-'));
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, perTokenMaxFailures: 5, maxEntries: 10000 },
    kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128, maxPasswordLength: 256,
    staticDir, userSpaceRoot,
  };
  pool.sessions.push({
    id: 'ls1', user_id: UID, token_hash: auth.hashToken(TOKEN),
    created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000),
    last_seen_at: new Date(), revoked_at: null,
  });
  const server = createServer({ pool, config });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    headers: { Cookie: `${config.cookie.name}=${TOKEN}`, 'Content-Type': 'application/json' },
    close: async () => {
      await new Promise((res) => server.close(res));
      fs.rmSync(staticDir, { recursive: true, force: true });
      fs.rmSync(userSpaceRoot, { recursive: true, force: true });
    },
  };
}

const insertOf = (pool) => pool.queries.find((q) => /^\s*INSERT INTO chat_sessions/.test(q.sql));

// §8.5 后 createSession 的唯一活腿 = subject 三键；假注入同 subject-resolver.test.js 口径（不碰 pool）。
const APP_ID_1081 = 'app_23456789abcdefg';
const appDeps1081 = () => ({
  async getApplication(id) { return id === APP_ID_1081 ? { id: APP_ID_1081, owner_user_id: UID, kind: 'playground', status: 'active' } : null; },
  async getUser(id) { return { id, supervisor_id: null, status: 'active' }; },
});

// ---------------------------------------------------------------------------
// ① 有 active binding ⇒ DTO 的 model == main_model_name（五处读侧同一口径）
// ---------------------------------------------------------------------------

test('#1081① 有 active 绑定：getSession / listSessions / createSession / updateSession 的 model 全等于 main_model_name', async () => {
  const pool = new ModelPool({ bindings: [binding()], rows: [sessionRow()] });
  const cfg = { userSpaceRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'station-1081-c-')) };
  try {
    const detail = await getSession(pool, { userId: UID, sessionId: SID, includeMessages: false });
    assert.equal(detail.session.model, 'deepseek-flash', 'GET 会话详情：派生自绑定');
    assert.notEqual(detail.session.model, 'legacy-stale-column-value', '绝不回退到旧列值');

    const { items } = await listSessions(pool, { userId: UID });
    assert.equal(items[0].model, 'deepseek-flash', '列表：同一份片段');

    const created = await createSession(pool, {
      // §8.5（#270102-29 M2）：建会话只认主体三键（cwd 入参已退役）——派生列断言不变，只换进腿形态。
      userId: UID, subjectType: 'application', subjectId: APP_ID_1081, subjectDeps: appDeps1081(), config: cfg,
    });
    assert.equal(created.model, 'deepseek-flash', '建会话：RETURNING 里的派生列');

    const patched = await updateSession(pool, { userId: UID, sessionId: SID, title: '新标题' });
    assert.equal(patched.model, 'deepseek-flash', '改标题：RETURNING 里的派生列');

    // 五处读侧全部走同一份片段常量（`AS <列名>` 指纹），不是各自手写 SQL
    for (const q of pool.queries.filter((q) => /FROM chat_sessions/.test(q.sql))) {
      assert.ok(hasSessionBoundModelColumn(q.sql), `读侧 SQL 必须带派生列：${q.sql.slice(0, 80)}`);
      assert.ok(!/\bs\.model\b/.test(q.sql), `不得再点旧列 s.model：${q.sql.slice(0, 120)}`);
    }
  } finally {
    fs.rmSync(cfg.userSpaceRoot, { recursive: true, force: true });
  }
});

test('#1081①b 源层面钉「共用片段常量」：sessions.js 五处 + internal.js 一处，零手写 SQL 副本', () => {
  const sessionsSrc = fs.readFileSync(new URL('../src/sessions.js', import.meta.url), 'utf8');
  const internalSrc = fs.readFileSync(new URL('../src/internal.js', import.meta.url), 'utf8');
  const calls = (src) => (src.match(/sessionBoundModelSelectSql\(/g) ?? []).length;
  // sessions.js：fetchSession / SESSION_LIST_SELECT（listSessions+分页共用）/ createSubjectSession INSERT RETURNING /
  //   updateSession RETURNING / ai-title UPDATE RETURNING
  // ⚠ 计数 6→5 是**有意为之**（#270102-29 M2，PR #1416 复审显式确认）：旧 cwd 路径的 INSERT RETURNING 随
  //   「cwd 建会话」整条腿退役而被删——不是「手写 SQL 副本又长回来了」。internal.js 那 1 处（claim 的 run SELECT）未变。
  assert.equal(calls(sessionsSrc), 5, 'sessions.js 恰好五处引用片段工厂（M2 后口径；回到 6 = 旧 cwd INSERT 那条腿被挠尸复活）');
  assert.equal(calls(internalSrc), 1, 'internal.js claim 的 run SELECT 用同一片段');
  // rowToSession 取派生列走常量；且写入侧的 `model !== undefined` 校验已整块删掉（判据 3）
  assert.ok(sessionsSrc.includes('r[llm.SESSION_BOUND_MODEL_COLUMN]'), 'rowToSession 取派生列常量');
  assert.equal(/model !== undefined/.test(sessionsSrc), false, 'createSession 的 model 入参校验必须删净');
  assert.equal(/\bs\.model\s*[,\s]/.test(sessionsSrc + internalSrc), false, 'src 里不再有点旧列 s.model 的 SQL（选列形状）');
});

// ---------------------------------------------------------------------------
// ② 无 binding / 非 active ⇒ model 为 null（不是空串 / undefined / 旧列值）
// ---------------------------------------------------------------------------

test('#1081② 无可用绑定 ⇒ model 严格 null（空串/undefined/旧列值都不算）', async () => {
  // 注：DB 的 CHECK 只允许 ('active','revoked')；'disabled' 一并试，桩池不校 CHECK，覆盖「非 active」这一类。
  const cases = [
    ['无绑定行', []],
    ["state='revoked'", [binding({ state: 'revoked' })]],
    ["state='disabled'", [binding({ state: 'disabled' })]],
    ["gateway='direct'", [binding({ gateway: 'direct' })]],
    ['api_key 为 NULL', [binding({ api_key: null })]],
    ["api_key 为空串", [binding({ api_key: '' })]],
    ['main_model_id 为 NULL', [binding({ main_model_id: null })]],
    ['main_model_id 为空串（与心跳 JS falsy 判据等价，#1081 评审）', [binding({ main_model_id: '' })]],
    ['main_model_name 为空串（心跳会抛错，派生侧必须不显示）', [binding({ main_model_name: '' })]],
    ['main_model_name 为 NULL（心跳会抛错，派生侧必须不显示）', [binding({ main_model_name: null })]],
  ];
  for (const [label, bindings] of cases) {
    const pool = new ModelPool({ bindings, rows: [sessionRow()] });
    const detail = await getSession(pool, { userId: UID, sessionId: SID, includeMessages: false });
    assert.equal(detail.session.model, null, `${label}：详情 model 必须是 null`);
    assert.ok('model' in detail.session, `${label}：键必须在（缺键 ≠ null）`);
    const { items } = await listSessions(pool, { userId: UID });
    assert.equal(items[0].model, null, `${label}：列表 model 必须是 null`);
  }
});

// ---------------------------------------------------------------------------
// ②b 副槽（embedding / vision）不成对 ⇒ model 为 null（与心跳抛错分支等价，#1081 评审）
//     心跳：`if ((row.embedding_model_id && !row.embedding_model_name) || (row.vision_model_id && !row.vision_model_name)) throw 502`
//     ⇒ 脏绑定下 runner 拿不到 models、退回占位 config；派生侧最诚实的对应是不显示（null）。
//     每条反例都配一条「成对齐全」的正例对照，证明不是把所有行都判空。
// ---------------------------------------------------------------------------

test('#1081②b 副槽有 id 但 name 缺/空 ⇒ model 严格 null；成对齐全则正常显名（正反成对，与心跳抛错等价）', async () => {
  const read = async (binder) => {
    const pool = new ModelPool({ bindings: [binder], rows: [sessionRow()] });
    const detail = await getSession(pool, { userId: UID, sessionId: SID, includeMessages: false });
    const { items } = await listSessions(pool, { userId: UID });
    return [detail.session.model, 'model' in detail.session, items[0].model];
  };

  // 正例（成对齐全）：主/embedding/vision 三者 id+name 都在 ⇒ 必须正常返回 main_model_name。
  const good = binding({
    embedding_model_id: 'emb-id-1', embedding_model_name: 'bge-m3',
    vision_model_id: 'vis-id-1', vision_model_name: 'qwen-vl',
  });
  const [goodDetail, goodHasKey, goodList] = await read(good);
  assert.equal(goodDetail, 'deepseek-flash', '成对齐全：详情 model 必须是主模型名（不能被判空）');
  assert.ok(goodHasKey, '成对齐全：键必须在');
  assert.equal(goodList, 'deepseek-flash', '成对齐全：列表 model 同样是主模型名（正例对照）');

  // 反例① embedding 有 id 但 name = 空串 ⇒ null（心跳会抛）。
  const [eDetail, eHasKey, eList] = await read(binding({ embedding_model_id: 'emb-id-1', embedding_model_name: '' }));
  assert.equal(eDetail, null, 'embedding 有 id 但 name=空串 ⇒ 详情 model 必须 null');
  assert.ok(eHasKey, '反例①：键必须在（缺键 ≠ null）');
  assert.equal(eList, null, '反例①：列表 model 也必须 null');

  // 反例② vision 有 id 但 name = NULL ⇒ null（心跳会抛）。
  const [vDetail, vHasKey, vList] = await read(binding({ vision_model_id: 'vis-id-1', vision_model_name: null }));
  assert.equal(vDetail, null, 'vision 有 id 但 name=NULL ⇒ 详情 model 必须 null');
  assert.ok(vHasKey, '反例②：键必须在');
  assert.equal(vList, null, '反例②：列表 model 也必须 null');
});

// ---------------------------------------------------------------------------
// ③ 改绑定名 ⇒ 同一会话再读立刻拿到新名（证明是派生、不是快照）
// ---------------------------------------------------------------------------

test('#1081③ 改绑定名后同一会话再读立刻是新名（派生，非快照；桩池只改一行绑定数据）', async () => {
  const pool = new ModelPool({ bindings: [binding()], rows: [sessionRow()] });
  const read = async () => (await getSession(pool, { userId: UID, sessionId: SID, includeMessages: false })).session.model;

  assert.equal(await read(), 'deepseek-flash');
  pool.bindings[0].main_model_name = 'deepseek-v3';          // ← 只改绑定表里的一行
  assert.equal(await read(), 'deepseek-v3', '第二次读就是新名（读时 JOIN，无快照/缓存）');

  const { items } = await listSessions(pool, { userId: UID });
  assert.equal(items[0].model, 'deepseek-v3', '列表同一时刻也是新名');

  // 绑定被撤 ⇒ 立刻 null；重新配好 ⇒ 立刻回到名字（会话行始终没被写过）
  pool.bindings.length = 0;
  assert.equal(await read(), null, '撤绑定 ⇒ null');
  pool.bindings.push(binding({ main_model_name: 'qwen-max' }));
  assert.equal(await read(), 'qwen-max', '重配绑定 ⇒ 新名');
  assert.equal(pool.chatSessions.find((r) => r.id === SID).model, 'legacy-stale-column-value',
    '读侧一个字节都没写回会话行（旧列值原样留着 = 只读）');
});

// ---------------------------------------------------------------------------
// ④ POST /api/sessions 传 model ⇒ 不再写进任何列
// ---------------------------------------------------------------------------

test('#1081④ POST /api/sessions 带 model：不进 INSERT 列、不进参数，响应里的 model 是派生值', async () => {
  const pool = new ModelPool({ bindings: [binding()] });
  const app = await startHttp(pool);
  try {
    const res = await fetch(`${app.base}/api/sessions`, {
      method: 'POST',
      headers: app.headers,
      // §8.5（#270102-29 M2）：POST /api/sessions 只认主体三键（cwd 入参传了即 400）。
      body: JSON.stringify({ subject_type: 'application', subject_id: APP_ID_1081, title: '我的会话', model: 'client-sent-model' }),
    });
    const body = await res.json();   // 先读体再断言（res.text() 会把体提前消耗掉）
    assert.equal(res.status, 201, JSON.stringify(body));
    assert.equal(body.session.model, 'deepseek-flash', '响应 model = 绑定名，不是客户端送的那个');

    const ins = insertOf(pool);
    assert.ok(ins, '确实发了 INSERT');
    const cols = /INSERT INTO chat_sessions \(([^)]*)\)/.exec(ins.sql)[1];
    assert.equal(/\bmodel\b/.test(cols), false, `INSERT 列里不得再有 model：${cols}`);
    assert.deepEqual(ins.params, [UID, '~/projects/app_23456789abcdefg', '我的会话', 'manual', 'application', APP_ID_1081, 'writable', 'human'],
      '参数恰好八个（user_id/cwd/标题/标题源 + 主体三键 + origin），客户端送的 model 一个字节都没落库');
    assert.equal(ins.params.includes('client-sent-model'), false, '参数里找不到那个值');
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// claim ticket：run.model 也必须是绑定值（internal.js 的 run SELECT 同一片段）
// ---------------------------------------------------------------------------

test('#1081⑤ claim ticket 的 run.model = 绑定名；无 active 绑定 ⇒ null（不再读 chat_sessions.model）', async () => {
  const container = { id: 'c1', user_id: 'u1', fde_name: 'alice', container_name: 'fde-alice' };
  const user = { id: 'u1', login: 'alice', display_name: 'Alice', email: 'alice@example.test', status: 'active' };
  const bind = (name) => [{ fde_id: 'u1', state: 'active', gateway: 'litellm', api_key: 'sk-x', main_model_id: 'mid', main_model_name: name }];

  const claimed = seedClaimable({ bindings: bind('deepseek-flash') });
  const t1 = await claimRun(claimed.pool, {
    container, user, capacity: 1, holdMs: 10_000,
  });
  assert.equal(t1.run.model, 'deepseek-flash', 'ticket 下发绑定名');

  // 换一份桩池、绑定改名 ⇒ 下一次 claim 立刻带新名（同一个会话种子行，什么都没改）
  const claimed2 = seedClaimable({ bindings: bind('deepseek-v3') });
  const t2 = await claimRun(claimed2.pool, { container, user, capacity: 1, holdMs: 10_000 });
  assert.equal(t2.run.model, 'deepseek-v3', '改绑定 ⇒ 下一个 claim 就是新名');

  const claimed3 = seedClaimable({ bindings: [] });
  const t3 = await claimRun(claimed3.pool, { container, user, capacity: 1, holdMs: 10_000 });
  assert.equal(t3.run.model, null, '无 active 绑定 ⇒ null（runner 回落容器默认，不是脏值）');
});

// ---------------------------------------------------------------------------
// 口径同源：派生片段与心跳的谓词必须逐字同一段
// ---------------------------------------------------------------------------

test('#1081⑥ 派生片段的谓词与 getFdeLlmHeartbeatModels 逐字同源（任一侧改动即红）', () => {
  const fragment = sessionBoundModelSelectSql('s.user_id');
  const heartbeat = getFdeLlmHeartbeatModels.toString();
  for (const lit of sharedHeartbeatPredicateLiterals()) {
    assert.ok(fragment.includes(lit), `派生片段缺谓词 ${lit}`);
    assert.ok(heartbeat.includes(lit), `心跳 SQL 缺谓词 ${lit}（两处必须一起改）`);
  }
  assert.ok(fragment.includes('main_model_id IS NOT NULL'), '派生片段必须校 main_model_id（心跳在 JS 侧校，SQL 侧得自己写）');
  assert.ok(fragment.includes("b.main_model_id IS NOT NULL AND b.main_model_id <> ''"), '派生片段必须把 main_model_id 的空串判据也写进 SQL（#1081 评审：与心跳 JS falsy 等价）');
  assert.ok(fragment.includes("b.main_model_name IS NOT NULL AND b.main_model_name <> ''"), '派生片段必须校 main_model_name 非空（心跳对缺名是抛错，派生侧对应为不显示）');
  assert.ok(fragment.includes("AND NOT (COALESCE(b.embedding_model_id, '') <> '' AND COALESCE(b.embedding_model_name, '') = '')"), '派生片段必须带 embedding 成对判据（#1081 评审：对应心跳副槽抛错分支）');
  assert.ok(fragment.includes("AND NOT (COALESCE(b.vision_model_id, '') <> '' AND COALESCE(b.vision_model_name, '') = '')"), '派生片段必须带 vision 成对判据（#1081 评审：对应心跳副槽抛错分支）');
  assert.ok(fragment.includes(`AS ${SESSION_BOUND_MODEL_COLUMN}`), '列名取自常量');
});

// ---------------------------------------------------------------------------
// fake 把门：新谓词真的在把关（缺任一条当场抛，不做静默放宽的假绿）
// ---------------------------------------------------------------------------

test('#1081⑦ 派生片段缺任一新谓词 ⇒ fake 当场抛（REQUIRED_PREDICATES 缺一条就抛错）', () => {
  const sql = sessionBoundModelSelectSql('s.user_id');
  // 逐条剥掉新增的两类判据，fake 必须拒收（证明筛选谓词真的在把关）。
  const stripped = [
    sql.replace(/AND b\.main_model_id IS NOT NULL AND b\.main_model_id <> ''/, "AND b.main_model_id IS NOT NULL /* 空串判据丢了 */"),
    sql.replace(/AND b\.main_model_name IS NOT NULL AND b\.main_model_name <> ''/, '/* 名字判据丢了 */'),
    sql.replace(/AND NOT \(COALESCE\(b\.embedding_model_id, ''\) <> '' AND COALESCE\(b\.embedding_model_name, ''\) = ''\)/, '/* embedding 成对判据丢了 */'),
    sql.replace(/AND NOT \(COALESCE\(b\.vision_model_id, ''\) <> '' AND COALESCE\(b\.vision_model_name, ''\) = ''\)/, '/* vision 成对判据丢了 */'),
  ];
  for (const s of stripped) {
    assert.notEqual(s, sql, '剥除必须真的命中（否则测试空跑）');
    assert.throws(
      () => deriveSessionBoundModelColumn(s, { ownerUserId: UID, bindings: [binding()] }),
      /少了谓词/,
      '缺新谓词必须当场抛（与 getFdeLlmHeartbeatModels 逐字同源）',
    );
  }
});
