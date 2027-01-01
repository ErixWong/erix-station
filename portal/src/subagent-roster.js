// issue #270101-01 —— delegate 子 run 的**纯映射 + 查询常量**共享叶子模块。
//
// 来历：#1304 T11a 把 `delegate` 控制面（list/status/result/tail/cancel）改读 DB 时，把「DB 行 →
// 名册 `state` / RosterRecord」这套映射写死在 `subagent-control.js` 里。本单（#270101）把 portal UI 的
// delegates 两个 GET 端点（`delegation.js`）也从文件读改成 DB 读，两处要**同一份**映射，不能各抄一份
// 导致「工具说 completed、UI 说 running」这种漂移 ⇒ 把纯函数与查询常量下沉到这里，两边 import。
//
// 依赖方向（红线，避免环）：本模块**不 import** `delegation.js` / `internal.js` / `transcript-fold.js`——
// 它只做纯映射与 SQL 常量，谁都能安全 import。`CHILD_RUN_ID_RE` 的正本仍留在 `delegation.js`（写侧/
// 路径校验用），本模块不需要它（子会话 id 由调用方剥好前缀再传进来）。
//
// 逐值口径见 `docs/design/subagent-sessions.md` §16（控制面读 DB）与 `docs/api/portal.md` §4.4c（UI 读侧）。

/** = 上游 roster 的 RESULT_TEXT_LIMIT：终稿正文在名册/DTO 里的截断上限。 */
export const RESULT_TEXT_LIMIT = 4000;
/** = 上游 roster 的 ERROR_MESSAGE_LIMIT：错误正文截断上限。 */
export const ERROR_MESSAGE_LIMIT = 1000;

/** 站内「正常收尾」的 termination.reason 集合（对齐 runner 的 STATION_OK_BUT_ENGINE_FAILED 反向 + 引擎收尾）。 */
export const STATION_OK_REASONS = new Set(['end_turn', 'judge_done', 'no_tool', 'continuation_exhausted']);
/** DB 里仍算「活着」的 run 状态（其余皆终态）。 */
export const ACTIVE_STATUSES = new Set(['queued', 'running', 'cancelling']);

const reasonOf = (termination) => {
  if (typeof termination === 'string') return termination;
  const r = termination?.reason;
  return typeof r === 'string' ? r : undefined;
};

const toMs = (d) => (d instanceof Date ? d.getTime() : (d == null ? null : Number(d)));

/** 截断：返回 `{ text, truncated }`，未截断时 `truncated=false`（调用方据此决定写不写 `resultTruncated` 键）。 */
function clip(text, limit) {
  const s = typeof text === 'string' ? text : '';
  if (s.length <= limit) return { text: s, truncated: false };
  return { text: s.slice(0, limit), truncated: true };
}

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

/**
 * 单条 DB 行 + 已取到的 `resultText`（终稿原文，未截）→ 上游 RosterRecord 形状（只写有值的键）。
 *
 * `resultText` 由调用方喂（DB 版从 `fetchRunAssistantText` 取，UI 读侧可不喂 ⇒ 只出不含终稿的骨架），
 * 这里只负责**截断 + 键裁剪**，因此可脱离 DB 直接单测。`deadlineAt` 站内不存 ⇒ 省略；`transcriptPath`
 * 不给假路径（DB 版不需要）⇒ 省略。`termination` 出**字符串** reason（对象形态取 `.reason`），与
 * `delegation.js` 的 DTO 白名单一致（非字符串 ⇒ 下游按 null 处理）。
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

/** 归一化后的单条子行（`chat_sessions` × `runs` 联表）→ 内部 snake→camel 形状，喂给纯映射函数。 */
export function normalizeChildRow(raw) {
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

// SELECT 口径：联 `chat_sessions`（作用域 = parent_session_id + kind='subagent'）与 `runs`。
// 一个子 run 一次入队 ⇒ 每子会话一行 `runs`（#1304 T11a 同口径；注意 `max_attempts` 是 `run_queue` 列、
// 不是 `runs` 列，不能据此断言行数）；仍 `ORDER BY r.queued_at DESC LIMIT 1` 兜底防御意外多行。
export const CHILD_SELECT_COLUMNS = `
       s.id AS child_session_id, s.parent_run_id, s.cwd,
       r.id AS run_id, r.model, r.termination, r.status, r.error,
       r.queued_at, r.started_at, r.ended_at`;

export const LIST_CHILDREN_SQL = `
  SELECT ${CHILD_SELECT_COLUMNS}
    FROM chat_sessions s
    JOIN runs r ON r.session_id = s.id
   WHERE s.parent_session_id = $1 AND s.kind = 'subagent'
   ORDER BY r.queued_at ASC`;

export const SINGLE_CHILD_SQL = `
  SELECT ${CHILD_SELECT_COLUMNS}
    FROM chat_sessions s
    JOIN runs r ON r.session_id = s.id
   WHERE s.id = $1 AND s.kind = 'subagent' AND s.parent_session_id = $2
   ORDER BY r.queued_at DESC
   LIMIT 1`;
