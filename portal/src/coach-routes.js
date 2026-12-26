// portal/src/coach-routes.js —— 进度教练的 HTTP 业务层（issue #974 S3，工单 §3/§4）。
//
// 三个端点（GET / PUT / POST-check）的读 / 写 / 立即检查：DTO 组装 + 入参校验 + 调用循环的单会话入口。
// **SQL 只在本文件与读侧 fetchCoachDto（sessions.js）里**；http.js 只做「匹配 + 鉴权 + 转发」。
//
// 依赖方向（单向、无环）：coach-routes → { sessions（fetchSession/SessionError/fetchCoachDto/buildCoachDto）,
//   coach-loop（runCoachForSession）, coach.js（常量/纯逻辑） }。sessions.js **不** import 本文件。
import { fetchSession, SessionError, fetchCoachDto, buildCoachDto } from './sessions.js';
import { runCoachForSession } from './coach-loop.js';
import { COACH_MIN_INTERVAL_MS, COACH_MAX_INTERVAL_MS } from './coach.js';

// 立即检查的服务端硬上限（工单 §3：同步执行，服务端上限 30s；内部判定调用另在 coach-judge 限 20s）。
const COACH_CHECK_TIMEOUT_MS = 30_000;
// 取「最后终态 run 的 ended_at」——写侧响应算 next_check_at 用（读侧 fetchCoachDto 自带同款 LATERAL）。
const LAST_TERMINAL_RUN_SQL = `SELECT ended_at FROM runs
  WHERE session_id = $1 AND status IN ('finished','failed')
  ORDER BY queued_at DESC LIMIT 1`;

/** 属主 / 存在性 / 归档：同 GET /api/sessions/:id（fetchSession 抛 404，不泄露存在性）。 */
async function assertCanAccess(pool, userId, sessionId) {
  return fetchSession(pool, sessionId, userId, { includeArchived: false });
}

/** issue #1299（评审 261226-02）：子会话只读——教练的写入口（PUT / coach / 立即检查）一律 409。 */
function assertWritable(session) {
  if (session?.kind === 'subagent') {
    throw new SessionError('session_read_only', '子会话为只读，不接受用户输入', { httpStatus: 409, en: 'subagent sessions are read-only and do not accept user input' });
  }
}

/** 写侧：从 `RETURNING` 行算 DTO；有行则补一次「最后终态 run ended_at」得到 next_check_at（工单 §3：响应来自 RETURNING）。 */
async function dtoFromWriteRow(pool, sessionId, row, now) {
  if (!row) return buildCoachDto({ coach: null, now });
  const ended = (await pool.query(LAST_TERMINAL_RUN_SQL, [sessionId])?.rows?.[0]?.ended_at) ?? null;
  return buildCoachDto({ coach: row, lastRunEndedAt: ended, now });
}

/** GET /api/sessions/:id/coach —— 读教练状态（无行 ⇒ 默认「关」DTO，不建行）。 */
export async function getCoach(pool, { userId, sessionId, now } = {}) {
  await assertCanAccess(pool, userId, sessionId);
  return { coach: await fetchCoachDto(pool, sessionId, { now }) };
}

/**
 * PUT /api/sessions/:id/coach —— 开关 / 间隔（工单 §3 语义，逐条）：
 *   · enabled 出现 ⇒ 必须布尔；interval_ms 出现 ⇒ 必须整数且 ∈[COACH_MIN_INTERVAL_MS, COACH_MAX_INTERVAL_MS]；否则 400 validation_failed。
 *   · 两个都不给 ⇒ 400。
 *   · enabled=true 首次 ⇒ INSERT；曾关过 ⇒ 清 disabled_reason + nudge_count 归零（**nudged_day_count 不清**，否则关了再开绕过日上限）。
 *   · enabled=false ⇒ disabled_reason='user_off' + nudge_count 归零。
 *   · 响应来自 `RETURNING`。
 */
export async function updateCoach(pool, { userId, sessionId, body, now } = {}) {
  assertWritable(await assertCanAccess(pool, userId, sessionId));
  const b = body && typeof body === 'object' ? body : {};
  const hasEnabled = Object.prototype.hasOwnProperty.call(b, 'enabled');
  const hasInterval = Object.prototype.hasOwnProperty.call(b, 'interval_ms');
  if (!hasEnabled && !hasInterval) {
    throw new SessionError('validation_failed', 'enabled 与 interval_ms 至少给一个', { httpStatus: 400, details: { field: 'enabled' }, en: 'at least one of enabled / interval_ms is required' });
  }
  if (hasEnabled && typeof b.enabled !== 'boolean') {
    throw new SessionError('validation_failed', 'enabled 必须是布尔', { httpStatus: 400, details: { field: 'enabled' }, en: 'enabled must be a boolean' });
  }
  let interval = null;
  if (hasInterval) {
    const v = b.interval_ms;
    if (!Number.isInteger(v) || v < COACH_MIN_INTERVAL_MS || v > COACH_MAX_INTERVAL_MS) {
      throw new SessionError('validation_failed', `interval_ms 必须是 ${COACH_MIN_INTERVAL_MS}..${COACH_MAX_INTERVAL_MS} 的整数`, { httpStatus: 400, details: { field: 'interval_ms' }, en: 'interval_ms must be an integer within range' });
    }
    interval = v;
  }

  // 只给 interval_ms（未给 enabled）：不动开关，只改间隔；无行 ⇒ 0 行 ⇒ 默认「关」DTO（200）。
  if (!hasEnabled) {
    const res = await pool.query(
      `UPDATE session_coach SET interval_ms = $2, updated_at = now() WHERE session_id = $1 RETURNING *`,
      [sessionId, interval],
    );
    return { coach: await dtoFromWriteRow(pool, sessionId, res?.rows?.[0] ?? null, now) };
  }

  if (b.enabled === true) {
    // issue #1157：重新武装旧行时把心跳也归到现在——否则该行 `created_at` 很老、`ticked_at`
    // 停在关闭前（> 3 分钟），PUT 的响应体自己就会报 `degraded`，直到下一拍心跳。
    const res = await pool.query(
      `INSERT INTO session_coach (session_id, enabled, disabled_reason, interval_ms, nudge_count, updated_at, ticked_at)
       VALUES ($1, true, NULL, COALESCE($2, 1200000), 0, now(), now())
       ON CONFLICT (session_id) DO UPDATE SET
         enabled = true, disabled_reason = NULL, nudge_count = 0,
         interval_ms = COALESCE($2, session_coach.interval_ms), ticked_at = now(), updated_at = now()
       RETURNING *`,
      [sessionId, interval],
    );
    return { coach: await dtoFromWriteRow(pool, sessionId, res?.rows?.[0] ?? null, now) };
  }

  // enabled === false：关了再关（行已存在）也照写 user_off + nudge_count 归零；nudged_day_count 不动。
  const res = await pool.query(
    `INSERT INTO session_coach (session_id, enabled, disabled_reason, interval_ms, nudge_count, updated_at)
     VALUES ($1, false, 'user_off', COALESCE($2, 1200000), 0, now())
     ON CONFLICT (session_id) DO UPDATE SET
       enabled = false, disabled_reason = 'user_off', nudge_count = 0,
       interval_ms = COALESCE($2, session_coach.interval_ms), updated_at = now()
     RETURNING *`,
    [sessionId, interval],
  );
  return { coach: await dtoFromWriteRow(pool, sessionId, res?.rows?.[0] ?? null, now) };
}

/**
 * POST /api/sessions/:id/coach/check —— 立即检查（同步，服务端上限 30s）。
 * 忽略时间闸与退避，其余闸全保留；这次投递也计数（走 runCoachForSession 的共享 nudge 记账）。
 * 三档 409：coach_disabled（未武装）/ coach_no_evidence（无终态 run）/ coach_busy（租约在飞）。
 */
export async function checkCoach(pool, { userId, sessionId, config, log, notify, judge, postMessage, now } = {}) {
  assertWritable(await assertCanAccess(pool, userId, sessionId));
  let timer;
  const run = runCoachForSession(pool, sessionId, { config, log, notify, judge, postMessage, ignoreTimeGate: true });
  const budget = new Promise((_res, rej) => {
    timer = setTimeout(() => rej(new SessionError('coach_timeout', '立即检查超时，请稍后重试', { httpStatus: 504, en: 'coach check timed out' })), COACH_CHECK_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
  });
  let result;
  try {
    result = await Promise.race([run, budget]);
  } finally {
    clearTimeout(timer);
  }
  if (result?.reason === 'disabled') throw new SessionError('coach_disabled', '教练未开启', { httpStatus: 409, en: 'coach is not armed' });
  if (result?.reason === 'no_evidence') throw new SessionError('coach_no_evidence', '还没有可判定的完成记录', { httpStatus: 409, en: 'no finished run to evaluate yet' });
  if (result?.reason === 'busy') throw new SessionError('coach_busy', '上一次检查仍在进行', { httpStatus: 409, en: 'a coach check is already in flight' });
  // ran:true 或 reason==='not_due'（其余闸门挡下）⇒ 都回当前状态（不报错；state 是派生值）。
  return { coach: await fetchCoachDto(pool, sessionId, { now }) };
}
