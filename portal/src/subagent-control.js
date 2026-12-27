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
export const ARGS_DIGEST_LIMIT = 300;    // = 上游 tail.js 的 digestArgs 缺省 textLimit（超长末位补 `…`）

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
  const termReason = reasonOf(row.termination);
  if (termReason !== undefined) record.termination = termReason;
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

/** 上游 `tail.js#bound`：超长时末位换 `…`（长度恒 ≤ limit；limit ≤ 1 时只回省略号）。 */
function bound(value, limit) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length <= limit) return text;
  if (limit <= 1) return '…'.slice(0, limit);
  return `${text.slice(0, limit - 1)}…`;
}

/** 与上游 `tail.js#digestArgs` 同口径：`undefined ⇒ ''`；否则紧凑 JSON 后 `bound(raw, limit)`。 */
export function digestArgs(input, limit = TAIL_TEXT_DEFAULT) {
  if (input === undefined) return '';
  let raw;
  try {
    raw = typeof input === 'string' ? input : JSON.stringify(input) ?? '';
  } catch {
    raw = String(input);
  }
  return bound(raw, limit);
}

/** 上游 `tail.js#blockText`：把 content block 的正文摊平成字符串（字符串/块数组/对象.text 三形）。 */
function blockText(value, limit) {
  if (typeof value === 'string') return bound(value, limit);
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      if (typeof item === 'string') parts.push(item);
      else if (item !== null && typeof item === 'object' && typeof item.text === 'string') parts.push(item.text);
    }
    return bound(parts.join('\n'), limit);
  }
  if (value !== null && typeof value === 'object' && typeof value.text === 'string') return bound(value.text, limit);
  return '';
}

/** 上游 `tail.js#contentBlocks`：content 是数组 ⇒ 原样；null/undefined ⇒ 空；否则单块数组。 */
function contentBlocks(message) {
  const content = message?.content;
  if (Array.isArray(content)) return content;
  if (content === undefined || content === null) return [];
  return [content];
}

/**
 * 一条逻辑消息 → 若干行（每个 content block 一行）——**逐字对齐上游 `tail.js#projectMessage`**：
 * `kind` 用块自己的类型词汇（`text`/`tool_use`/`tool_result`/其它原样）；`tool_use` 行带 `tool` + `argsDigest`
 * （取自 `block.input`）且 `text = argsDigest`；`tool_result` 行带 `text = blockText(block.content)`；
 * 其它块带 `text = blockText(block.text ?? block.content)`。**一块一行**（text 块与 tool_use 块各出行）。
 */
export function projectTailMessage(message, round, textLimit) {
  const role = typeof message?.role === 'string' && message.role !== '' ? message.role : undefined;
  const rows = [];
  for (const block of contentBlocks(message)) {
    if (typeof block === 'string') {
      rows.push({ kind: 'text', ...(role === undefined ? {} : { role }), text: bound(block, textLimit) });
      continue;
    }
    if (block === null || typeof block !== 'object') continue;
    const type = typeof block.type === 'string' && block.type !== '' ? block.type : 'unknown';
    const base = { kind: type, ...(role === undefined ? {} : { role }) };
    if (type === 'tool_use') {
      const tool = typeof block.name === 'string' && block.name !== '' ? block.name : undefined;
      const argsDigest = digestArgs(block.input, textLimit);
      rows.push({
        ...base,
        ...(tool === undefined ? {} : { tool }),
        ...(argsDigest === '' ? {} : { argsDigest }),
        text: argsDigest,
      });
      continue;
    }
    if (type === 'tool_result') {
      const tool = typeof block.name === 'string' && block.name !== '' ? block.name : undefined;
      rows.push({ ...base, ...(tool === undefined ? {} : { tool }), text: blockText(block.content, textLimit) });
      continue;
    }
    rows.push({ ...base, text: blockText(block.text ?? block.content, textLimit) });
  }
  return rows;
}

/**
 * 折叠后的账本记录（`foldLedgerRecords` 的输出，轮载体带 `.messages`）→ 上游 `tail.js` 同形行。
 *
 * 投影口径逐字对齐上游 `tail.js`（`foldLedgerMessages` → `projectMessage` → `bound`/`digestArgs`/`blockText`）：
 * 每条消息的每个 content block 出一行；`kind` 用块自身类型；`tool_use` 行带 `tool`+`argsDigest`+`text`；
 * `tool_result` 行带 `text`；`round` 只在安全整数时出现。切尾窗口先折再切：先对（已折叠）记录投影成行，
 * 再取最后 `limit` 行并重排 `seq = 1..N`。
 */
export function projectTailRows(foldedRecords = [], { limit = TAIL_LIMIT_DEFAULT, textLimit = TAIL_TEXT_DEFAULT } = {}) {
  const projected = [];
  for (const record of foldedRecords) {
    if (record == null) continue;
    const round = Number.isSafeInteger(record.round) ? record.round : undefined;
    const messages = Array.isArray(record.messages) ? record.messages : [];
    for (const message of messages) {
      if (message == null) continue;
      for (const row of projectTailMessage(message, round, textLimit)) {
        projected.push(round === undefined ? row : { round, ...row });
      }
    }
  }
  const truncated = projected.length > limit;
  const kept = truncated ? projected.slice(projected.length - limit) : projected;
  return {
    rows: kept.map((row, index) => ({
      seq: index + 1,
      ...(row.round === undefined ? {} : { round: row.round }),
      kind: row.kind,
      ...(row.role === undefined ? {} : { role: row.role }),
      ...(row.tool === undefined ? {} : { tool: row.tool }),
      ...(row.argsDigest === undefined ? {} : { argsDigest: row.argsDigest }),
      text: row.text,
    })),
    truncated,
  };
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

// 行数上限窗口（#1304 T11a 评审 P2-7）：长子账本可能上千行，全量读会拖过 worker 的 15s ipcRequest 超时。
// 取最新 `TAIL_LEDGER_WINDOW + 1` 行（多取一行判 hasMore），再按正序返回给折叠/投影。
export const TAIL_LEDGER_WINDOW = 2000;
const TAIL_LEDGER_SQL = `
  SELECT round, record
    FROM (
      SELECT round, record, append_seq
        FROM transcript_rounds
       WHERE transcript_key = $1
       ORDER BY round DESC, append_seq DESC
       LIMIT ${TAIL_LEDGER_WINDOW + 1}
    ) w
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

/**
 * 取一个子会话的终稿原文（活跃/无终稿 ⇒ null）。
 * `swallowErrors` 缺省 true（`list`/`status` 读不到正文只降级为缺字段，不让整个动作挂掉）；
 * `result` 传 false —— 终稿就是答案本身，DB 读失败必须冒成错误（worker 归一 `control_failed`），
 * 不许让父模型看到 `{ok:true,state:'completed'}` 却以为「子什么都没产出」。
 */
async function safeResultText(fetchResultText, pool, child, { swallowErrors = true } = {}) {
  if (!child || ACTIVE_STATUSES.has(child.status)) return null;
  try {
    const got = await fetchResultText(pool, { runId: child.runId, sessionId: child.childSessionId });
    return typeof got?.text === 'string' ? got.text : null;
  } catch (err) {
    if (swallowErrors) return null;
    throw err;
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
  };
  const termReason = reasonOf(child.termination);
  if (termReason !== undefined) out.termination = termReason;
  const raw = await safeResultText(fetchResultText, pool, child, { swallowErrors: false });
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
  const allRows = res.rows ?? [];
  if (allRows.length === 0) {
    return { ok: false, reason: 'no_transcript', runId: childRunId, state, updatedAt };
  }
  // 窗口多取了 1 行 ⇒ 超出窗口说明还有更早的账本行（truncated 为真）。
  const ledgerHasMore = allRows.length > TAIL_LEDGER_WINDOW;
  const ledgerRows = ledgerHasMore ? allRows.slice(allRows.length - TAIL_LEDGER_WINDOW) : allRows;
  const rawRecords = ledgerRows.map((r) => r.record);
  const folded = foldLedgerRecords(rawRecords, { keyOf: (rec) => rec?.dedupKey ?? rec?.roundKey ?? rec?.round });
  const { rows, truncated } = projectTailRows(folded, { limit: lim, textLimit });
  return { ok: true, runId: childRunId, state, updatedAt, rows, truncated: truncated || ledgerHasMore, readAt: Date.now() };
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

/**
 * 对齐上游 `tail.js#clampLimit`：只有有限数字才取整；`!Number.isInteger(n) || n < 1`（含 0 / 负数 / 非数字）
 * 一律回落 `fallback`；再夹上限。
 */
function clampInt(value, fallback, min, max) {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : NaN;
  if (!Number.isInteger(numeric) || numeric < 1) return fallback;
  return Math.min(max, Math.max(min, numeric));
}
