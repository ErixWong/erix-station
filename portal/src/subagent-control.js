// issue #1304 M3 T11a —— delegate 控制面（list / status / result / tail / cancel）改读 DB。
//
// 背景（docs/design/subagent-sessions.md §16 / .zh.md §16）：上游 `erix-agent@0.40.1` 的 `createDelegateTool`
// 没有可注入的**名册读口**（`rosterDir` 文件读死在库里）。本站的裁决是：**引擎照旧写** roster / 租约文件做自身
// 簿记，但**读侧的唯一真相改成 DB** —— 宿主在 `runner/lib/delegation.js` 的 `execute` 包装里拦截非 `run` 的
// action，走 IPC → agentd → 本模块（portal 内部端点）。于是删掉名册文件后 `list/status/result/tail/cancel`
// 仍回答正确。
//
// 只读性：本模块五动作里**唯一写动作是 `cancel`**（把子 run 置 `cancelling` + `cancel_requested_at`），
// 停止的实际收敛由 agentd 心跳（`stop_run_ids` → `abortRun(child,'stop_heartbeat')`，T9 已有）负责，
// 本模块**绝不**直接写 `finished`。
//
// 作用域（关键）：**子按父会话聚合**（`chat_sessions.parent_session_id = parentSessionId`），不是按父 run。
// 这样「父派完子就退、结果由同会话的后续 run 取」这条链（#261227-08 强制后台子）能跨 run 看到本会话的所有子。
import { InternalError } from './internal.js';
import { CHILD_RUN_ID_RE } from './delegation.js';
import { fetchRunAssistantText } from './session-text.js';
import { foldLedgerRecords } from './transcript-fold.js';

// ── 与上游逐字同值的常量（写侧由 `tool.js` 定，这里读侧对齐） ────────────────────
export const RESULT_TEXT_LIMIT = 4000;   // = 上游 roster 的 RESULT_TEXT_LIMIT
export const ERROR_MESSAGE_LIMIT = 1000; // = 上游 roster 的 ERROR_MESSAGE_LIMIT
export const TAIL_LIMIT_DEFAULT = 8;     // = 上游 tail.js 的 TAIL_LIMIT_DEFAULT
export const TAIL_LIMIT_MAX = 20;        // = 上游 tail.js 的 TAIL_LIMIT_MAX
export const TAIL_TEXT_DEFAULT = 300;    // = 上游 tail.js 的 TAIL_TEXT_LIMIT_DEFAULT
export const TAIL_TEXT_MAX = 1000;       // = 上游 tail.js 的 TAIL_TEXT_LIMIT_MAX
export const ARGS_DIGEST_LIMIT = 120;    // = 上游 tail.js 的 argsDigest 截断（JSON.stringify 后截 120）

/** 站内「正常收尾」的 termination.reason 集合（对齐 runner 的 STATION_OK_BUT_ENGINE_FAILED 反向 + 引擎收尾）。 */
export const STATION_OK_REASONS = new Set(['end_turn', 'judge_done', 'no_tool', 'continuation_exhausted']);
/** DB 里仍算「活着」的 run 状态（其余皆终态）。 */
export const ACTIVE_STATUSES = new Set(['queued', 'running', 'cancelling']);

/** 控制面支持的读/写动作（`run` 不经这里——runner 的 `execute` 包装让 `run` 走上游 executeTool）。 */
export const CONTROL_ACTIONS = new Set(['list', 'status', 'result', 'tail', 'cancel']);

// 父 run id 形状闸（非 uuid ⇒ 400 validation_failed，与 internal.js requireUuid 同口径）。
const UUID_TEXT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const reasonOf = (termination) => {
  if (typeof termination === 'string') return termination;
  const r = termination?.reason;
  return typeof r === 'string' ? r : undefined;
};

/**
 * DB 行（经 `normalizeChildRow` 归一后的 camel 形状：`status` / `termination` / `startedAt`）→ 名册 `state`。
 *
 * · 活跃（queued / running / cancelling）⇒ `started_at` 有值 = `running`，否则 = `queued`；
 * · 终态且 `termination.reason === 'aborted'` ⇒ `aborted`（不论 status 是 finished 还是 failed：
 *   被心跳停下来的子会以 aborted 收尾，这是本站唯一能把「人为停」读出来的信号）；
 * · `status === 'finished'` 且 reason ∈ 正常收尾集合 ⇒ `completed`；
 * · 其余（`failed`、`max_rounds_cap`、`stall`、以及站内被归一为 `failed` 的超时家族）⇒ `failed`。
 *
 * 与上游 `TERMINATION_TO_STATE` 的差异是**有意**的：站内没有 `timeout` state（超时在 `rosterTerminationForCode`
 * 已归成 aborted/failed），且 `no_tool`/`continuation_exhausted` 在站内是正常收尾（上游表里缺省落 failed）。
 */
export function stateFromDb(row = {}) {
  const status = row.status;
  if (ACTIVE_STATUSES.has(status)) return row.startedAt ? 'running' : 'queued';
  const reason = reasonOf(row.termination);
  if (reason === 'aborted') return 'aborted';
  if (status === 'finished' && STATION_OK_REASONS.has(reason)) return 'completed';
  return 'failed';
}

const toMs = (d) => (d instanceof Date ? d.getTime() : (d == null ? null : Number(d)));
/** 截断：返回 `{ text, truncated }`，未截断时 `truncated=false`（调用方据此决定写不写 `resultTruncated` 键）。 */
function clip(text, limit) {
  const s = typeof text === 'string' ? text : '';
  if (s.length <= limit) return { text: s, truncated: false };
  return { text: s.slice(0, limit), truncated: true };
}

/**
 * 单条 DB 行 + 已取到的 `resultText`（终稿原文，未截）→ 上游 RosterRecord 形状（只写有值的键）。
 *
 * `resultText` 由调用方喂（DB 版从 `fetchRunAssistantText` 取），这里只负责**截断 + 键裁剪**，
 * 因此可脱离 DB 直接单测。`deadlineAt` 站内不存 ⇒ 省略；`transcriptPath` 不给假路径（DB 版 tail 不需要）⇒ 省略。
 */
export function rosterRecordFromDb(row = {}, { resultText } = {}) {
  const record = {
    runId: `sub-${row.childSessionId}`,
    state: stateFromDb(row),
    // createdAt / updatedAt 是名册的水位字段（库只比较不解释）：createdAt=queued_at、updatedAt=ended_at??started_at??queued_at。
    createdAt: toMs(row.queuedAt),
    updatedAt: toMs(row.endedAt ?? row.startedAt ?? row.queuedAt),
  };
  if (row.parentRunId) record.parentRunId = row.parentRunId;
  if (row.cwd) record.cwd = row.cwd;
  if (row.model) record.model = row.model;
  if (row.termination !== undefined && row.termination !== null) record.termination = row.termination;
  if (row.endedAt != null) record.endedAt = toMs(row.endedAt);
  // 活跃子没有终稿：`resultText` 传 null/undefined ⇒ 不写这两个键。
  if (typeof resultText === 'string') {
    const { text, truncated } = clip(resultText, RESULT_TEXT_LIMIT);
    record.resultText = text;
    if (truncated) record.resultTruncated = true;
  }
  const errMessage = typeof row.error?.message === 'string' ? row.error.message : null;
  if (errMessage) record.errorMessage = clip(errMessage, ERROR_MESSAGE_LIMIT).text;
  return record;
}

/** 与上游 tail.js 的 `digestArgs` 同口径：`JSON.stringify(args ?? null)` 后截 120。 */
export function digestArgs(args) {
  let s;
  try { s = JSON.stringify(args ?? null); } catch { s = '"[unserializable]"'; }
  if (typeof s !== 'string') s = String(s);
  return s.length > ARGS_DIGEST_LIMIT ? s.slice(0, ARGS_DIGEST_LIMIT) : s;
}

/** 把一段文本按 \n 切成逻辑行（空串切成单空行，与上游一致），供 tail 逐行投影。 */
function splitLines(text) {
  const s = typeof text === 'string' ? text : '';
  return s.split('\n');
}

/**
 * 折叠后的账本记录（`foldLedgerRecords` 的输出，轮载体带 `.messages`）→ 上游 `tail.js` 同形行。
 *
 * 投影口径逐字对齐上游 `projectTailRows`：
 * · 非 message 轮行（无 messages / 无 tool_use）⇒ `{round, kind:'round', role:undefined, text}`（content 空串）；
 * · message 轮逐条消息：含 `tool_use` 块 ⇒ 每个一块 `{round, kind:'tool', tool, argsDigest}`；
 *   否则 ⇒ `{round, kind:'message', role, text}`，`text` 再按 \n 切成多行。
 * 切尾窗口先折再切：先对本函数入参（已折叠）投影成逻辑消息流，再取尾部 `limit` 行，超限夹住不报错。
 */
export function projectTailRows(foldedRecords = [], { limit = TAIL_LIMIT_DEFAULT, textLimit = TAIL_TEXT_DEFAULT } = {}) {
  const rows = [];
  for (const record of foldedRecords) {
    if (record == null) continue;
    const round = record.round;
    const messages = Array.isArray(record.messages) ? record.messages : null;
    if (messages === null) {
      // 非折叠正文的轮行（例如纯 tool_use 载体或旧行）：content 缺省空串（0.18 后轮行不再携 content）。
      const content = typeof record.content === 'string' ? record.content : '';
      for (const line of splitLines(content)) rows.push({ round, kind: 'round', text: line });
      continue;
    }
    for (const message of messages) {
      if (message == null) continue;
      const blocks = Array.isArray(message.content) ? message.content : null;
      const toolUse = blocks?.filter((b) => b && b.type === 'tool_use') ?? [];
      if (toolUse.length > 0) {
        for (const b of toolUse) rows.push({ round, kind: 'tool', tool: b.name, argsDigest: digestArgs(b.args) });
        // tool_use 行不再输出这条消息的 text（与上游同：工具调用行与正文行是分开的）。
        continue;
      }
      const text = typeof message.text === 'string' ? message.text
        : (blocks ? blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join('') : '');
      for (const line of splitLines(text)) rows.push({ round, kind: 'message', role: message.role, text: line });
    }
  }
  // 截每行 text 到 textLimit，并夹 limit 尾窗口（先折再切：投影已完成，这里切最后 limit 行）。
  const clipped = rows.map((r) => (r.text != null && r.text.length > textLimit
    ? { ...r, text: r.text.slice(0, textLimit) }
    : r));
  const truncated = clipped.length > limit;
  const tail = truncated ? clipped.slice(clipped.length - limit) : clipped;
  // 给行补 1..N 的 seq（与上游 tail 的行序号口径一致：投影后重排，非 DB 原始 seq）。
  return { rows: tail.map((r, i) => ({ seq: i + 1, ...r })), truncated };
}

// ── DB 作用域取数 ───────────────────────────────────────────────────────────────

/** 归一化后的单条子行（`chat_sessions` × `runs` 联表）→ 本模块内部 snake→camel 形状，喂给纯映射函数。 */
function normalizeChildRow(raw) {
  return {
    childSessionId: raw.child_session_id,
    parentRunId: raw.parent_run_id ?? undefined,
    cwd: raw.cwd ?? undefined,
    runId: raw.run_id,
    model: raw.model ?? undefined,
    termination: raw.termination ?? null,
    status: raw.status,
    error: raw.error ?? null,
    queuedAt: raw.queued_at,
    startedAt: raw.started_at,
    endedAt: raw.ended_at,
  };
}

// SELECT 口径：联 `chat_sessions`（作用域 = parent_session_id + kind='subagent'）与 `runs`
// （子 max_attempts=1 ⇒ 每子会话恰一行；仍 `ORDER BY queued_at DESC LIMIT 1` 兜底）。
const CHILD_SELECT_COLUMNS = `
       s.id AS child_session_id, s.parent_run_id, s.cwd,
       r.id AS run_id, r.model, r.termination, r.status, r.error,
       r.queued_at, r.started_at, r.ended_at`;

// 一条语句同时拿「父是否本容器当前有效认领」+ 父会话 id：claim 谓词逐字同 internal.js#assertClaimToken
// （`lease_until > now()`），只是把父 run 的 session / 属主 / 属主容器一并带出，省两次往返。
const PARENT_GATE_SQL = `
  SELECT r.session_id, s.user_id, q.owner_container_id, q.claim_token
    FROM runs r
    JOIN chat_sessions s ON s.id = r.session_id
    JOIN run_queue q ON q.run_id = r.id
   WHERE r.id = $1 AND q.lease_until > now()
   LIMIT 1`;

const LIST_CHILDREN_SQL = `
  SELECT ${CHILD_SELECT_COLUMNS}
    FROM chat_sessions s
    JOIN runs r ON r.session_id = s.id
   WHERE s.parent_session_id = $1 AND s.kind = 'subagent'
   ORDER BY r.queued_at ASC`;

const SINGLE_CHILD_SQL = `
  SELECT ${CHILD_SELECT_COLUMNS}
    FROM chat_sessions s
    JOIN runs r ON r.session_id = s.id
   WHERE s.id = $1 AND s.kind = 'subagent' AND s.parent_session_id = $2
   ORDER BY r.queued_at DESC
   LIMIT 1`;

const TAIL_LEDGER_SQL = `
  SELECT round, record
    FROM transcript_rounds
   WHERE transcript_key = $1
   ORDER BY round ASC, append_seq ASC`;

const CANCEL_UPDATE_SQL = `
  UPDATE runs
     SET status = 'cancelling', cancel_requested_at = COALESCE(cancel_requested_at, now())
   WHERE id = $1 AND status IN ('queued', 'running', 'cancelling')
   RETURNING id`;

/** 校验父认领作用域，返回 `parentSessionId`。鉴权失败一律 throw `InternalError`（http 层翻错误信封）。 */
async function resolveParentScope(pool, { parentRunId, claimToken, user, container }) {
  const res = await pool.query(PARENT_GATE_SQL, [parentRunId]);
  const row = res.rows?.[0];
  // 无行 = 父 run 不存在 / 租约过期 / 已被重领 ⇒ 与 assertClaimToken 同口径（409 lease_lost）。
  if (!row || row.claim_token !== claimToken) {
    throw new InternalError(409, 'lease_lost',
      'claim token mismatch or lease expired (parent run reclaimed)',
      { details: { parent_run_id: parentRunId } });
  }
  if (row.user_id !== user?.id) {
    throw new InternalError(403, 'run_ownership_mismatch', 'parent run does not belong to this container',
      { details: { parent_run_id: parentRunId } });
  }
  if (row.owner_container_id !== container?.id) {
    throw new InternalError(409, 'parent_container_mismatch', 'parent run is claimed by another container',
      { details: { parent_run_id: parentRunId, owner_container_id: row.owner_container_id ?? null } });
  }
  return row.session_id;
}

/**
 * 从模型面 `runId`（`sub-<uuid>`）剥出子会话 id；形状不对返回 null。
 * 注意：正本 `CHILD_RUN_ID_RE`（`delegation.js`）**没有捕获组**（带捕获组的那份是 `internal.js` 的写侧副本），
 * 所以这里用 `m[0].slice(4)` 剥 `sub-` 前缀，而不是 `m[1]`。
 */
export function childSessionIdFromRunId(runId) {
  if (typeof runId !== 'string') return null;
  const m = CHILD_RUN_ID_RE.exec(runId.trim().toLowerCase());
  return m ? m[0].slice('sub-'.length) : null;
}

/**
 * delegate 控制面主入口（portal 内部端点 `/api/internal/subagent-control` 的实现）。
 *
 * 入参：`{ user, container, parentRunId, claimToken, action, childRunId?, limit?, log?, fetchResultText? }`。
 * 容器 token 已在 `http.js` 的 `handleInternal` 开头验过；这里再验 `X-Claim-Token`（父认领）与父归属，
 * 然后按父会话作用域读写子 run。`fetchResultText` 是可注入的终稿取数口（缺省 `fetchRunAssistantText`），
 * 便于单测把它替换掉而不必造全套投影夹具。
 *
 * 返回：逐字对齐上游 `tool.js` 各动作形状（见 docs/design/subagent-sessions.md §16 判据表）。
 * 鉴权失败 ⇒ throw `InternalError`；业务级 `not_found`/`not_running`/`still_running`/`invalid_input`/`unknown_action`
 * ⇒ 正常返回 `{ok:false, ...}`（工具不抛异常）。
 */
export async function controlSubagent(pool, {
  user, container, parentRunId, claimToken, action, childRunId, limit, log,
  fetchResultText = fetchRunAssistantText,
} = {}) {
  if (!CONTROL_ACTIONS.has(action)) {
    return { ok: false, reason: 'unknown_action', action: action ?? null };
  }
  const parentRunIdNorm = typeof parentRunId === 'string' ? parentRunId.trim().toLowerCase() : '';
  if (!UUID_TEXT_RE.test(parentRunIdNorm)) {
    throw new InternalError(400, 'validation_failed', 'parent_run_id 必须是 uuid',
      { details: { field: 'parent_run_id' }, en: 'parent_run_id must be a uuid' });
  }
  const parentSessionId = await resolveParentScope(pool, { parentRunId: parentRunIdNorm, claimToken, user, container });

  // `list` 不需要 childRunId，其余四个动作都要（`invalid_input` 对齐上游 requireChildRunId）。
  let childSessionId = null;
  if (action !== 'list') {
    childSessionId = childSessionIdFromRunId(childRunId);
    if (childSessionId === null) {
      // 非空字符串 runId 形状不对：与上游 requireChildRunId 同形（detail 逐字）。
      return {
        ok: false, reason: 'invalid_input',
        detail: 'action 需要非空字符串 runId',
      };
    }
  }

  switch (action) {
    case 'list': return doList(pool, { parentSessionId, fetchResultText, log });
    case 'status': return doStatus(pool, { parentSessionId, childSessionId, childRunId, fetchResultText, log });
    case 'result': return doResult(pool, { parentSessionId, childSessionId, childRunId, fetchResultText, log });
    case 'tail': return doTail(pool, { parentSessionId, childSessionId, childRunId, limit });
    case 'cancel': return doCancel(pool, { parentSessionId, childSessionId, childRunId });
    default: return { ok: false, reason: 'unknown_action', action: action ?? null };
  }
}

/** 取一个子会话的终稿原文（活跃/无终稿 ⇒ null）。异常按「取不到终稿」处理，不让整个动作挂掉。 */
async function safeResultText(fetchResultText, pool, child) {
  if (!child || ACTIVE_STATUSES.has(child.status)) return null;
  try {
    const got = await fetchResultText(pool, { runId: child.runId, sessionId: child.childSessionId });
    return typeof got?.text === 'string' ? got.text : null;
  } catch {
    return null;
  }
}

async function doList(pool, { parentSessionId, fetchResultText, log }) {
  const res = await pool.query(LIST_CHILDREN_SQL, [parentSessionId]);
  // 每子会话可能因异常带出多行（理论上 max_attempts=1 只一行）：按 child_session_id 去重、保留最后一条
  // （ORDER BY queued_at ASC ⇒ 后到的是较新的 run），并保持首次出现的顺序 = createdAt 升序。
  const byChild = new Map();
  for (const raw of res.rows ?? []) {
    const child = normalizeChildRow(raw);
    byChild.set(child.childSessionId, child);
  }
  const records = [];
  for (const child of byChild.values()) {
    const resultText = await safeResultText(fetchResultText, pool, child);
    records.push(rosterRecordFromDb(child, { resultText }));
  }
  // 空 = []；corrupt/interrupted/foreignOwned/unverified 桶：DB 版没有「损坏文件 / 外来 pid / 未核对」这些
  // 文件读侧才有的桶，一律空数组（保持返回形状与上游逐字一致）。
  void log;
  return { ok: true, records, corrupt: [], interrupted: [], foreignOwned: [], unverified: [] };
}

async function fetchScopedChild(pool, { parentSessionId, childSessionId }) {
  const res = await pool.query(SINGLE_CHILD_SQL, [childSessionId, parentSessionId]);
  const raw = res.rows?.[0];
  return raw ? normalizeChildRow(raw) : null;
}

async function doStatus(pool, { parentSessionId, childSessionId, childRunId, fetchResultText }) {
  const child = await fetchScopedChild(pool, { parentSessionId, childSessionId });
  if (!child) return { ok: false, reason: 'not_found', runId: childRunId };
  const resultText = await safeResultText(fetchResultText, pool, child);
  return { ok: true, record: rosterRecordFromDb(child, { resultText }) };
}

async function doResult(pool, { parentSessionId, childSessionId, childRunId, fetchResultText }) {
  const child = await fetchScopedChild(pool, { parentSessionId, childSessionId });
  if (!child) return { ok: false, reason: 'not_found', runId: childRunId };
  const state = stateFromDb(child);
  if (ACTIVE_STATUSES.has(child.status)) return { ok: false, reason: 'still_running', runId: childRunId, state };
  const out = {
    ok: true,
    runId: childRunId,
    state,
    endedAt: toMs(child.endedAt ?? child.startedAt ?? child.queuedAt),
    termination: child.termination,
  };
  const raw = await safeResultText(fetchResultText, pool, child);
  if (typeof raw === 'string') {
    const { text, truncated } = clip(raw, RESULT_TEXT_LIMIT);
    out.text = text;
    if (truncated) out.truncated = true;
  }
  const errMessage = typeof child.error?.message === 'string' ? child.error.message : null;
  if (errMessage) out.error = clip(errMessage, ERROR_MESSAGE_LIMIT).text;
  // verification / budgetSource：DB 无对应列 ⇒ 不写键（与「无值不写」一致）。
  return out;
}

async function doTail(pool, { parentSessionId, childSessionId, childRunId, limit }) {
  const child = await fetchScopedChild(pool, { parentSessionId, childSessionId });
  if (!child) return { ok: false, reason: 'not_found', runId: childRunId };
  const state = stateFromDb(child);
  const updatedAt = toMs(child.endedAt ?? child.startedAt ?? child.queuedAt);
  // limit / textLimit 夹取（非有限 / 越界一律夹进区间，不报错——与上游 tail 参数钳制同口径）。
  const lim = clampInt(limit, TAIL_LIMIT_DEFAULT, 1, TAIL_LIMIT_MAX);
  const textLimit = TAIL_TEXT_DEFAULT; // 上游无对外 textLimit 入参，固定用缺省 300。
  const res = await pool.query(TAIL_LEDGER_SQL, [childSessionId]);
  const ledgerRows = res.rows ?? [];
  if (ledgerRows.length === 0) {
    return { ok: false, reason: 'no_transcript', runId: childRunId, state, updatedAt };
  }
  const rawRecords = ledgerRows.map((r) => r.record);
  const folded = foldLedgerRecords(rawRecords, { keyOf: (rec) => rec?.dedupKey ?? rec?.roundKey ?? rec?.round });
  const { rows, truncated } = projectTailRows(folded, { limit: lim, textLimit });
  return { ok: true, runId: childRunId, state, updatedAt, rows, truncated, readAt: Date.now() };
}

async function doCancel(pool, { parentSessionId, childSessionId, childRunId }) {
  const child = await fetchScopedChild(pool, { parentSessionId, childSessionId });
  if (!child) return { ok: false, reason: 'not_found', runId: childRunId };
  if (!ACTIVE_STATUSES.has(child.status)) return { ok: false, reason: 'not_running', runId: childRunId };
  const res = await pool.query(CANCEL_UPDATE_SQL, [child.runId]);
  // UPDATE 与查询之间可能已被并发收敛成终态 ⇒ rowCount=0 归 `not_running`（不谎报取消）。
  if ((res.rowCount ?? 0) === 0) return { ok: false, reason: 'not_running', runId: childRunId };
  return { ok: true, runId: childRunId, aborted: true };
}

/** 把入参夹进 [min,max] 整数区间；非有限值用 `fallback`（再夹区间）。 */
function clampInt(value, fallback, min, max) {
  const n = Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(max, Math.max(min, n));
}
