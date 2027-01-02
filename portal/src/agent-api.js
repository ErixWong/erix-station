// portal/src/agent-api.js —— 外部 Agent 能力面（`/api/agent/*`）切片 1 的 HTTP 业务/路由层（issue #1356）。
//
// 依据 `docs/design/agent-api.md` §3/§4.5/§5.3/§6.1/§7 与 `docs/api/portal.md` §2.18。切片 0（#1354）
// 已落 `runs.executor`/`tool_snapshot`、`agent_tool_calls` 表、`agent-store`、ordered ID。本切片只做
// **无执行器**的 API 面：run 创建后 `executor='portal'`、`status='queued'`、**不插 `run_queue`**，
// 执行（portal 执行器 / Worker / runToolLoop / 取消实际 abort / SSE / 工具结果端点）留后续切片。
//
// 依赖方向（单向、无环）：agent-api → { sessions（SessionError/ACTIVE_RUN_STATES）,
//   session-view（projectSessionMessages/collectTranscriptFacts）, transcript-store（appendUserInputTurn）,
//   seq（allocSeq）, idempotency, llm }。**不 import http.js**（http.js import 本文件）；错误一律抛
//   `SessionError`（http.js 中央 catch 映射成 §1.1 envelope，形状同 HttpError）。
//
// http.js 只保留认证缝（cookie-only 401 / cookie+Bearer 400 / container token 403 / agent_api 通过），
// 认证通过后把路径分发、方法校验、入参校验、幂等、业务全部交给本文件的 `routeAgentApi`。
import crypto from 'node:crypto';
import { SessionError, ACTIVE_RUN_STATES } from './sessions.js';
import { projectSessionMessages, collectTranscriptFacts } from './session-view.js';
import { collectPendingInputRows } from './pending-input-display.js';
import { stampAppendSeqNonEnumerable } from './transcript-channels.js';
import { appendUserInputTurn } from './transcript-store.js';
import { allocSeq } from './seq.js';
import * as idempotency from './idempotency.js';
import * as llm from './llm.js';
import * as auth from './auth.js';
import { notifySessionEvents } from './internal.js'; // #1359 评审：工具结果落库后推给在线 SSE 客户端
import { notifyToolResultSettled } from './agent-tools.js'; // #1362 切片 3b：同进程的结果唤醒（等结果的中继不必等轮询）
import { AGENT_SYSTEM_PROMPT_VERSION, RECALL_TOOL_NAME } from './agent-prompt.js'; // #1362 切片 3c-1：prompt 版本记账 + 内置名单一来源
import { clipToolResultPayload } from '../shared/tool-result-truncate.js'; // #1359 切片 2：caller 工具结果 20KiB 截断（§6.4）
import { readAgentApiMaxActiveRunsPerToken } from './runtime-settings.js'; // 工单 270102-25：每令牌活跃 run 上限（管理台运行时配置，热读）

// ── 常量（设计 §6.1 / §6.4）─────────────────────────────────────────────────────
// 引擎保留名：caller 工具不得与之冲突。切片 1 可枚举的保留名只有 `recall_read`（工具面白名单里
// 平台内置的唯一工具）；其余引擎保留名随执行器切片（#1357）落地时再补进本集合。
const RESERVED_TOOL_NAMES = new Set([RECALL_TOOL_NAME]);
// 声明大小（§6.4：description 300 / schema 600）：**入口不拒绝**（评审 NIT #11）—— §6.4 的口径是
// 「clip」而不是「reject」：`tool_snapshot` 负保存原声明，长度治理留给执行器构造 prompt 时裁剪。
// 入口只做类型/名字形状校验（畸形声明是调用方 bug，必须 400；超长只是体积问题，不是错误）。
// 单条用户输入长度上限：与既有发消息路径同尺（sessions.MAX_MESSAGE_CONTENT_LENGTH）。
const MAX_TEXT_LENGTH = 100_000;
// 历史分页默认 / 上限（§3.2 `?after_seq=&limit=`）。
const DEFAULT_HISTORY_LIMIT = 200;
const MAX_HISTORY_LIMIT = 1000;
// ── 限流（评审 SHOULD-FIX cp-2612310958-m6d9g5 #5）───────────────────────────────────
// v1 口径：**进程内计数、单副本假设**（多副本部署时要换成共享存储，那是执行器/部署切片的事）。
// 故意**不新增 env 旋钮**（env-knob 台账零改动）：阈值是常量，测试用
// `__resetAgentRateLimitsForTests()` 重置。两条防线：
//   ① 每 token 请求限流（所有 5 个端点，在 `routeAgentApi` 入口按 `session.token.id` 计）；
//   ② 每 owner 并发 portal run 上限（只卡真要建 run 的两个写端点）；
//   ③ 每 token 同时活跃 portal run 上限（工单 270102-25，同样只卡两个写端点）——**这一条的阈值不在
//      本文件**，而是管理台运行时配置 `agent_api.max_active_runs_per_token`（默认 4，热生效，见
//      `runtime-settings.js`）；② 与 ③ 同时生效，取更严的那个（owner 上限仍是硬编码的 4）。
const AGENT_REQUEST_LIMIT = 60;                     // 每 token 每窗口最多请求数
const AGENT_REQUEST_WINDOW_MS = 60_000;             // 固定窗口长度（1 分钟）
const AGENT_MAX_ACTIVE_RUNS_PER_OWNER = 4;          // 每 owner 最多同时在跑的 portal run

/** 429 统一定形：`rate_limited` + retryable（与 `idempotency_conflict` 同口径的「稍后重试」）。 */
function rateLimited(zh, en, details) {
  const err = new SessionError('rate_limited', zh, { httpStatus: 429, details, en });
  err.retryable = true; // SessionError 不认这个选项，显式挂上（http.js 透传用）。
  return err;
}

/** 每 token 固定窗口计数（超限 ⇒ 429）。入口级：不区分端点。 */
function assertTokenRateLimit(tokenId) {
  const now = Date.now();
  // 顺手清掉已过期窗口（评审 NIT #4）：否则吊销/不再使用的 token 条目会随进程寿命无限累积。
  if (tokenRequestWindows.size > 512) {
    for (const [id, entry] of tokenRequestWindows) {
      if (now - entry.windowStart >= AGENT_REQUEST_WINDOW_MS) tokenRequestWindows.delete(id);
    }
  }
  const w = tokenRequestWindows.get(tokenId);
  if (!w || now - w.windowStart >= AGENT_REQUEST_WINDOW_MS) {
    tokenRequestWindows.set(tokenId, { windowStart: now, count: 1 });
    return;
  }
  w.count += 1;
  if (w.count > AGENT_REQUEST_LIMIT) {
    throw rateLimited('请求过于频繁，请稍后重试', 'too many requests, please retry later',
      { limit: AGENT_REQUEST_LIMIT, window_ms: AGENT_REQUEST_WINDOW_MS });
  }
}
const tokenRequestWindows = new Map(); // tokenId → { windowStart, count }

/**
 * 每 owner 并发 portal run 上限：超限 ⇒ 429。**必须在业务事务内、持有 owner advisory 锁之后调用**
 * （评审 BLOCKING）：计数与建 run 之间不能有并发窗口，否则 N 个并发请求都读到 <4 然后各自建 run。
 */
async function assertOwnerRunQuota(client, userId) {
  const res = await client.query(
    `SELECT count(*)::int AS n
       FROM runs r JOIN chat_sessions s ON s.id = r.session_id
      WHERE s.user_id = $1 AND r.executor = 'portal'
        AND r.status IN ('queued', 'running', 'cancelling')`,
    [userId],
  );
  const active = Number(res.rows?.[0]?.n ?? 0);
  if (active >= AGENT_MAX_ACTIVE_RUNS_PER_OWNER) {
    throw rateLimited('并发运行的会话数已达上限，请等待已有 run 结束', 'too many active runs for this owner',
      { limit: AGENT_MAX_ACTIVE_RUNS_PER_OWNER, active });
  }
}

/**
 * 每**令牌**同时活跃 portal run 上限（工单 270102-25）：超限 ⇒ 429 `rate_limited`。
 *
 * 口径：
 *   * 只数「属于这个 agent_api 令牌、执行器为 portal、且还在 `ACTIVE_RUN_STATES` 里」的 run
 *     （= 会话 `subject_type='agent_api' AND subject_id=tokenId`），终态 run 不算；
 *   * 与 `assertOwnerRunQuota` 同临界区：**必须在业务事务内、持有 owner advisory 锁之后调用**；
 *   * `limit` 由调用方在**开事务之前**从运行时配置热读进来（上限本身不需要与计数同快照，热读
 *     口径就是最多 5s 陈旧；必须同临界区的是计数）。
 *   * `details` 只放非敏感的 `{ scope: 'token', limit, active }`；`scope` 让调用方能分辨是哪一道闸；
 *     owner 那条的 details 形状保持不变（既有断言不弄坏）。
 */
async function assertTokenRunQuota(client, tokenId, limit) {
  const res = await client.query(
    `SELECT count(*)::int AS n
       FROM runs r JOIN chat_sessions s ON s.id = r.session_id
      WHERE s.subject_type = 'agent_api' AND s.subject_id = $1
        AND r.executor = 'portal'
        AND r.status IN ${ACTIVE_RUN_STATES}`,
    [tokenId],
  );
  const active = Number(res.rows?.[0]?.n ?? 0);
  if (active >= limit) {
    throw rateLimited(
      '该令牌并发运行的会话数已达上限，请等待已有 run 结束',
      'too many active runs for this token, please wait for an existing run to finish',
      { scope: 'token', limit, active },
    );
  }
}

// ── 通用小工具 ──────────────────────────────────────────────────────────────────
function badRequest(field, zh, en, details) {
  return new SessionError('validation_failed', zh, {
    httpStatus: 400, details: details ?? { field }, en,
  });
}
function notFound() {
  // 跨 token / 跨用户 / 不存在一律同一形状，不泄露存在性（§7.2）。
  return new SessionError('session_not_found', '会话不存在', { httpStatus: 404, en: 'session not found' });
}
// ── 工具结果端点的错误形状（§6.3 / §6.6，#1359）────────────────────────
/** call_id 不存在或不属于该会话 ⇒ 404（不泄露存在性：不存在与跨会话同形）。 */
function toolCallNotFound() {
  return new SessionError('tool_call_not_found', '工具调用不存在', { httpStatus: 404, en: 'tool call not found' });
}
/** 已终态（done/error）且本次结果与已记录不一致 ⇒ 409（first-write-wins，§6.3）。 */
function toolCallAlreadyResolved() {
  return new SessionError('tool_call_already_resolved', '工具调用已终结且结果不同', {
    httpStatus: 409, en: 'tool call already resolved',
  });
}
/** timeout / cancelled ⇒ 迟到的结果一律拒收 409（§6.6 崩溃恢复口径）。 */
function toolCallExpired() {
  return new SessionError('tool_call_expired', '工具调用已过期（超时/取消）', {
    httpStatus: 409, en: 'tool call expired',
  });
}

/** 稳定序列化（对象键递归排序）——键序不同的等价请求体得到同一幂等 hash。 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}
/** 幂等请求指纹：只取业务载荷 {text, tools}（其余字段变化不该判成不同请求）。 */
function agentRequestHash(payload) {
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

/** `termination` 列（jsonb，真库回对象、fake 可能回字符串）→ `{reason, detail}` 或 null。 */
function parseTermination(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return typeof raw === 'object' ? raw : null;
}

/** 会话状态映射（§3.3）：只暴露 idle|busy|done|error，绝不外泄内部状态机。 */
function deriveState({ activeRun, lastRun }) {
  if (activeRun) return 'busy';
  if (!lastRun) return 'idle';
  if (lastRun.status === 'failed') return 'error';
  // finished：`termination.reason='aborted'`（被取消）→ error；否则 → done。
  const reason = parseTermination(lastRun.termination)?.reason ?? null;
  if (lastRun.status === 'finished') return reason === 'aborted' ? 'error' : 'done';
  return 'error';
}

// ── tools 校验（§6.1 / §6.4）────────────────────────────────────────────────────
/**
 * 校验 tools 声明。`required=true`（起 run 的请求）⇒ 必须是数组；`required=false`（无 text 建会话）
 * ⇒ 允许缺省（undefined/无此键）。返回归一化后的数组（原声明，`tool_snapshot` 就存它）。
 */
function validateTools(tools, { required }) {
  if (tools === undefined || tools === null) {
    if (required) {
      throw badRequest('tools', 'tools 必填（起 run 的请求必须声明工具数组）',
        'tools is required for a request that starts a run');
    }
    return [];
  }
  if (!Array.isArray(tools)) {
    throw badRequest('tools', 'tools 必须是数组', 'tools must be an array');
  }
  const seen = new Set();
  for (let i = 0; i < tools.length; i += 1) {
    const t = tools[i];
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      throw badRequest(`tools[${i}]`, '每个工具声明必须是对象', 'each tool declaration must be an object');
    }
    const name = t.name;
    if (typeof name !== 'string' || name.trim() === '') {
      throw badRequest(`tools[${i}].name`, '工具 name 必须为非空字符串', 'tool name must be a non-empty string');
    }
    if (RESERVED_TOOL_NAMES.has(name)) {
      throw badRequest('tools', `工具名与保留名冲突：${name}`,
        `tool name collides with a reserved name: ${name}`, { field: 'tools', conflicting: [name] });
    }
    if (seen.has(name)) {
      throw badRequest('tools', `工具名重复：${name}`, `duplicate tool name: ${name}`,
        { field: 'tools', conflicting: [name] });
    }
    seen.add(name);
    if (t.description !== undefined && t.description !== null) {
      // 只校类型；长度不在入口拒绝（§6.4 clip 口径，见上面常量区注释）。
      if (typeof t.description !== 'string') {
        throw badRequest(`tools[${i}].description`, '工具 description 必须为字符串', 'tool description must be a string');
      }
    }
    if (t.input_schema !== undefined && t.input_schema !== null) {
      if (typeof t.input_schema !== 'object' || Array.isArray(t.input_schema)) {
        throw badRequest(`tools[${i}].input_schema`, '工具 input_schema 必须为对象', 'tool input_schema must be an object');
      }
    }
  }
  return tools;
}

/** 校验用户输入文本。`required=true` ⇒ 必须非空字符串；返回裁剪后的安全文本。 */
function validateText(text, { required }) {
  if (text === undefined || text === null) {
    if (required) {
      throw badRequest('text', 'text 必填', 'text is required');
    }
    return null;
  }
  if (typeof text !== 'string') {
    throw badRequest('text', 'text 必须为字符串', 'text must be a string');
  }
  const safe = text;
  if (required && safe.trim() === '') {
    throw badRequest('text', 'text 不能为空', 'text must not be empty');
  }
  if (safe.length > MAX_TEXT_LENGTH) {
    throw badRequest('text', `text 超过 ${MAX_TEXT_LENGTH} 字符上限`, `text exceeds the ${MAX_TEXT_LENGTH}-character limit`,
      { field: 'text', limit: MAX_TEXT_LENGTH });
  }
  return safe;
}

// ── 归属 / 存在性（§7.2）───────────────────────────────────────────────────────
/**
 * `:id` 路由的存在性 + 归属校验：会话必须是**该 token**（同 `subject_type='agent_api'` + `subject_id`
 * = 令牌 id + 同 `user_id`）拥有。别的 token / 别的用户 / 不存在 → 一律 404 `session_not_found`（不泄露存在性）。
 */
async function assertAgentSession(pool, { userId, subjectId, sessionId }) {
  const res = await pool.query(
    `SELECT id, title, status, last_seq, origin, subject_type, subject_id, user_id
       FROM chat_sessions
      WHERE id = $1 AND user_id = $2 AND subject_type = 'agent_api' AND subject_id = $3
      LIMIT 1`,
    [sessionId, userId, subjectId],
  );
  const row = res.rows?.[0];
  if (!row) throw notFound();
  return row;
}

// ── run 创建事务（§4.5 / §5.3 item 1）────────────────────────────────────────────
/**
 * 在**给定 client / 事务**内创建 run：预写用户轮到 transcript（`appendUserInputTurn`）、插 `messages`
 * 锚点（`content=''`）、插 `runs` 行（`executor='portal'`、`status='queued'`、`tool_snapshot`，**不插
 * `run_queue`**）、关联锚点 `run_id`、写 `run_events` 的 `run_start`（`allocSeq` 发号）。
 * `run_start` payload 带 `prompt_version`（§6.5：system prompt 版本记在 run 上，供审计与复现；
 * 落点选 `run_events` 而不是加列：additive、不动 `runs` 表结构、不破坏既有 payload 断言）。
 * 与既有 `POST /api/sessions/:id/messages` 同一落点模式。
 */
async function startAgentRun(client, { sessionId, text, toolSnapshot }) {
  // ① 用户消息锚点的 seq（与 run_events 共用 last_seq 分配器）。
  const seqRes = await client.query(
    `UPDATE chat_sessions SET last_seq = last_seq + 1, updated_at = now() WHERE id = $1 RETURNING last_seq`,
    [sessionId],
  );
  const msgSeq = Number(seqRes.rows[0].last_seq);
  // ② 锚点行：`content` 恒写空串（正文真相在 transcript），`synthetic` 走列默认。
  const msg = await client.query(
    `INSERT INTO messages (session_id, seq, role, content, attachments)
     VALUES ($1, $2, 'user', '', '[]'::jsonb)
     RETURNING id, seq`,
    [sessionId, msgSeq],
  );
  const messageId = msg.rows[0].id;
  // ③ 预写用户轮（下一 run 引擎从 store.load 重建上文，缺这句就吃掉用户的话）。
  await appendUserInputTurn(client, { key: sessionId, text, messageId });
  // ④ run 行：容器无关（executor=portal），不排 run_queue。
  const runId = crypto.randomUUID();
  await client.query(
    `INSERT INTO runs (id, session_id, status, trigger_kind, executor, tool_snapshot)
     VALUES ($1, $2, 'queued', 'user_send', 'portal', $3)
     RETURNING id, status`,
    [runId, sessionId, JSON.stringify(toolSnapshot)],
  );
  await client.query(`UPDATE messages SET run_id = $2 WHERE id = $1`, [messageId, runId]);
  // ⑤ `run_start` 事件（`allocSeq` 发号，client_event_id 稳定可重放）。
  const evSeq = await allocSeq(client, sessionId);
  await client.query(
    `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
     VALUES ($1, $2, $3, $4, 'run_start', $5, now())
     ON CONFLICT (run_id, client_event_id) DO NOTHING`,
    [runId, sessionId, evSeq, `${runId}:run_start`, JSON.stringify({ tool_snapshot: toolSnapshot, prompt_version: AGENT_SYSTEM_PROMPT_VERSION })],
  );
  return { runId, seq: msgSeq };
}

// ── 五个端点的业务实现 ──────────────────────────────────────────────────────────

/** POST /api/agent/sessions —— 建会话（`text` 给时同事务起首个 run）。 */
async function createAgentSession(pool, { userId, subjectId, body, headers, ctx }) {
  const hasText = body.text !== undefined && body.text !== null;
  // `text` 一旦给了就必须是非空字符串（空串会让下游 `appendUserInputTurn` 抛 TypeError ⇒ 500）；
  // 完全不给（undefined/null）才是「建空会话」。
  const text = validateText(body.text, { required: hasText });
  // `text` 给 ⇒ tools 必填（§6.1）；无 text ⇒ tools 可选（空会话首个 run 前没有工具面）。
  const tools = validateTools(body.tools, { required: hasText });

  const key = idempotency.normalizeKey(headers['idempotency-key']);
  if (key == null) {
    throw badRequest('Idempotency-Key', 'Idempotency-Key 必填', 'the Idempotency-Key header is required',
      { field: 'Idempotency-Key' });
  }
  // 评审 SHOULD-FIX（cp-2612310958-m6d9g5 #2）：幂等台账按 (user_id, endpoint, key) 去重，而 endpoint
  // 是 v1 固定串 ⇒ 同一用户手投两个 token 用同一 key + 同 body 会互相回放（第二个 token 拿到第一个
  // token 建的会话）。建会话端点没有路径参数可隔离 ⇒ 把 token 作用域编进 endpoint。
  // continue 端点无需改：endpoint 已含 sessionId，而 session 本身按 token 归属（跳 token 早就是 404）。
  const endpoint = `POST /api/agent/sessions#${subjectId}`;
  const payload = { text: hasText ? text : null, tools };
  const requestHash = agentRequestHash(payload);

  const out = await idempotency.executeWithIdempotency(
    pool, { userId, endpoint, key, requestHash, log: ctx?.log ?? console },
    async (record) => {
      // LLM 上游预检（§5.4）：无绑定 → 409 llm_not_configured；模型缺失 → 409 llm_model_not_found。
      // 位置：幂等 fn 内、开业务事务与写 transcript 之前（失败不进台账、不建会话/不建 run）。
      // 评审 SHOULD-FIX（#3）：只在**真的要起 run**（`hasText`）时预检——空会话（不带 text）不跑任何
      // LLM，没绑定的用户也该能先建好会话稍后再 continue（continue 自己会预检）。
      if (hasText) {
        await llm.assertFdeLlmReady(pool, userId, { gateway: ctx?.llmGateway ?? null });
      }
      // 工单 270102-25：每令牌活跃 run 上限从运行时配置热读。**在开业务事务之前**读：热读自己会向
      // 池子再借一条连接，在事务里读 = 一个请求同时占两条连接，小池子会自己咬死自己（而这一格
      // 的读侧永不抛、最多等 1.5s，挂在那里的形状是「每个建 run 都慢一下」，更难查）。
      const tokenRunLimit = hasText
        ? await readAgentApiMaxActiveRunsPerToken({ pool, config: ctx?.config, log: ctx?.log ?? console })
        : null;

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // 评审 BLOCKING（cp-2612311035-fr282m #1）：每 owner 并发上限必须与「建 run」同临界区。
        // 同 owner 的建 run 事务用 advisory 事务锁串行化，再在事务内计数 ⇒ 并发请求不会都读到 <4。
        if (hasText) {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`agent_api_owner:${userId}`]);
          await assertOwnerRunQuota(client, userId);
          // 工单 270102-25：同一把锁下再卡一道每令牌闸（两个上限取更严者）。
          await assertTokenRunQuota(client, subjectId, tokenRunLimit);
        }
        const title = hasText && typeof text === 'string' ? clipTitle(text) : '';
        const ins = await client.query(
          `INSERT INTO chat_sessions
             (user_id, title, title_source, status, origin, subject_type, subject_id, mode, cwd, project_id, kind)
           VALUES ($1, $2, 'auto', 'active', 'agent_api', 'agent_api', $3, 'writable', NULL, NULL, 'main')
           RETURNING id, last_seq`,
          [userId, title, subjectId],
        );
        const sessionId = ins.rows[0].id;
        let runId = null;
        let state = 'idle';
        if (hasText) {
          const started = await startAgentRun(client, { sessionId, text, toolSnapshot: tools });
          runId = started.runId;
          state = 'busy'; // 有活跃 run
        }
        const responseBody = runId ? { session_id: sessionId, run_id: runId, state } : { session_id: sessionId, state };
        // 评审 #6：变更必须同事务留审计（审计写失败即抛 ⇒ 随业务事务一起回滚，不会出现「有变更无审计」）。
        // details 只放 id/计数，**不放密钥与全文**（audit_log 是管理员可读的）。
        await auth.audit(client, {
          actorId: userId, action: 'agent_api.session_created', target: sessionId,
          details: { session_id: sessionId, run_id: runId, tools_count: tools.length },
        });
        await record(client, 202, responseBody);
        await client.query('COMMIT');
        return { statusCode: 202, response: responseBody };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release?.();
      }
    },
  );
  return { status: out.statusCode, body: out.response };
}

/** POST /api/agent/sessions/:id/messages —— 续会话（只发新消息，不发历史，起新 run）。 */
async function continueAgentSession(pool, { userId, subjectId, sessionId, body, headers, ctx }) {
  await assertAgentSession(pool, { userId, subjectId, sessionId });
  const text = validateText(body.text, { required: true });
  const tools = validateTools(body.tools, { required: true });

  const key = idempotency.normalizeKey(headers['idempotency-key']);
  if (key == null) {
    throw badRequest('Idempotency-Key', 'Idempotency-Key 必填', 'the Idempotency-Key header is required',
      { field: 'Idempotency-Key' });
  }
  const endpoint = `POST /api/agent/sessions/${sessionId}/messages`;
  const requestHash = agentRequestHash({ text, tools });

  const out = await idempotency.executeWithIdempotency(
    pool, { userId, endpoint, key, requestHash, log: ctx?.log ?? console },
    async (record) => {
      await llm.assertFdeLlmReady(pool, userId, { gateway: ctx?.llmGateway ?? null });
      // 工单 270102-25：同 create，每令牌上限在**开事务之前**热读（那里写了为什么不能在事务里读）。
      const tokenRunLimit = await readAgentApiMaxActiveRunsPerToken(
        { pool, config: ctx?.config, log: ctx?.log ?? console },
      );
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // 同会话续写串行化：先锁 session 行（同 postMessage 口径），再查活跃 run，避免并发双写撞
        // `runs_one_active_per_session` 唯一索引变成 500。
        await client.query('SELECT id FROM chat_sessions WHERE id = $1 FOR UPDATE', [sessionId]);
        // 同会话已有活跃 run → 409 run_in_progress（先于 owner 配额，语义更准）。
        const active = await client.query(
          `SELECT id FROM runs WHERE session_id = $1 AND status IN ${ACTIVE_RUN_STATES} LIMIT 1`,
          [sessionId],
        );
        if (active.rows?.length) {
          throw new SessionError('run_in_progress', '该会话已有进行中的 run', {
            httpStatus: 409, en: 'a run is already active on this session',
          });
        }
        // 评审 BLOCKING #1：owner 并发上限与建 run 同临界区（owner advisory 事务锁 + 事务内计数）。
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`agent_api_owner:${userId}`]);
        await assertOwnerRunQuota(client, userId);
        // 工单 270102-25：同 create，同锁下再卡每令牌闸。
        await assertTokenRunQuota(client, subjectId, tokenRunLimit);
        const started = await startAgentRun(client, { sessionId, text, toolSnapshot: tools });
        // 评审 #6：发消息（起新 run）同事务留审计。
        await auth.audit(client, {
          actorId: userId, action: 'agent_api.message_posted', target: sessionId,
          details: { session_id: sessionId, run_id: started.runId, tools_count: tools.length },
        });
        const responseBody = { run_id: started.runId, state: 'busy' };
        await record(client, 202, responseBody);
        await client.query('COMMIT');
        return { statusCode: 202, response: responseBody };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release?.();
      }
    },
  );
  return { status: out.statusCode, body: out.response };
}

/** GET /api/agent/sessions/:id —— 查询会话状态。 */
async function getAgentSession(pool, { userId, subjectId, sessionId }) {
  const s = await assertAgentSession(pool, { userId, subjectId, sessionId });
  const active = await pool.query(
    `SELECT id, status FROM runs WHERE session_id = $1 AND status IN ${ACTIVE_RUN_STATES}
     ORDER BY queued_at DESC LIMIT 1`,
    [sessionId],
  );
  const activeRun = active.rows?.[0] ?? null;
  const last = await pool.query(
    `SELECT id, status, termination FROM runs WHERE session_id = $1 AND status IN ('finished', 'failed')
     ORDER BY queued_at DESC LIMIT 1`,
    [sessionId],
  );
  const lastRun = last.rows?.[0] ?? null;
  const state = deriveState({ activeRun, lastRun });

  const pending = await pool.query(
    `SELECT call_id, seq, tool_name, args, created_at FROM agent_tool_calls
      WHERE session_id = $1 AND status = 'pending' ORDER BY seq ASC`,
    [sessionId],
  );
  const pendingToolCalls = (pending.rows ?? []).map((r) => ({
    call_id: r.call_id, seq: Number(r.seq), tool: r.tool_name,
    args: r.args ?? null, created_at: r.created_at,
  }));

  // `last_answer`：最后一条 assistant 投影正文（不读 messages.content）。无投影正文 → null。
  const lastAnswer = await projectLastAnswer(pool, sessionId);

  const out = {
    session_id: sessionId,
    title: s.title ?? '',
    state,
    last_seq: Number(s.last_seq),
    pending_tool_calls: pendingToolCalls,
  };
  if (activeRun) out.current_run = { run_id: activeRun.id, status: activeRun.status };
  if (lastAnswer != null) out.last_answer = lastAnswer;
  return { status: 200, body: out };
}

/** GET /api/agent/sessions/:id/messages —— 取全量历史（正文来自 transcript 投影 + agent_tool_calls 按 seq 合并）。 */
async function getAgentHistory(pool, { userId, subjectId, sessionId, afterSeq, limit }) {
  const s = await assertAgentSession(pool, { userId, subjectId, sessionId });
  const after = Number.isFinite(afterSeq) && afterSeq >= 0 ? afterSeq : 0;
  const lim = Number.isFinite(limit) && limit > 0 ? Math.min(limit, MAX_HISTORY_LIMIT) : DEFAULT_HISTORY_LIMIT;

  // 锚点（seq 游标窗口）：正文投影不读 content（只 synthetic 才带 content 兜底）。
  const anchors = await pool.query(
    `SELECT id, run_id, seq, role, CASE WHEN synthetic THEN content END AS content, synthetic,
            attachments, cancelled_at, created_at
       FROM messages WHERE session_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT $3`,
    [sessionId, after, lim],
  );
  const anchorRows = anchors.rows ?? [];
  const userAnchors = await pool.query(
    `SELECT id, run_id, seq, synthetic, content AS anchor_text, created_at
       FROM messages WHERE session_id = $1 AND role = 'user' AND seq > $2 ORDER BY seq ASC`,
    [sessionId, after],
  );
  // transcript 全量（投影需要跨轮取证正文，不受 seq 窗口限制）。
  const transcript = await pool.query(
    `SELECT run_id, round, dedup_key, record, created_at, append_seq FROM transcript_rounds
      WHERE transcript_key = $1 ORDER BY round ASC, append_seq ASC`,
    [sessionId],
  );
  const transcriptRows = stampAppendSeqNonEnumerable(transcript.rows ?? []);
  const facts = collectTranscriptFacts(transcriptRows);
  // issue #261231-09（方案 C）：预写走 pending 后，用户刚发、run 未执行时正文只在 events 通道的
  // `input-pending` 行。与 `sessions.js#getSession` 同口径：造伪行**只喂展示投影**（`facts` 已用原始行算好，
  // 伪行不污染折叠/压缩事实）。零待办/读不动 ⇒ 空 ⇒ 逐字不变。引擎物化后真行已在轮行/messages ⇒ 不重复。
  const pendingRows = anchorRows.length > 0
    ? await collectPendingInputRows(pool, { sessionId, transcriptRows }).catch(() => [])
    : [];
  const projection = projectSessionMessages({
    sessionId,
    anchors: anchorRows,
    userAnchors: userAnchors.rows ?? [],
    transcriptRows: pendingRows.length > 0 ? [...transcriptRows, ...pendingRows] : transcriptRows,
    textualizedRunIds: new Set(),
    facts,
  });
  const messages = projection.map((m) => ({
    seq: Number(m.seq),
    role: m.role,
    content: m.content ?? '',
    run_id: m.run_id ?? null,
    created_at: m.created_at,
  }));

  const toolCalls = await pool.query(
    // 评审 SHOULD-FIX（#4）：与锚点同一个 `lim`——锚点有 LIMIT 而 tool_calls 没有 ⇒ 长会话每次拉历史
    // 都全表投该会话的工具调用，窗口游标失去意义（响应体可达性取决于工具量，不受 limit 约束）。
    `SELECT call_id, seq, tool_name, args, status, result, error, created_at, completed_at
       FROM agent_tool_calls WHERE session_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT $3`,
    [sessionId, after, lim],
  );
  const tool_calls = (toolCalls.rows ?? []).map((r) => ({
    call_id: r.call_id, seq: Number(r.seq), tool: r.tool_name, args: r.args ?? null,
    status: r.status, result: r.result ?? null, error: r.error ?? null,
    created_at: r.created_at, completed_at: r.completed_at ?? null,
  }));

  return { status: 200, body: { messages, tool_calls, last_seq: Number(s.last_seq) } };
}

/** POST /api/agent/sessions/:id/cancel —— 取消活跃 run（置 `cancel_requested_at`；实际 abort 属执行器切片）。 */
async function cancelAgentRun(pool, { userId, subjectId, sessionId }) {
  await assertAgentSession(pool, { userId, subjectId, sessionId });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const active = await client.query(
      `SELECT id FROM runs WHERE session_id = $1 AND status IN ${ACTIVE_RUN_STATES}
       ORDER BY queued_at DESC LIMIT 1`,
      [sessionId],
    );
    const run = active.rows?.[0];
    if (!run) {
      throw new SessionError('no_active_run', '该会话没有进行中的 run', {
        httpStatus: 409, en: 'no active run on this session',
      });
    }
    await client.query(
      `UPDATE runs SET status = 'cancelling', cancel_requested_at = COALESCE(cancel_requested_at, now())
        WHERE id = $1`,
      [run.id],
    );
    // 评审 #6：取消（变更 run 状态）同事务留审计；target=runId，session_id 入 details。
    await auth.audit(client, {
      actorId: userId, action: 'agent_api.run_cancelled', target: run.id,
      details: { session_id: sessionId, run_id: run.id },
    });
    await client.query('COMMIT');
    return { status: 202, body: { run_id: run.id, state: 'busy' } };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release?.();
  }
}

// ── 读侧投影辅助 ────────────────────────────────────────────────────────────────
/** 最后一条 assistant 投影正文（无 → null）。复用与历史端点同一投影路径。 */
async function projectLastAnswer(pool, sessionId) {
  const anchors = await pool.query(
    `SELECT id, run_id, seq, role, CASE WHEN synthetic THEN content END AS content, synthetic,
            attachments, cancelled_at, created_at
       FROM messages WHERE session_id = $1 ORDER BY seq ASC`,
    [sessionId],
  );
  const anchorRows = anchors.rows ?? [];
  if (!anchorRows.some((r) => r.role === 'assistant')) return null;
  const userAnchors = await pool.query(
    `SELECT id, run_id, seq, synthetic, content AS anchor_text, created_at
       FROM messages WHERE session_id = $1 AND role = 'user' ORDER BY seq ASC`,
    [sessionId],
  );
  const transcript = await pool.query(
    `SELECT run_id, round, dedup_key, record, created_at, append_seq FROM transcript_rounds
      WHERE transcript_key = $1 ORDER BY round ASC, append_seq ASC`,
    [sessionId],
  );
  const transcriptRows = stampAppendSeqNonEnumerable(transcript.rows ?? []);
  const projection = projectSessionMessages({
    sessionId,
    anchors: anchorRows,
    userAnchors: userAnchors.rows ?? [],
    transcriptRows,
    textualizedRunIds: new Set(),
    facts: collectTranscriptFacts(transcriptRows),
  });
  for (let i = projection.length - 1; i >= 0; i -= 1) {
    const m = projection[i];
    if (m.role === 'assistant' && !m.synthetic) {
      const text = m.content ?? '';
      if (String(text).trim() !== '') return text;
    }
  }
  return null;
}

/** 首条用户消息截断出的默认标题（零 LLM，与既有 auto-title 同尺 ≤30 字）。 */
function clipTitle(text) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (t === '') return '';
  return t.length > 30 ? `${t.slice(0, 29)}…` : t;
}

// ── 工具结果端点（§6.3 / §6.6，#1359 切片 2）───────────────────────────────
/**
 * 比对已记录的终态结果与本次提交结果是否一致（幂等判定）。`storedRow.status` 反推 ok
 * （done ⇒ ok:true、error ⇒ ok:false）；ok 不同直接判不一致。同 ok 比规范化 payload（
 * stableStringify，键序无关）——写入时已经 clipToolResultPayload 同尺处理 ⇒ 同请求必得到同值。
 */
function resultPayloadMatches(storedRow, ok, clippedValue) {
  const storedOk = storedRow.status === 'done';
  if (storedOk !== ok) return false;
  const storedVal = ok ? storedRow.result : storedRow.error;
  return stableStringify(storedVal ?? null) === stableStringify(clippedValue ?? null);
}

/** call_id 形状（`atc_` ordered ID，varchar(32)）：非法形状→null⇒404（不让脏字符串进 DB）。 */
function decodeToolCallId(raw) {
  let id;
  try { id = decodeURIComponent(raw || ''); } catch { return null; }
  return /^atc_[A-Za-z0-9_-]{1,28}$/.test(id) ? id : null;
}

/**
 * POST /api/agent/sessions/:id/tool-calls/:call_id/result —— 属主 token 回带一个 caller 工具结果。
 *
 * CAS `pending → done|error`（§6.3）：`UPDATE ... WHERE status='pending' RETURNING` 的 rowCount 裁决
 * 并发（胜者写事件/审计；败者重读按幂等/409）。同事务写 `agent_tool_result` run_event（run_id=行的，
 * seq 由 allocSeq 发号，client_event_id 稳定 `${call_id}:result`）与 `audit_log`（details 只放 id/status/ok）。
 * 结果正文进模型上下文前按 §6.4 裁剪 20KiB。重复同结果幂等 200（不新增事件/审计）、异结果 409；
 * timeout/cancelled 409 不改行；call_id 不存在/跨会话 404。
 */
async function submitToolCallResult(pool, { userId, subjectId, sessionId, callId, body }) {
  await assertAgentSession(pool, { userId, subjectId, sessionId }); // 跨 token → 404 session_not_found
  if (typeof body.ok !== 'boolean') {
    throw badRequest('ok', 'ok 必须为布尔值', 'ok must be a boolean', { field: 'ok' });
  }
  const rawPayload = body.ok ? body.content : body.error;
  if (!body.ok && rawPayload === undefined) {
    throw badRequest('error', 'ok=false 时 error 必填', 'error is required when ok is false', { field: 'error' });
  }
  const clipped = clipToolResultPayload(body.ok, rawPayload); // §6.4 安全裁剪
  const newStatus = body.ok ? 'done' : 'error';
  // jsonb 列：done 写 result（error=null）、error 写 error（result=null）。
  const resultCol = body.ok ? JSON.stringify(clipped.value ?? null) : null;
  const errorCol = body.ok ? null : JSON.stringify(clipped.value ?? null);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const upd = await client.query(
      `UPDATE agent_tool_calls
          SET status = $3, result = $4, error = $5, completed_at = now()
        WHERE call_id = $1 AND session_id = $2 AND status = 'pending'
        RETURNING id, run_id, session_id, status`,
      [callId, sessionId, newStatus, resultCol, errorCol],
    );
    const won = upd.rows?.[0];
    if (won) {
      const evSeq = await allocSeq(client, sessionId);
      const eventPayload = { call_id: callId, status: newStatus, ok: body.ok };
      const evIns = await client.query(
        `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
         VALUES ($1, $2, $3, $4, 'agent_tool_result', $5, now())
         ON CONFLICT (run_id, client_event_id) DO NOTHING
         RETURNING ts`,
        [won.run_id, sessionId, evSeq, `${callId}:result`, JSON.stringify(eventPayload)],
      );
      await auth.audit(client, {
        actorId: userId, action: 'agent_api.tool_result', target: callId,
        details: { session_id: sessionId, run_id: won.run_id, call_id: callId, status: newStatus, ok: body.ok },
      });
      await client.query('COMMIT');
      // 落库后推给在线 SSE 客户端（#1359 评审）：只推胜出写入；幂等/冲突不推。
      // 推送是 best-effort：已 COMMIT 的业务结果不因内存 hub 写失败而回报错误。
      try {
        notifySessionEvents(sessionId, [{
          seq: evSeq, ts: evIns.rows?.[0]?.ts ?? new Date().toISOString(),
          run_id: won.run_id, type: 'agent_tool_result', payload: eventPayload,
        }]);
      } catch { /* 在线连接断开等：持久事件已落库，客户端重连可补发 */ }
      // §6.3（#1362 3b）：叫醒同进程里等这一次调用的中继。与 SSE 同理放在 COMMIT 之后——
      // 唤醒了但行还没落库 = 让等待者读到一个假 pending。丢唤醒不致命（中继有轮询兜底）。
      try { notifyToolResultSettled(callId); } catch { /* 唤醒只加速，不改业务结果 */ }
      return { status: 200, body: { call_id: callId, status: newStatus } };
    }
    // rowCount=0：重读现有行裁决（并发败者 / 重复 / 过期 / 不存在）。
    const cur = await client.query(
      `SELECT status, result, error, run_id FROM agent_tool_calls WHERE call_id = $1 AND session_id = $2`,
      [callId, sessionId],
    );
    const row = cur.rows?.[0];
    if (!row) {
      await client.query('ROLLBACK').catch(() => {});
      throw toolCallNotFound();
    }
    if (row.status === 'timeout' || row.status === 'cancelled') {
      // §6.3：迟到结果拒收但必须审计（不改 agent_tool_calls 行、不写事件）；审计提交后再抛 409。
      await auth.audit(client, {
        actorId: userId, action: 'agent_api.tool_result', target: callId,
        details: { session_id: sessionId, run_id: row.run_id, call_id: callId, status: row.status, ok: body.ok },
      });
      await client.query('COMMIT');
      throw toolCallExpired();
    }
    await client.query('ROLLBACK').catch(() => {});
    if (resultPayloadMatches(row, body.ok, clipped.value)) {
      return { status: 200, body: { call_id: callId, status: row.status } }; // 幂等
    }
    throw toolCallAlreadyResolved();
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release?.();
  }
}

// ── SSE 端点访问校验（§2.18.5 / §3.4，#1359）───────────────────────────
// agent-api.js 不 import http.js（单向依赖）：本模块只做「路径判定 + 会话归属 + 游标校验」，
// 真正的 `text/event-stream` 传输由 http.js `streamSessionEvents` 承担。
/** `/api/agent/sessions/:id/events` 形状判定：命中返回解码后的 sessionId（非法 id→null），否则 null。 */
export function isAgentSsePath(pathname) {
  const m = /^\/api\/agent\/sessions\/([^/]+)\/events$/.exec(pathname);
  return m ? decodeId(m[1]) : null;
}
/**
 * SSE 访问校验：解码 id + assertAgentSession（跨 token 404）+ 每 token 限流 + Last-Event-ID
 * 游标解析/越界。非 SSE 路径或非 GET 返回 null（调用方回落 routeAgentApi）。错误一律抛 SessionError
 * （http.js 在写 SSE 头之前捕获 ⇒ 正常 JSON 错误）。返回 `{ sessionId, lastEventId }`。
 */
export async function assertAgentSseAccess({ method, pathname, query, headers, pool, session }) {
  if (method !== 'GET') return null;
  const sessionId = isAgentSsePath(pathname);
  if (sessionId == null) return null;
  const userId = session.user.id;
  const subjectId = session.token.id;
  assertTokenRateLimit(subjectId); // 与其余端点同口径限流（先于归属校验）
  const s = await assertAgentSession(pool, { userId, subjectId, sessionId }); // 跨 token 404
  const raw = headers?.['last-event-id'] ?? query?.get?.('last_event_id');
  let lastEventId = null;
  if (raw !== undefined && raw !== null && raw !== '') {
    lastEventId = Number(raw);
    if (!Number.isInteger(lastEventId) || lastEventId < 0) {
      throw badRequest('Last-Event-ID', 'Last-Event-ID 必须为非负整数',
        'Last-Event-ID must be a non-negative integer', { field: 'Last-Event-ID' });
    }
    if (lastEventId > Number(s.last_seq)) {
      throw new SessionError('not_found', 'last_event_id 超出该会话范围', {
        httpStatus: 404, en: 'last_event_id beyond session',
      });
    }
  }
  // §7.3：SSE 连接成功（校验通过、即将开流）写一条审计；失败连接不写。
  await auth.audit(pool, {
    actorId: userId, action: 'agent_api.sse_connected', target: sessionId,
    details: { session_id: sessionId, last_event_id: lastEventId },
  });
  return { sessionId, lastEventId };
}

// ── 路由分发（§3.1，路径匹配 + 方法校验）──────────────────────────────────────────
function methodNotAllowed() {
  return new SessionError('method_not_allowed', '请求方法不被允许', {
    httpStatus: 405, en: 'method not allowed',
  });
}
function decodeId(raw) {
  // 只解 UUID 形态（与会话主键同型）；非法 id → 404（不泄露存在性，路径不存在与非法同形）。
  // 评审 NIT（#9）：旧正则宽到 `[0-9a-fA-F-]{36}` ⇒ 36 个连字符也算合法 id（白一次 DB 往返）。
  // 换成与 sessions.js#UUID_RE 逐字同款的严格 UUID：形状不过 ⇒ null ⇒ 404。
  let id;
  try { id = decodeURIComponent(raw || ''); } catch { return null; } // 畸形 %xx ⇒ 404，不是 500
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : null;
}
function parseNonNegInt(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : NaN;
}

/**
 * `/api/agent/*` 的路径分发 + 方法校验。入参已由 http.js 备齐（认证过的 session、读好的 body、query）。
 * 返回 `{status, body}`（由 http.js `sendJson`）；业务/校验错误一律抛 `SessionError`。
 */
export async function routeAgentApi({ method, pathname, query, headers, body, pool, session, ctx }) {
  const userId = session.user.id;
  const subjectId = session.token.id;
  // 评审 #5：每 token 请求限流（五个端点均适用，含读端点）——先于入参校验，挡住只打空请求的滥用。
  assertTokenRateLimit(subjectId);
  // 评审 NIT（#10）：非对象 JSON 体（`[]` / `"x"` / `3`）不是合法请求体——旧写法把它静默当成 `{}`，
  // 报错点漂到后面的字段校验（说「text 必填」而不是「你发的不是对象」）。一律 400 validation_failed。
  // 缺省（null/undefined，GET 或不带体）仍是 `{}`。
  if (body !== undefined && body !== null && (typeof body !== 'object' || Array.isArray(body))) {
    throw badRequest('body', '请求体必须是 JSON 对象', 'request body must be a JSON object', { field: 'body' });
  }
  const reqBody = body ?? {};

  // POST /api/agent/sessions
  if (pathname === '/api/agent/sessions') {
    if (method !== 'POST') throw methodNotAllowed();
    return createAgentSession(pool, { userId, subjectId, body: reqBody, headers, ctx });
  }

  // GET /api/agent/sessions/:id/events —— SSE 事件流（#1359）。
  // 正常 GET 已在 http.js 认证缝里由 `assertAgentSseAccess` + `streamSessionEvents` 流式接管（不走 sendJson）；
  // 能落到这里的只有**非 GET** 方法（http.js 只在 method==='GET' 时拦），一律 405。
  if (isAgentSsePath(pathname) !== null) throw methodNotAllowed();

  // POST /api/agent/sessions/:id/tool-calls/:call_id/result —— 回带 caller 工具结果（#1359）。
  const tcr = /^\/api\/agent\/sessions\/([^/]+)\/tool-calls\/([^/]+)\/result$/.exec(pathname);
  if (tcr) {
    if (method !== 'POST') throw methodNotAllowed();
    const tcSessionId = decodeId(tcr[1]);
    if (!tcSessionId) throw notFound();
    const callId = decodeToolCallId(tcr[2]);
    if (!callId) throw toolCallNotFound();
    return submitToolCallResult(pool, { userId, subjectId, sessionId: tcSessionId, callId, body: reqBody });
  }

  // /api/agent/sessions/:id[/sub]
  const m = /^\/api\/agent\/sessions\/([^/]+)(?:\/(messages|cancel))?$/.exec(pathname);
  if (!m) throw notFound(); // 命名空间内未知子路径 → 404
  const sessionId = decodeId(m[1]);
  if (!sessionId) throw notFound();
  const sub = m[2];

  if (!sub) {
    if (method !== 'GET') throw methodNotAllowed();
    return getAgentSession(pool, { userId, subjectId, sessionId });
  }
  if (sub === 'messages') {
    if (method === 'POST') {
      return continueAgentSession(pool, { userId, subjectId, sessionId, body: reqBody, headers, ctx });
    }
    if (method === 'GET') {
      const afterSeq = parseNonNegInt(query.get('after_seq'));
      const limit = parseNonNegInt(query.get('limit'));
      if (Number.isNaN(afterSeq) || Number.isNaN(limit)) {
        throw badRequest('after_seq', 'after_seq / limit 必须为非负整数', 'after_seq / limit must be non-negative integers');
      }
      return getAgentHistory(pool, { userId, subjectId, sessionId, afterSeq, limit });
    }
    throw methodNotAllowed();
  }
  if (sub === 'cancel') {
    if (method !== 'POST') throw methodNotAllowed();
    return cancelAgentRun(pool, { userId, subjectId, sessionId });
  }
  throw notFound();
}

// 导出业务实现供单测直接调用（不经 http.js）。
/** 测试钩子：清空每 token 请求限流窗口（单测互不串扰）。 */
export function __resetAgentRateLimitsForTests() {
  tokenRequestWindows.clear();
}

export const __internals = {
  createAgentSession, continueAgentSession, getAgentSession, getAgentHistory, cancelAgentRun,
  submitToolCallResult, validateTools, validateText, deriveState, agentRequestHash, assertAgentSession,
  isAgentSsePath, assertAgentSseAccess, AGENT_REQUEST_LIMIT, AGENT_MAX_ACTIVE_RUNS_PER_OWNER,
};
