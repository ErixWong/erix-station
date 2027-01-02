// 单测：§8.3 应用查重的 agent 语义评估生产者（portal/src/duplicate-check.js，#1244 gap 3）。
// 纪律（AGENTS §4）：假 pool / 假 fetch / 注入 provider，零真库零真模型；期望全部钉字面量。
// 关键立场（§8.3 明文）：结论必须来自**模型返回的结构化 JSON**，不许关键词/字符串匹配冒充——
// 这里用「字面不同但语义相同 ⇒ 判重」「字面相同但模型判不重 ⇒ ok」两格把这条钉死。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDuplicateCheck,
  buildDuplicatePrompt,
  verdictToContract,
  normalizeConfidence,
  extractJsonObject,
  DUPLICATE_SYSTEM_PROMPT,
  DUPLICATE_CHECK_TIMEOUT_MS,
} from '../src/duplicate-check.js';
import { requestTransition, decideTransition, TransitionError } from '../src/application-transitions.js';

// ── 假件 ────────────────────────────────────────────────────────────────────

function makePool(handlers = {}) {
  const calls = [];
  const run = (sql, params) => {
    calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
    for (const [key, fn] of Object.entries(handlers)) {
      if (sql.includes(key)) {
        if (typeof fn === 'function') return fn(params, calls);
        if (Array.isArray(fn)) return { rows: fn, rowCount: fn.length };
        return fn;
      }
    }
    return { rows: [], rowCount: 0 };
  };
  return {
    calls,
    query: async (sql, params) => run(sql, params),
    connect: async () => ({ query: async (sql, params) => run(sql, params), release() {} }),
  };
}

/** 假 fetch：恒 200，助手文本 = 给定内容；顺手记下请求体（prompt 内容与 max_tokens 的取证点）。 */
function fakeFetch(content, { records = [] } = {}) {
  return async (url, init) => {
    records.push({ url, body: JSON.parse(init.body), hasAuthHeader: Boolean(init.headers.Authorization) });
    return { ok: true, status: 200, async text() { return JSON.stringify({ choices: [{ message: { content } }] }); } };
  };
}

/** 假 fetch：永不 resolve（配小 timeoutMs 钉「到点必报错，不悬挂」）。 */
const hangingFetch = () => new Promise(() => {});

const PROVIDER = { base_url: 'http://gateway.test', api_key: 'sk-test-key-abcdef', model: 'test-model' };
const OWNER = '11111111-1111-1111-1111-111111111111';
const APP_ID = 'app_2abcdefg3hjkmnpq';
const OTHER_APP = 'app_3abcdefg3hjkmnpqr';

function candidateRow(over = {}) {
  return { id: APP_ID, display_name: '在线票务系统', kind: 'playground', summary: '给小剧场卖票', ...over };
}
function existingRow(over = {}) {
  return { id: OTHER_APP, display_name: 'Movie Ticketing Platform', kind: 'idea', summary: 'cinema ticketing', doc_excerpt: 'a ticketing platform', ...over };
}

/** 查重钩子自己的两条读（候选行 + 既有清单）的假 pool。 */
function dupPool({ candidate = candidateRow(), existing = [existingRow()] } = {}) {
  return makePool({
    'FROM applications a WHERE a.id = $1': candidate ? { rows: [candidate], rowCount: 1 } : { rows: [], rowCount: 0 },
    "kind IN ('idea', 'project')": { rows: existing, rowCount: existing.length },
  });
}

function collectLog() {
  const warns = [];
  return { warns, log: { warn: (m) => warns.push(String(m)) } };
}

const dupVerdict = JSON.stringify({
  duplicate: true,
  matches: [{ application_id: OTHER_APP, reason: '同为票务售卖场景' }],
  confidence: 'high',
  reason: '候选与既有应用解决同一问题',
});
const okVerdict = JSON.stringify({ duplicate: false, matches: [], confidence: 'high', reason: '场景不同' });

// ── 纯函数件 ────────────────────────────────────────────────────────────────

test('置信度归一：high/medium/low 宽容大小写；数字按阈值折算；缺省/脏值 ⇒ low（不乱给硬拦资格）', () => {
  assert.equal(normalizeConfidence('HIGH'), 'high');
  assert.equal(normalizeConfidence('Medium'), 'medium');
  assert.equal(normalizeConfidence('low'), 'low');
  assert.equal(normalizeConfidence(0.9), 'high');
  assert.equal(normalizeConfidence(0.5), 'medium');
  assert.equal(normalizeConfidence(0.1), 'low');
  assert.equal(normalizeConfidence(undefined), 'low');
  assert.equal(normalizeConfidence('maybe'), 'low');
});

test('JSON 抠取：代码围栏/前后缀宽容；抠不出或不是对象 ⇒ null（调用点落 unavailable）', () => {
  assert.deepEqual(extractJsonObject('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJsonObject('结论：{"a":1}。'), { a: 1 });
  assert.equal(extractJsonObject('没有 JSON'), null);
  assert.equal(extractJsonObject('[1,2]'), null);
});

test('结论映射：明确判重 ⇒ duplicate；明确不重 ⇒ ok（近似命中放 near_matches）；脏形状 ⇒ null；幻觉 id 丢弃', () => {
  const ids = new Set([OTHER_APP]);
  assert.equal(verdictToContract(JSON.parse(dupVerdict), ids).status, 'duplicate');
  const okC = verdictToContract({ duplicate: false, matches: [{ application_id: OTHER_APP, reason: '有点像' }], confidence: 'medium', reason: '不同' }, ids);
  assert.equal(okC.status, 'ok');
  assert.deepEqual(okC.matches, []);
  assert.equal(okC.near_matches.length, 1, '近似命中不静默丢：进 near_matches 给审批人');
  assert.equal(verdictToContract({ duplicate: 'yes', matches: [] }, ids), null, 'duplicate 不是布尔 ⇒ 不成形');
  assert.equal(verdictToContract({ duplicate: true }, ids), null, '缺 matches ⇒ 不成形');
  const ghost = verdictToContract({ duplicate: true, matches: [{ application_id: 'app_ghost000000000x', reason: 'r' }], confidence: 'high', reason: 'r' }, ids);
  assert.deepEqual(ghost.matches, [], '模型幻觉出来的 id 不进审计/界面');
  // 低置信判重的取舍：不硬拦也不静默放行 ⇒ unavailable + pending_evaluation，线索原样带出。
  const low = verdictToContract({ duplicate: true, matches: [{ application_id: OTHER_APP, reason: '像' }], confidence: 'low', reason: '拿不准' }, ids);
  assert.equal(low.status, 'unavailable');
  assert.equal(low.pending_evaluation, true);
  assert.equal(low.matches.length, 1);
});

test('prompt 形状：候选与既有清单都进 prompt，字段逐个截断（整仓代码不进 prompt）', () => {
  const prompt = buildDuplicatePrompt(
    { id: APP_ID, display_name: '甲', kind: 'playground', summary: 'x'.repeat(1000) },
    [{ id: OTHER_APP, display_name: '乙', kind: 'idea', summary: 'y', doc_excerpt: 'z'.repeat(2000) }],
  );
  assert.ok(prompt.includes(`id=${APP_ID}`) && prompt.includes(`id=${OTHER_APP}`));
  assert.ok(!prompt.includes('x'.repeat(401)), 'summary 截到 400');
  assert.ok(!prompt.includes('z'.repeat(501)), 'doc_excerpt 截到 500');
});

// ── 钩子：结论走模型，不走字符串匹配 ────────────────────────────────────────

test('判重（模型结论）⇒ {status:duplicate, matches, confidence}；请求体带候选/既有名与 max_tokens', async () => {
  const records = [];
  const { log, warns } = collectLog();
  const hook = createDuplicateCheck({
    pool: dupPool(), config: {}, log,
    fetchImpl: fakeFetch(dupVerdict, { records }),
    resolveProvider: async () => PROVIDER,
  });
  const out = await hook({ application: candidateRow(), transitionKind: 'playground_to_idea', actorId: OWNER });
  assert.equal(out.status, 'duplicate');
  assert.deepEqual(out.matches, [{ application_id: OTHER_APP, reason: '同为票务售卖场景' }]);
  assert.equal(out.confidence, 'high');
  assert.equal(warns.length, 0);
  assert.equal(records.length, 1, '一次判定只发一次对话请求');
  assert.match(records[0].url, /\/v1\/chat\/completions$/);
  assert.ok(records[0].hasAuthHeader);
  const userMsg = records[0].body.messages.at(-1).content;
  assert.ok(userMsg.includes('在线票务系统') && userMsg.includes('Movie Ticketing Platform'), '双方元数据都进 prompt');
  assert.ok(Number.isInteger(records[0].body.max_tokens) && records[0].body.max_tokens > 0);
});

test('不是关键词/字符串匹配（§8.3 红线）：字面零重叠但模型判重 ⇒ duplicate；字面互为子串但模型判不重 ⇒ ok', async () => {
  // 格 1：候选叫「在线票务系统」、既有叫「Movie Ticketing Platform」——任何 includes/分词都连不上，
  // 结论仍判重 ⇒ 唯一可能的判据是模型返回的 duplicate 字段。
  const h1 = createDuplicateCheck({
    pool: dupPool(), log: { warn() {} },
    fetchImpl: fakeFetch(dupVerdict), resolveProvider: async () => PROVIDER,
  });
  assert.equal((await h1({ application: candidateRow() })).status, 'duplicate');
  // 格 2：名字互为字面子串（最容易被关键词匹配误拦的一格），模型说不重 ⇒ 必须 ok。
  const pool2 = dupPool({
    candidate: candidateRow({ display_name: '统一身份认证' }),
    existing: [existingRow({ display_name: '统一身份认证中心' })],
  });
  const h2 = createDuplicateCheck({
    pool: pool2, log: { warn() {} },
    fetchImpl: fakeFetch(okVerdict), resolveProvider: async () => PROVIDER,
  });
  const out2 = await h2({ application: candidateRow({ display_name: '统一身份认证' }) });
  assert.equal(out2.status, 'ok');
  assert.deepEqual(out2.matches, []);
  // 静态面：本文件的判定路径里不存在「对名称做子串匹配」的件（includes/indexOf/正则只准用于形状与协议）。
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/duplicate-check.js', import.meta.url), 'utf8'));
  assert.ok(!/display_name[^\n]*\.(includes|indexOf|match)\(/.test(src) && !/\.(includes|indexOf)\([^)]*display_name/.test(src));
});

test('不重复 ⇒ {status:ok}；无既有可比对应用 ⇒ 直接 ok 且**不发**模型请求', async () => {
  let called = 0;
  const hook = createDuplicateCheck({
    pool: dupPool(), log: { warn() {} },
    fetchImpl: async (...a) => { called += 1; return fakeFetch(okVerdict)(...a); },
    resolveProvider: async () => PROVIDER,
  });
  const out = await hook({ application: candidateRow() });
  assert.equal(out.status, 'ok');
  const empty = createDuplicateCheck({
    pool: dupPool({ existing: [] }), log: { warn() {} },
    fetchImpl: async () => { called += 1; return { ok: true, status: 200, text: async () => '{}' }; },
    resolveProvider: async () => PROVIDER,
  });
  const out2 = await empty({ application: candidateRow() });
  assert.equal(out2.status, 'ok');
  assert.equal(out2.confidence, 'high');
  assert.equal(called, 1, '空清单那一格没有打模型');
});

// ── 钩子：失败一律 unavailable（不硬拦也不放行）──────────────────────────────

test('失败面全部落 unavailable：模型输出不成形 / 上游抛错 / 超时（有上界，不悬挂）/ 拿不到 provider / 候选查不到；且记 warn', async () => {
  // 输出不成形
  const junk = await createDuplicateCheck({
    pool: dupPool(), log: (() => collectLog().log)(),
    fetchImpl: fakeFetch('我认为不太重复（没给 JSON）'), resolveProvider: async () => PROVIDER,
  })({ application: candidateRow() });
  assert.equal(junk.status, 'unavailable');
  assert.equal(junk.pending_evaluation, true);

  // 上游抛错
  const boom = await createDuplicateCheck({
    pool: dupPool(), log: { warn() {} },
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, resolveProvider: async () => PROVIDER,
  })({ application: candidateRow() });
  assert.equal(boom.status, 'unavailable');

  // 超时：假 fetch 永不 resolve，50ms 超时必须照样返回（llm-chat.js 竞速口径）
  const t0 = Date.now();
  const slow = await createDuplicateCheck({
    pool: dupPool(), log: { warn() {} }, timeoutMs: 50,
    fetchImpl: hangingFetch, resolveProvider: async () => PROVIDER,
  })({ application: candidateRow() });
  assert.equal(slow.status, 'unavailable');
  assert.ok(Date.now() - t0 < 5_000, '超时必须有上界');

  // 拿不到 provider ⇒ unavailable 且不打模型
  let hit = false;
  const noProv = await createDuplicateCheck({
    pool: dupPool(), log: { warn() {} },
    fetchImpl: async () => { hit = true; return fakeFetch(dupVerdict)(); },
    resolveProvider: async () => null,
  })({ application: candidateRow() });
  assert.equal(noProv.status, 'unavailable');
  assert.equal(hit, false);

  // 候选行查不到 ⇒ unavailable（不猜）
  const gone = await createDuplicateCheck({
    pool: dupPool({ candidate: null }), log: { warn() {} },
    fetchImpl: fakeFetch(okVerdict), resolveProvider: async () => PROVIDER,
  })({ application: candidateRow() });
  assert.equal(gone.status, 'unavailable');

  // warn 有记账
  const { log, warns } = collectLog();
  await createDuplicateCheck({ pool: dupPool(), log, fetchImpl: async () => { throw new Error('down'); }, resolveProvider: async () => PROVIDER })({ application: candidateRow() });
  assert.ok(warns.some((w) => w.includes('duplicate-check')));
});

test('缺省 provider 解析：认 reviewer 服务账号的活绑定（平台的，不是某个 FDE 的）；无 reviewer ⇒ unavailable', async () => {
  const records = [];
  const pool = makePool({
    'FROM applications a WHERE a.id = $1': { rows: [candidateRow()], rowCount: 1 },
    "kind IN ('idea', 'project')": { rows: [existingRow()], rowCount: 1 },
    "u.account_type = 'service' AND r.name = 'reviewer'": { rows: [{ id: 'svc_reviewer000000' }], rowCount: 1 },
    'FROM fde_llm_bindings': {
      rows: [{ provider_id: 'p1', api_key: 'sk-test-key-abcdef', gateway: 'litellm', state: 'active',
        main_model_id: 'mdl_1', main_model_name: 'platform-model', budget_usd: null }],
      rowCount: 1,
    },
  });
  const out = await createDuplicateCheck({
    pool, config: { llmGatewayAdminUrl: 'http://station-litellm:4000' }, log: { warn() {} },
    fetchImpl: fakeFetch(okVerdict, { records }),
  })({ application: candidateRow() });
  assert.equal(out.status, 'ok');
  assert.ok(records[0].url.startsWith('http://station-litellm:4000'), '数据面 base URL 取配置的 admin url');
  assert.equal(records[0].body.model, 'platform-model');
  const poolNoReviewer = makePool({
    'FROM applications a WHERE a.id = $1': { rows: [candidateRow()], rowCount: 1 },
    "kind IN ('idea', 'project')": { rows: [existingRow()], rowCount: 1 },
    "u.account_type = 'service' AND r.name = 'reviewer'": { rows: [], rowCount: 0 },
  });
  const out2 = await createDuplicateCheck({ pool: poolNoReviewer, log: { warn() {} }, fetchImpl: fakeFetch(okVerdict) })({ application: candidateRow() });
  assert.equal(out2.status, 'unavailable');
});

test('超时缺省值沿用 llm-chat.js 的 15s（审批请求不被挂死的上界）', () => {
  assert.equal(DUPLICATE_CHECK_TIMEOUT_MS, 15_000);
});

// ── 接线：decideTransition 吃真钩子（硬拦/override 的既有逻辑 × 真查重结论）────

const NOW = new Date('2026-03-01T00:00:00.000Z');
const now = () => NOW;
const SUP = '22222222-2222-2222-2222-222222222222';
const ADMIN = '33333333-3333-3333-3333-333333333333';
const ROOT = '/users-root';
const APP_DIR = `${ROOT}/alice/projects/${APP_ID}`;
const HEAD = 'a'.repeat(40);
const TRANS_FETCH = 'a.kind AS app_kind';
const ACTOR = 'LEFT JOIN roles r ON r.id = u.role_id';
const GIT_SNAP = 'FROM git_light_snapshots';
const DOC_GATE_READ = 'doc_type = ANY($2::text[])';
const GATED = ['overview', 'requirements', 'design', 'operations'];

function makeFs({ dirs = [] } = {}) {
  const present = new Set(dirs);
  return {
    lstatSync(p) {
      if (present.has(p)) return { isDirectory: () => true };
      const err = new Error(`ENOENT: '${p}'`); err.code = 'ENOENT'; throw err;
    },
  };
}
function transitionRow(over = {}) {
  return {
    id: 'atr_2abcdefg3hjkmnpq', application_id: APP_ID, kind: 'playground_to_idea', status: 'pending',
    requested_by: OWNER, created_at: NOW,
    app_kind: 'playground', app_status: 'active', owner_user_id: OWNER, display_name: '在线票务系统',
    repo_host: null, repo_org: null, repo_name: null, repo_branch: null, repo_verified_at: null,
    owner_supervisor_id: SUP, owner_fde_name: 'alice', ...over,
  };
}
const freshFacts = () => ({
  facts: { repos: [{ rel: '', check_state: 'ok', no_commits: false, head_sha: HEAD, tracked_count: 0, untracked_count: 0 }] },
  received_at: NOW.getTime(),
});
const allDocs = () => GATED.map((t) => ({ doc_type: t, content_md: 'hello', source_commit: HEAD }));

/** decide 侧的假库：TRANS_FETCH/ACTOR 按格给；查重钩子的两条读挂在同一个 pool 上。 */
function decideKit({ tRow, actor, extra = {} }) {
  return makePool({
    [TRANS_FETCH]: { rows: [tRow], rowCount: 1 },
    [ACTOR]: { rows: [actor], rowCount: 1 },
    'FROM applications a WHERE a.id = $1': { rows: [candidateRow()], rowCount: 1 },
    "kind IN ('idea', 'project')": { rows: [existingRow()], rowCount: 1 },
    ...extra,
  });
}
function realHook(content) {
  return createDuplicateCheck({ pool: null, log: { warn() {} }, fetchImpl: fakeFetch(content), resolveProvider: async () => PROVIDER });
}

test('接线·批准侧：真查重钩子判 duplicate ⇒ 无 override 409 duplicate_found（拦在事实/门禁之前，details 带 matches）', async () => {
  const kit = decideKit({
    tRow: transitionRow(), actor: { id: SUP, display_name: 's', account_type: 'human', is_admin: false },
  });
  let caught = null;
  await decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved', duplicateCheck: realHook(dupVerdict),
  }).then(() => {}, (e) => { caught = e; });
  assert.ok(caught instanceof TransitionError);
  assert.equal(caught.code, 'duplicate_found');
  assert.equal(caught.httpStatus, 409);
  assert.deepEqual(caught.details, { reason: '候选与既有应用解决同一问题', matched: [{ application_id: OTHER_APP, reason: '同为票务售卖场景' }] });
  assert.equal(kit.calls.filter((c) => c.sql.includes(GIT_SNAP)).length, 0, '被查重挡住的批准不去读 git 事实（拦在门禁前，零副作用）');
});

test('接线·批准侧：模型判不重 ⇒ 批准照常走完整流程（playground→idea，主管，kind 翻 idea）', async () => {
  const kit = decideKit({
    tRow: transitionRow(), actor: { id: SUP, display_name: 's', account_type: 'human', is_admin: false },
    extra: {
      [GIT_SNAP]: { rows: [freshFacts()], rowCount: 1 },
      'UPDATE application_transitions': { rows: [{ ...transitionRow(), status: 'approved', decided_by: SUP, decided_at: NOW, decision_note: null }], rowCount: 1 },
      'UPDATE applications SET kind': { rows: [], rowCount: 1 },
    },
  });
  const out = await decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved', duplicateCheck: realHook(okVerdict),
  });
  assert.equal(out.application_kind, 'idea');
  assert.equal(out.duplicate_check.status, 'ok');
  assert.equal(out.duplicate_override, null);
});

test('接线·批准侧：admin 带 duplicate_override_reason 代批 duplicate ⇒ 放行且 override 进审计', async () => {
  const tRow = transitionRow({ kind: 'idea_to_project', app_kind: 'idea',
    repo_host: 'git.example.test', repo_org: 'acme', repo_name: 'w', repo_branch: 'main', repo_verified_at: NOW });
  const kit = decideKit({
    tRow, actor: { id: ADMIN, display_name: 'a', account_type: 'human', is_admin: true },
    extra: {
      [GIT_SNAP]: { rows: [freshFacts()], rowCount: 1 },
      [DOC_GATE_READ]: { rows: allDocs(), rowCount: GATED.length },
      'UPDATE application_transitions': { rows: [{ ...tRow, status: 'approved', decided_by: ADMIN, decided_at: NOW, decision_note: null }], rowCount: 1 },
      'UPDATE applications SET kind': { rows: [], rowCount: 1 },
    },
  });
  const out = await decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: ADMIN, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
    body: { duplicate_override_reason: '场景不同，放行' }, duplicateCheck: realHook(dupVerdict),
  });
  assert.equal(out.duplicate_override, true);
  assert.equal(out.duplicate_check.status, 'duplicate');
  const aud = kit.calls.find((c) => c.sql.includes('INSERT INTO audit_log'));
  const details = JSON.parse(aud.params[3]);
  assert.equal(details.duplicate_check, 'duplicate');
  assert.equal(details.duplicate_override, true);
  assert.equal(details.duplicate_override_reason, '场景不同，放行');
});

test('接线·申请侧：duplicate 不拦申请（pending 落账 + 结果进审计/响应 surface 给审批人）', async () => {
  const pool = makePool({
    'AS owner_supervisor_id': { rows: [{
      id: APP_ID, display_name: '在线票务系统', kind: 'playground', status: 'active', summary: null,
      owner_user_id: OWNER, repo_host: null, repo_org: null, repo_name: null, repo_branch: null,
      repo_verified_at: null, owner_supervisor_id: SUP, owner_fde_name: 'alice',
    }], rowCount: 1 },
    [GIT_SNAP]: { rows: [freshFacts()], rowCount: 1 },
    'FROM applications a WHERE a.id = $1': { rows: [candidateRow()], rowCount: 1 },
    "kind IN ('idea', 'project')": { rows: [existingRow()], rowCount: 1 },
  });
  const out = await requestTransition({
    pool, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: OWNER, applicationId: APP_ID, kind: 'playground_to_idea', duplicateCheck: realHook(dupVerdict),
  });
  assert.equal(out.transition.status, 'pending');
  assert.equal(out.duplicate_check.status, 'duplicate');
  const aud = pool.calls.find((c) => c.sql.includes('INSERT INTO audit_log'));
  assert.equal(JSON.parse(aud.params[3]).duplicate_check, 'duplicate');
});

test('系统提示钉语义口径（改措辞要同步本测试，防止漂回关键词匹配）', () => {
  assert.match(DUPLICATE_SYSTEM_PROMPT, /语义/);
  assert.match(DUPLICATE_SYSTEM_PROMPT, /不是名称字面匹配/);
});
