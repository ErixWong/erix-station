// portal/src/coach-loop.js —— 进度教练的调度循环（issue #974，设计稿 docs/design/coach.md §4）。
//
// 一拍（60s，照 macro-eval 的 `inflight` 去重 + `unref` 定时器 + 启动即一拍）：
//   候选 → 闸门(shouldTick) → 单飞租约(acquireLease) → 判定(judge) → 动作(nextAction 的 sleep/blocked/escalate/nudge)。
//
// 顺序**严格按设计稿 §4**，每个会话**独立 try/catch**，一个失败不影响同拍其它会话。
//
// ⚠ **单副本前提**（与 SSE hub、`macro-eval` 同一前提，§4.3）：一拍只有一个进程在跑。
//   多副本部署会变成「两个进程各催一次」——届时必须先给 `postMessage` 传幂等键或加
//   `pg_advisory_xact_lock(hashtext('coach:' || session_id))`，否则不许上多副本。判据写在代码里，别只写文档。
//
// 全部外部效应都过**可注入的 deps**（默认实现打库 / 打模型），故 `node --test` 下不碰 DB / 网络。
import { postMessage as sessionsPostMessage } from './sessions.js';
import { createNotification } from './notifications.js';
import { getGitLight } from './gitlight.js';
import { fetchUserTextTurns, fetchRunAssistantText, loadTextContext } from './session-text.js';
import { resolveTitleLlmProvider } from './title-llm.js';

import {
  shouldTick, nextAction, formatNudge, tz8Date,
  COACH_MAX_PER_TICK, COACH_ESCALATE_AT,
} from './coach.js';
import { buildEvidencePack, judgeOnce } from './coach-judge.js';

/** 候选查询（设计稿 §4.1 / 工单 §4.1，逐字）。一拍一条，时间闸在 JS 里算（退避依赖 nudge/fail）。 */
export const COACH_CANDIDATE_SQL = `SELECT c.session_id, c.interval_ms, c.nudge_count, c.fail_count, c.nudged_day, c.nudged_day_count,
       c.judging_at, c.ticked_at, s.user_id, s.cwd, s.title,
       r.id AS last_run_id, r.termination, r.ended_at
  FROM session_coach c
  JOIN chat_sessions s ON s.id = c.session_id
  JOIN users u         ON u.id = s.user_id
  LEFT JOIN LATERAL (
    SELECT id, termination, ended_at FROM runs
     WHERE session_id = c.session_id AND status IN ('finished','failed')
     ORDER BY queued_at DESC LIMIT 1
  ) r ON true
 WHERE c.enabled
   AND s.status = 'active'
   AND u.status = 'active'
   AND s.origin = 'human'
   AND EXISTS (SELECT 1 FROM containers ct
                WHERE ct.user_id = s.user_id AND ct.status <> 'removed' AND ct.revoked_at IS NULL)
   AND NOT EXISTS (SELECT 1 FROM runs ar
                    WHERE ar.session_id = c.session_id AND ar.status IN ('queued','running','cancelling'))
   AND NOT EXISTS (SELECT 1 FROM queued_inputs q
                    WHERE q.session_id = c.session_id AND q.status IN ('pending','delivering'))
   AND (c.judging_at IS NULL OR c.judging_at < now() - interval '5 minutes')
   AND r.ended_at IS NOT NULL
 ORDER BY r.ended_at ASC
 LIMIT 5`;

// 投递前重查（§4.4「投递前必须重查 enabled 与 nudge_count 未变」）：0 行 ⇒ 丢弃这次结果、不投、不计账。
// 投递成功后的记账用 §4.3 第二条 CAS SQL（原子自增 + WHERE nudge_count=$4 再兜一道）。
const CAS_GUARD_SQL = `SELECT 1 FROM session_coach
 WHERE session_id = $1 AND enabled AND nudge_count = $2`;
const CAS_NUDGE_SQL = `UPDATE session_coach SET judging_at = NULL, nudge_count = nudge_count + 1, nudged_at = now(),
       nudged_day = $2::date,
       nudged_day_count = CASE WHEN nudged_day = $2::date THEN nudged_day_count + 1 ELSE 1 END,
       last_verdict = 'continue', last_advice = $3, fail_count = 0, checked_at = now(), updated_at = now()
 WHERE session_id = $1 AND enabled AND nudge_count = $4
RETURNING 1`;

/** 把 timestamptz / ISO / epoch ms / Date 归一成毫秒 epoch；取不到 ⇒ null。 */
function toMs(v) {
  if (v == null) return null;
  if (v instanceof Date) { const n = v.getTime(); return Number.isFinite(n) ? n : null; }
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const n = Date.parse(String(v));
  return Number.isFinite(n) ? n : null;
}

/** 从注入的 user→当日已投（Map 或普通对象）取某用户的计数。 */
function userNudgeOf(src, userId) {
  if (!src) return 0;
  if (typeof src.get === 'function') return Number(src.get(userId)) || 0;
  return Number(src[userId]) || 0;
}

/** 通知工厂：severity 恒 info；title 给中文成品（回退面），titleKey + titleParams 是标题真相（#850）。 */
function makeNotify(notify, candidate, { titleKey, title, body }) {
  return notify({
    userId: candidate.user_id,
    severity: 'info',
    title,
    titleKey,
    titleParams: { title: candidate.title ?? '' },
    body: body ?? '',
  });
}

/**
 * 起教练循环。返回 `{ stop(), tick() }`（照 macro-eval 形状）。
 *
 * 注入面（除 log/now/tickMs 外都有打库/打模型的默认实现）：
 *   loadCandidates / loadUserNudgesToday / loadEvidence / judge / postMessage / notify /
 *   acquireLease / releaseLease / markTicked / casGuard / casNudge / disableCoach / recordJudgeFail / markChecked
 */
export function startCoachLoop(pool, config = {}, {
  log = console, now = () => Date.now(), tickMs = 60_000,
  loadCandidates,            // 缺省：跑 COACH_CANDIDATE_SQL
  loadUserNudgesToday,       // 缺省：按候选用户聚合当日已投（user_id -> 当日已投次数）
  loadEvidence,              // 缺省：取 userTurns / assistantText / lastRun / gitLight（gitLight 失败 ⇒ null）
  judge,                     // 缺省：解析 FDE 活绑定 provider 后调 coach-judge.judgeOnce（含桩）
  postMessage,               // 缺省：sessions.js 的 postMessage
  notify,                    // 缺省：notifications.js 的 createNotification
  acquireLease, releaseLease,// 缺省：judging_at 的 CAS / 清空
  markTicked,                // 缺省：写 ticked_at
  casGuard,                  // 缺省：投递前重查 enabled 且 nudge_count 未变
  casNudge,                  // 缺省：§4.3 第二条 CAS（投递成功后记账）
  disableCoach,              // 缺省：enabled=false + disabled_reason
  recordJudgeFail,           // 缺省：fail_count+1 + last_error + last_verdict
  markChecked,               // 缺省：写 checked_at
  markCoachRun,              // 缺省：给教练起的 run 打 run_state.host_coach
} = {}) {
  const cfg = config || {};
  const q = (sql, params) => pool.query(sql, params);

  loadCandidates ??= async () => (await q(COACH_CANDIDATE_SQL)).rows;

  loadUserNudgesToday ??= async (list) => {
    const ids = [...new Set((list || []).map((r) => r.user_id).filter(Boolean))];
    if (ids.length === 0) return new Map();
    const today = tz8Date(now());
    const res = await q(
      `SELECT s.user_id, COALESCE(SUM(c.nudged_day_count), 0)::int AS n
         FROM session_coach c JOIN chat_sessions s ON s.id = c.session_id
        WHERE s.user_id = ANY($1::uuid[]) AND c.nudged_day = $2::date
        GROUP BY s.user_id`,
      [ids, today],
    );
    return new Map(res.rows.map((r) => [r.user_id, Number(r.n) || 0]));
  };

  loadEvidence ??= async (candidate) => {
    const sessionId = candidate.session_id;
    const runId = candidate.last_run_id ?? null;
    // ⚠ 这里的 `context` 必须是 `loadTextContext` 的**产物**（`{userAnchors, transcriptRows}`），
    //   不是 `{sessionId}` 这种壳——`fetchUserTextTurns` 只在 `context` 为空时才自己去 load，
    //   传个壳进去会让它把壳当产物用（真库实测：`userAnchors is not iterable`，证据包因此静默变空）。
    let context = null;
    try { context = await loadTextContext(pool, { sessionId }); } catch (e) { log?.warn?.(`[coach] 读会话文本上下文失败 session=${sessionId}：${e?.message}`); }
    let userTurns = [];
    let assistantText = null;
    try { userTurns = await fetchUserTextTurns(pool, { sessionId, context, limit: 3 }); } catch (e) { log?.warn?.(`[coach] 取用户轮失败 session=${sessionId}：${e?.message}`); }
    if (runId) {
      try { assistantText = await fetchRunAssistantText(pool, { sessionId, runId, context }); } catch (e) { log?.warn?.(`[coach] 取助手正文失败 session=${sessionId}：${e?.message}`); }
    }
    // ⚠ getGitLight 会抛错（cwd 非法 / 目录缺失 / 缺 userSpaceRoot / 无 git），四种取不到一律 ⇒ null（设计稿 §5.1）。
    let gitLight = null;
    if (candidate.cwd && cfg.userSpaceRoot) {
      try {
        const fde = await q(
          `SELECT fde_name FROM containers
            WHERE user_id = $1 AND status <> 'removed' AND revoked_at IS NULL
            ORDER BY created_at DESC LIMIT 1`,
          [candidate.user_id],
        );
        const fdeName = fde.rows?.[0]?.fde_name ?? null;
        if (fdeName) gitLight = await getGitLight({ userSpaceRoot: cfg.userSpaceRoot, fdeName, cwd: candidate.cwd });
      } catch (e) { log?.warn?.(`[coach] git 证据取不到（按「无 git 证据」处理）session=${sessionId}：${e?.message}`); gitLight = null; }
    }
    const lastRun = { termination: candidate.termination ?? null, ended_at: candidate.ended_at ?? null };
    return { userTurns, assistantText, lastRun, gitLight };
  };

  judge ??= async ({ candidate, evidence }) => {
    const provider = await resolveTitleLlmProvider(pool, candidate.user_id, { gatewayUrl: cfg.llmGatewayUrl }).catch(() => null);
    if (!provider) return { verdict: null, advice: '', raw: '', error: 'no_llm_binding' };
    return judgeOnce({ provider, evidence, log, timeoutMs: cfg.coachJudgeTimeoutMs ?? 20_000 });
  };

  postMessage ??= (args) => sessionsPostMessage(pool, args);
  notify ??= (args) => createNotification(pool, args);

  acquireLease ??= async (sessionId) => {
    const res = await q(`UPDATE session_coach SET judging_at = now(), updated_at = now()
       WHERE session_id = $1 AND enabled
         AND (judging_at IS NULL OR judging_at < now() - interval '5 minutes')
       RETURNING 1`, [sessionId]);
    return res.rowCount > 0;
  };
  releaseLease ??= (sessionId) => q(`UPDATE session_coach SET judging_at = NULL WHERE session_id = $1`, [sessionId]);
  markTicked ??= (sessionId) => q(`UPDATE session_coach SET ticked_at = now(), updated_at = now() WHERE session_id = $1`, [sessionId]);
  casGuard ??= async (candidate) => {
    const res = await q(CAS_GUARD_SQL, [candidate.session_id, candidate.nudge_count]);
    return res.rowCount > 0;
  };
  casNudge ??= async (candidate, { today, advice }) => {
    const res = await q(CAS_NUDGE_SQL, [candidate.session_id, today, advice, candidate.nudge_count]);
    return res.rowCount > 0;
  };
  disableCoach ??= (sessionId, reason) => q(
    `UPDATE session_coach SET enabled = false, disabled_reason = $2, judging_at = NULL, updated_at = now()
     WHERE session_id = $1 AND enabled`, [sessionId, reason]);
  recordJudgeFail ??= ({ sessionId, lastError, lastVerdict }) => q(
    `UPDATE session_coach SET fail_count = fail_count + 1, last_error = $2, last_verdict = $3, updated_at = now()
     WHERE session_id = $1`, [sessionId, lastError, lastVerdict]);
  markChecked ??= (sessionId) => q(`UPDATE session_coach SET checked_at = now(), updated_at = now() WHERE session_id = $1`, [sessionId]);
  markCoachRun ??= (runId) => q(
    `UPDATE runs SET run_state = COALESCE(run_state, '{}'::jsonb) || jsonb_build_object('host_coach', true) WHERE id = $1`,
    [runId]);

  let stopped = false;
  let inflight = null;

  async function processOne(candidate, userNudgesToday) {
    const sessionId = candidate.session_id;
    const endedAtMs = toMs(candidate.ended_at);
    let judged = false;
    try {
      // ① 闸门：任一项不过 ⇒ 本拍跳过（**被闸挡下也要写 ticked_at**）。
      const ok = shouldTick({
        now: now(),
        coach: { ...candidate, enabled: true },
        lastRunEndedAt: endedAtMs,
        hasActiveRun: candidate.has_active_run === true,
        hasQueuedInput: candidate.has_queued_input === true,
        hasContainer: candidate.has_container !== false,
        sessionActive: candidate.session_active !== false,
        userActive: candidate.user_active !== false,
        isHumanSession: candidate.is_human_session !== false,
        judgingAt: toMs(candidate.judging_at),
        userNudgesToday: userNudgeOf(userNudgesToday, candidate.user_id),
      });
      await markTicked(sessionId);
      if (!ok) return { skipped: 'gate' };

      // ② 单飞租约：抢不到 ⇒ 不判、不投（§4.4）。
      let leased = false;
      try { leased = await acquireLease(sessionId); } catch (e) { log?.warn?.(`[coach] 抢租约异常 session=${sessionId}：${e?.message}`); leased = false; }
      if (!leased) return { skipped: 'lease' };

      try {
        // ③ 判定（先判后说：这一步不投任何消息）。
        const parts = await loadEvidence(candidate);
        const evidence = buildEvidencePack({
          title: candidate.title,
          cwd: candidate.cwd,
          userTurns: parts?.userTurns,
          assistantText: parts?.assistantText,
          lastRun: parts?.lastRun ?? { termination: candidate.termination ?? null, ended_at: candidate.ended_at ?? null },
          gitLight: parts?.gitLight ?? null,
          coach: candidate,
        });
        let result;
        try {
          result = await judge({ candidate, evidence });
        } catch (e) {
          result = { verdict: null, advice: '', raw: '', error: String(e?.code || e?.message || e || 'judge_failed') };
        }
        judged = true;

        // ④ 判官没按协议答 / 调用失败 ⇒ fail+1、last_error、last_verdict='unclassified'，**不投**；连续 2 次 ⇒ 关 + 通知。
        if (result?.verdict == null) {
          const failCount = (Number(candidate.fail_count) || 0) + 1;
          await recordJudgeFail({ sessionId, lastError: result?.error || 'unclassified', lastVerdict: 'unclassified' });
          if (failCount >= 2) {
            await disableCoach(sessionId, 'degraded');
            await makeNotify(notify, candidate, {
              titleKey: 'notifications.coachDegraded',
              title: '教练：连续判定失败，已自动停用',
              body: `最后错误：${result?.error || 'unclassified'}`,
            });
            return { action: 'degraded' };
          }
          return { action: 'fail' };
        }

        // ⑤ 成功判定（含 done/blocked）⇒ 走动作；投递成功路径里 CAS 会把 fail_count 归零。
        const action = nextAction({ verdict: result.verdict, nudgeCount: candidate.nudge_count, escalateAt: COACH_ESCALATE_AT });
        if (action === 'sleep') {
          await disableCoach(sessionId, 'done');
          await makeNotify(notify, candidate, { titleKey: 'notifications.coachDone', title: '教练：判定已完成，已自动停止督促', body: result.advice || '' });
          return { action: 'done' };
        }
        if (action === 'blocked') {
          await disableCoach(sessionId, 'blocked');
          await makeNotify(notify, candidate, { titleKey: 'notifications.coachBlocked', title: '教练：判定需人工，已自动停止督促', body: result.advice || '' });
          return { action: 'blocked' };
        }
        if (action === 'escalate') {
          await disableCoach(sessionId, 'escalated');
          await makeNotify(notify, candidate, { titleKey: 'notifications.coachEscalated', title: `教练：连续 ${COACH_ESCALATE_AT} 次都还有活，已停止自动督促`, body: result.advice || '' });
          return { action: 'escalated' };
        }

        // ⑥ nudge：**投递前 CAS**（enabled 且 nudge_count 未变才投）→ 投 → 成功后记账。
        const allowed = await casGuard(candidate);
        if (!allowed) return { action: 'dropped' }; // 丢弃这次结果、不投、不计账

        const minutes = Math.max(1, Math.floor((now() - (endedAtMs ?? now())) / 60_000));
        const content = formatNudge({ minutes, advice: result.advice });
        try {
          const posted = await postMessage({
            userId: candidate.user_id, sessionId, content,
            triggerKind: 'synthetic', synthetic: true, config: cfg,
          });
          // §6：给这条 run 打 `run_state.host_coach`（照 host_max_rounds / host_review_only 的 `||` 合并写法）——
          // 面板上「今天 N 次 · X token」要按这个键把教练起的 run 挑出来（`trigger_kind='synthetic'`
          // 混着宏任务与审查 run，分不开）。
          const coachRunId = posted?.run?.id ?? null;
          if (coachRunId) {
            try { await markCoachRun(coachRunId); } catch (e) { log?.warn?.(`[coach] 打 host_coach 标记失败 run=${coachRunId}：${e?.message || e}`); }
          }
        } catch (e) {
          // 409 run_in_progress ⇒ 正常竞态（用户刚发了一条）：静默跳过，fail_count 不变、不投。
          if (e?.code === 'run_in_progress') return { action: 'skipped_run_in_progress' };
          const failCount = (Number(candidate.fail_count) || 0) + 1;
          await recordJudgeFail({ sessionId, lastError: String(e?.code || e?.message || e), lastVerdict: result.verdict });
          if (failCount >= 2) {
            await disableCoach(sessionId, 'degraded');
            await makeNotify(notify, candidate, { titleKey: 'notifications.coachDegraded', title: '教练：连续判定失败，已自动停用', body: String(e?.code || e?.message || e) });
            return { action: 'degraded' };
          }
          return { action: 'fail' };
        }
        await casNudge(candidate, { today: tz8Date(now()), advice: result.advice });
        return { action: 'nudged' };
      } finally {
        // ⑦ 释放租约；**仅当本次真的判出结果**才写 checked_at（判定水位线，不用于判健康）。
        await releaseLease(sessionId);
        if (judged) await markChecked(sessionId);
      }
    } catch (err) {
      // 单会话判定失败**不影响**同拍其它会话（逐个 try/catch，last_error 各自记）。
      log?.warn?.(`[coach] 单会话处理异常 session=${sessionId}：${err?.message || err}`);
      return { action: 'error', error: String(err?.message || err) };
    }
  }

  const tick = async () => {
    if (stopped) return { handled: 0, stopped: true };
    if (inflight) return inflight; // 重入等同一轮（不并发、不静默丢弃）
    const round = (async () => {
      let candidates;
      try {
        candidates = await loadCandidates();
      } catch (err) {
        log?.warn?.(`[coach] 取候选失败（本轮不处理任何会话）：${err?.message || err}`);
        return { handled: 0, roundError: String(err?.message || err) };
      }
      // 按 ended_at 升序、取前 COACH_MAX_PER_TICK（5）个（等得最久的先判）。
      const list = (Array.isArray(candidates) ? candidates : [])
        .slice()
        .sort((a, b) => (toMs(a?.ended_at) ?? 0) - (toMs(b?.ended_at) ?? 0))
        .slice(0, COACH_MAX_PER_TICK);
      if (list.length === 0) return { handled: 0 };

      let userNudgesToday = new Map();
      try {
        userNudgesToday = await loadUserNudgesToday(list);
      } catch (err) {
        log?.warn?.(`[coach] 取用户当日已投失败（按 0 处理）：${err?.message || err}`);
      }

      const results = [];
      for (const candidate of list) {
        results.push(await processOne(candidate, userNudgesToday)); // 逐个 await，自带 try/catch
      }
      return { handled: results.length, results };
    })();
    inflight = round;
    try {
      return await round;
    } finally {
      if (inflight === round) inflight = null;
    }
  };

  void tick(); // 启动即一拍（重启后最该立刻对账）。
  const timer = setInterval(() => { void tick(); }, tickMs);
  if (typeof timer.unref === 'function') timer.unref(); // 定时器不许拖住进程退出。

  return {
    stop() { stopped = true; clearInterval(timer); },
    tick,
  };
}
