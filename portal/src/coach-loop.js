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
import { fetchUserTextTurns, fetchRunAssistantText, loadTextContext } from './session-text.js';
// issue #1276：git 证据改读容器上报的快照（与 `GET /api/git-light` 共用同一份新鲜度/存活口径）。
import { readGitLightSnapshot } from './gitlight-snapshot.js';
import { resolveTitleLlmProvider } from './title-llm.js';

import {
  shouldTick, nextAction, formatNudge, tz8Date, effectiveIntervalMs,
  COACH_MAX_PER_TICK, COACH_ESCALATE_AT, COACH_JUDGE_LEASE_MS,
} from './coach.js';
import { buildEvidencePack, judgeOnce } from './coach-judge.js';
// issue #1177 ②：建议正文的语言段（纯函数，零依赖）。与下面两个读取同属「用户语言只有一份真相」
// 的一个消费点：locale 从 `users.locale` 现查，脏值/没设 ⇒ `''` ⇒ system 与改动前逐字节相同。
import { coachJudgeLocaleSection } from './coach-locale.js';
// issue #1177 片 A：`{{language}}` 占位符（纯函数、零依赖）。先把它在 system 提示词里替换完，
// 再拼语言段（顺序不能反，见下面 `judge` 里的注释）。
import { renderLanguageToken } from './language-token.js';
// 管理台可配的判官 system 提示词（读失败回落内置）。platform-prompts 不 import coach-loop ⇒ 无循环；
// 本模块只在默认 judge 函数体里用（同下面的注入纪律）。
// `ownerLocaleOfUser`：按会话属主现查 `users.locale`（归一与读失败口径共用那个模块，**不复制 SQL**）。
import { readCoachJudgePrompt, ownerLocaleOfUser } from './platform-prompts.js';

/** 每拍一次的**心跳** SQL（issue #1157）：所有 enabled 行都刷，与候选筛选无关（设计稿 §3：`ticked_at` 每拍都写）。 */
export const COACH_HEARTBEAT_SQL = `UPDATE session_coach SET ticked_at = now(), updated_at = now() WHERE enabled`;

/** 候选查询（设计稿 §4.1 / 工单 §4.1，逐字）。一拍一条，时间闸在 JS 里算（退避判定依赖 nudge/fail）。 */
export const COACH_CANDIDATE_SQL = `SELECT c.session_id, c.enabled, c.interval_ms, c.nudge_count, c.fail_count,
       c.nudged_day, c.nudged_day_count, c.judging_at, c.ticked_at, c.checked_at, c.nudged_at,
       c.last_verdict, c.last_advice, c.last_error, c.disabled_reason,
       s.user_id, s.cwd, s.title,
       r.id AS last_run_id, r.termination, r.ended_at,
       EXISTS (SELECT 1 FROM runs ar
                WHERE ar.session_id = c.session_id AND ar.status IN ('queued','running','cancelling')) AS has_active_run,
       -- issue #1303 T10：**活跃子 run 也算忙**（后台子还在跑时催一把只会得到重复劳动）。
       -- 父子关系不在 runs 上而在子会话的 parent_session_id（0070），所以要 JOIN 一层 chat_sessions。
       EXISTS (SELECT 1 FROM chat_sessions cs JOIN runs cr ON cr.session_id = cs.id
                WHERE cs.parent_session_id = c.session_id
                  AND cr.status IN ('queued','running','cancelling')) AS has_active_child_run,
       EXISTS (SELECT 1 FROM queued_inputs q
                WHERE q.session_id = c.session_id AND q.status IN ('pending','delivering')) AS has_queued_input,
       EXISTS (SELECT 1 FROM containers ct
                WHERE ct.user_id = s.user_id AND ct.status <> 'removed' AND ct.revoked_at IS NULL) AS has_container,
       (s.status = 'active') AS session_active,
       (u.status = 'active') AS user_active,
       (s.origin = 'human' AND s.kind = 'main')  AS is_human_session
  FROM session_coach c
  JOIN chat_sessions s ON s.id = c.session_id
  JOIN users u         ON u.id = s.user_id
  LEFT JOIN LATERAL (
    SELECT id, termination, ended_at FROM runs
     WHERE session_id = c.session_id AND status IN ('finished','failed')
     ORDER BY queued_at DESC LIMIT 1
  ) r ON true
 WHERE c.enabled
   AND s.kind = 'main'
   AND (c.judging_at IS NULL OR c.judging_at < now() - interval '5 minutes')
   AND r.ended_at <= now() - (
         c.interval_ms
         * GREATEST(power(2, least(c.nudge_count, 2)), power(2, least(c.fail_count, 2)))
         * interval '1 millisecond')
 ORDER BY r.ended_at ASC
 LIMIT 5`;

// S3（工单 §3/§4）：手动 `POST /check` 的**单会话候选**查询。与 COACH_CANDIDATE_SQL 的区别：
//   ① 不按 `enabled` / 容器 / 活跃 run / 租约过滤——这些是 `runCoachForSession` 要**逐条区分**上报的
//      409 原因（coach_disabled / coach_no_evidence / coach_busy），不能被 WHERE 提前吃掉；
//   ② 额外把闸门信号算成列（has_active_run / has_queued_input / has_container / session_active /
//      user_active / is_human_session）喂 `shouldTick`（自动候选靠 WHERE 保证，故从不选这些列）。
// 含 `has_active_run` 这一列名 ⇒ 测试假库可据此与读侧 DTO 查询区分（读侧无此列）。
export const COACH_SINGLE_SESSION_SQL = `SELECT c.session_id, c.enabled, c.interval_ms, c.nudge_count, c.fail_count,
       c.nudged_day, c.nudged_day_count, c.judging_at, c.ticked_at, c.checked_at, c.nudged_at,
       c.last_verdict, c.last_advice, c.last_error, c.disabled_reason,
       s.user_id, s.cwd, s.title,
       r.id AS last_run_id, r.termination, r.ended_at,
       EXISTS (SELECT 1 FROM runs ar
                WHERE ar.session_id = c.session_id AND ar.status IN ('queued','running','cancelling')) AS has_active_run,
       -- issue #1303 T10：**活跃子 run 也算忙**（后台子还在跑时催一把只会得到重复劳动）。
       -- 父子关系不在 runs 上而在子会话的 parent_session_id（0070），所以要 JOIN 一层 chat_sessions。
       EXISTS (SELECT 1 FROM chat_sessions cs JOIN runs cr ON cr.session_id = cs.id
                WHERE cs.parent_session_id = c.session_id
                  AND cr.status IN ('queued','running','cancelling')) AS has_active_child_run,
       EXISTS (SELECT 1 FROM queued_inputs q
                WHERE q.session_id = c.session_id AND q.status IN ('pending','delivering')) AS has_queued_input,
       EXISTS (SELECT 1 FROM containers ct
                WHERE ct.user_id = s.user_id AND ct.status <> 'removed' AND ct.revoked_at IS NULL) AS has_container,
       (s.status = 'active') AS session_active,
       (u.status = 'active') AS user_active,
       (s.origin = 'human' AND s.kind = 'main')  AS is_human_session
  FROM session_coach c
  JOIN chat_sessions s ON s.id = c.session_id
  JOIN users u         ON u.id = s.user_id
  LEFT JOIN LATERAL (
    SELECT id, termination, ended_at FROM runs
     WHERE session_id = c.session_id AND status IN ('finished','failed')
     ORDER BY queued_at DESC LIMIT 1
  ) r ON true
 WHERE c.session_id = $1`;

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
 * 默认外部效应（打库 / 打模型）。自动 tick（`startCoachLoop`）与手动 `runCoachForSession` **共用同一份**，
 * 各自再按注入覆盖（injected 覆盖了才换）——这是「循环与手动共用一套判定/动作」的落点，别复制粘贴。
 */
// 已导出（issue #1177 ②）：只为了给「默认 judge 到底把语言段拼在哪」这类**调用点**用例能拿到真 deps
//   （注入假 pool 就能跑），不是为了把 DB 接线面开放出去——外部一律走 `startCoachLoop` /
//   `runCoachForSession` 的 `injected` 覆盖（`withOverrides` 只认已定义的键）。
export function makeDefaultDeps(pool, cfg, log, now) {
  const q = (sql, params) => pool.query(sql, params);
  return {
    loadCandidates: async () => (await q(COACH_CANDIDATE_SQL)).rows,

    loadUserNudgesToday: async (list) => {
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
    },

    loadEvidence: async (candidate) => {
      const sessionId = candidate.session_id;
      const runId = candidate.last_run_id ?? null;
      // ⚠ `context` 必须是 `loadTextContext` 的**产物**（`{userAnchors, transcriptRows}`），不是 `{sessionId}` 这种壳：
      //   `fetchUserTextTurns` 只在 `context` 为空时才自己去 load，传壳进去会让它把壳当产物用
      //   （真库实测：`userAnchors is not iterable` ⇒ 证据包静默变空，判官只能瞎判）。
      let context = null;
      try { context = await loadTextContext(pool, { sessionId }); } catch (e) { log?.warn?.(`[coach] 读会话文本上下文失败 session=${sessionId}：${e?.message}`); }
      let userTurns = [];
      let assistantText = null;
      // `desc: true` = 取**最近** 3 条（缺省是取最早的 3 条，对判官毫无用处）；返回值是 `{messageId,seq,text,source}`。
      try { userTurns = await fetchUserTextTurns(pool, { sessionId, context, limit: 3, desc: true }); } catch (e) { log?.warn?.(`[coach] 取用户轮失败 session=${sessionId}：${e?.message}`); }
      if (runId) {
        // 返回 `{messageId,seq,text,source}`；证据包要的是**正文串**，不是对象（否则会渲染成 `[object Object]`）。
        try { const got = await fetchRunAssistantText(pool, { sessionId, runId, context }); assistantText = typeof got?.text === 'string' ? got.text : null; } catch (e) { log?.warn?.(`[coach] 取助手正文失败 session=${sessionId}：${e?.message}`); }
      }
      // issue #1276（方案 B 第 3 张）：git 证据 = 读 (会话属主, cwd) 的 git-light 快照再投影——与
      // `http.js#handleGitLight` 走**同一个** `readGitLightSnapshot`（两处各写一条 SQL 迟早会漂，
      // 漂了的症状是「界面是绿灯而判官说没有 git 证据」）。
      // **无行 / 过期 / 容器不在 ⇒ `null`**：既有口径不变，null = 「无 git 证据」（设计稿 §5.1），不是「干净」。
      // ⚠ 不得回退到任何宿主 git 执行（#1272：portal 曾以 uid=0 跑 `git status`，会被用户仓库的
      //   `core.fsmonitor` 反向执行代码）。读库失败同样落 `null`：证据包缺一格只让判官少一份依据，
      //   不该把整次判定抛掉（口径同上文的 try/catch）。
      let gitLight = null;
      if (candidate.user_id && candidate.cwd) {
        try {
          const dto = await readGitLightSnapshot(pool, { fdeId: candidate.user_id, cwd: candidate.cwd, now });
          // `snapshot_available === false` 就是「无行 / stale / 容器不在」三扇门（`gitlight.js`）。
          gitLight = dto?.snapshot_available ? dto : null;
        } catch (e) {
          log?.warn?.(`[coach] 读 git-light 快照失败 session=${sessionId}：${e?.message}`);
        }
      }
      const lastRun = { termination: candidate.termination ?? null, ended_at: candidate.ended_at ?? null };
      return { userTurns, assistantText, lastRun, gitLight };
    },

    judge: async ({ candidate, evidence }) => {
      const provider = await resolveTitleLlmProvider(pool, candidate.user_id, { gatewayUrl: cfg.llmGatewayAdminUrl ?? cfg.llmGatewayUrl }).catch(() => null);
      if (!provider) return { verdict: null, advice: '', raw: '', error: 'no_llm_binding' };
      // 判定前读管理台覆写的 system 提示词（读失败 / 无行 / 空 ⇒ 回落内置，不阻断判定）。
      // 只影响 system；末行输出契约由 coach-judge.js 固定。
      const { text: systemPrompt } = await readCoachJudgePrompt({ pool, log });
      // issue #1177 ②：按**会话属主**的 `users.locale` 决定建议正文的语言。该读函数永不抛（读失败 /
      // 无行 / 脏值 ⇒ null），所以不包 `.catch`：语言只是文案开关，它读不到时最坏的后果是「文案不是
      // 你要的那门语言」，不是「本次判定挂掉」（口径同 `readCoachJudgePrompt`）。
      const userLocale = await ownerLocaleOfUser(pool, candidate.user_id, { log });
      // ⚠ 必须拼在 `systemPrompt` **之后**：它是靠「排在所有段落（含管理台覆写正文）之后」来取得
      //   覆盖力的，拼在前面会被覆写正文里的中文措辞压掉。null/脏值 ⇒ `''` ⇒ 这里逐字节等于今天。
      return judgeOnce({
        provider, evidence, log,
        systemPrompt: renderLanguageToken(systemPrompt, userLocale) + coachJudgeLocaleSection(userLocale),
        timeoutMs: cfg.coachJudgeTimeoutMs ?? 20_000,
      });
    },

    postMessage: (args) => sessionsPostMessage(pool, args),
    notify: (args) => createNotification(pool, args),

    acquireLease: async (sessionId) => {
      const res = await q(`UPDATE session_coach SET judging_at = now(), updated_at = now()
         WHERE session_id = $1 AND enabled
           AND (judging_at IS NULL OR judging_at < now() - interval '5 minutes')
         RETURNING 1`, [sessionId]);
      return res.rowCount > 0;
    },
    releaseLease: (sessionId) => q(`UPDATE session_coach SET judging_at = NULL WHERE session_id = $1`, [sessionId]),
    markTicked: (sessionId) => q(`UPDATE session_coach SET ticked_at = now(), updated_at = now() WHERE session_id = $1`, [sessionId]),
    // 每拍一次的**心跳**：给所有 enabled 行刷 `ticked_at`，与候选筛选**解耦**（issue #1157）。
    // 设计稿 §3 要求 `ticked_at` 每拍都写（被闸挡下的也算）；而候选查询带着间隔闸 + `LIMIT 5`，
    // 只靠 per-session 的 `markTicked` 会让「没到点」的会话永远 NULL ⇒ 3 分钟后 §11 第 9 行必判 degraded。
    markAllTicked: () => q(COACH_HEARTBEAT_SQL),
    casGuard: async (candidate) => {
      const res = await q(CAS_GUARD_SQL, [candidate.session_id, candidate.nudge_count]);
      return res.rowCount > 0;
    },
    casNudge: async (candidate, { today, advice }) => {
      const res = await q(CAS_NUDGE_SQL, [candidate.session_id, today, advice, candidate.nudge_count]);
      return res.rowCount > 0;
    },
    // 终态动作要**连判定结果一起落账**（§3/§6）：`last_verdict` / `last_advice` / `fail_count=0` 缺一不可——
    // 否则「失败一次后判 DONE」会留下残留 fail_count（用户重开后一次失败就被停用），面板还会显示旧建议。
    disableCoach: (sessionId, reason, extra = {}) => q(
      `UPDATE session_coach SET enabled = false, disabled_reason = $2, judging_at = NULL,
              last_verdict = COALESCE($3, last_verdict), last_advice = COALESCE($4, last_advice),
              fail_count = 0, checked_at = COALESCE($5::timestamptz, checked_at), updated_at = now()
       WHERE session_id = $1 AND enabled`, [sessionId, reason, extra.verdict ?? null, extra.advice ?? null, extra.checkedAt ?? null]),
    recordJudgeFail: ({ sessionId, lastError, lastVerdict }) => q(
      `UPDATE session_coach SET fail_count = fail_count + 1, last_error = $2, last_verdict = $3, updated_at = now()
       WHERE session_id = $1`, [sessionId, lastError, lastVerdict]),
    markChecked: (sessionId) => q(`UPDATE session_coach SET checked_at = now(), updated_at = now() WHERE session_id = $1`, [sessionId]),
    markCoachRun: (runId) => q(
      `UPDATE runs SET run_state = COALESCE(run_state, '{}'::jsonb) || jsonb_build_object('host_coach', true) WHERE id = $1`,
      [runId]),
  };
}

// 注入覆盖：injected 里**已定义**（非 undefined）的键覆盖默认实现；其余保留默认。
function withOverrides(defaults, injected) {
  const out = { ...defaults };
  for (const k of Object.keys(defaults)) {
    if (injected[k] !== undefined) out[k] = injected[k];
  }
  return out;
}

/**
 * 单会话处理的**共享核心**（自动 tick 的 processOne 与手动 runCoachForSession 都调它，别复制粘贴）。
 * `ctx` = `{ cfg, log, now, ...deps }`；`opts.ignoreTimeGate=true` 只短路「没到点(含退避)」这一条闸（§工单 §4），
 * 其余 11 道闸原样保留。返回值在循环原形状（`{skipped|action}`）上追加 `verdict`（手动侧上报用；循环侧忽略，
 * 13 格状态机测试只看副作用，不看返回结构 ⇒ 行为逐字不变）。
 */
async function processCandidate(ctx, candidate, userNudgesToday, { ignoreTimeGate = false } = {}) {
  const { cfg, log, now } = ctx;
  const { loadEvidence, judge, postMessage, notify, acquireLease, releaseLease, markTicked, casGuard, casNudge, disableCoach, recordJudgeFail, markChecked, markCoachRun } = ctx;
  const sessionId = candidate.session_id;
  const endedAtMs = toMs(candidate.ended_at);
  let judged = false;
  let verdict = null;
  try {
    // ① 闸门：任一项不过 ⇒ 本拍跳过（**被闸挡下也要写 ticked_at**）。
    const gateArgs = {
      now: now(),
      coach: { ...candidate, enabled: true },
      lastRunEndedAt: endedAtMs,
      hasActiveRun: candidate.has_active_run === true,
      // issue #1303 T10：活跃子 run 算忙（假库缺这一列按不忙算 ⇒ 既有断言不受影响）。
      hasActiveChildRun: candidate.has_active_child_run === true,
      hasQueuedInput: candidate.has_queued_input === true,
      hasContainer: candidate.has_container !== false,
      sessionActive: candidate.session_active !== false,
      userActive: candidate.user_active !== false,
      isHumanSession: candidate.is_human_session !== false,
      judgingAt: toMs(candidate.judging_at),
      userNudgesToday: userNudgeOf(userNudgesToday, candidate.user_id),
    };
    let ok = shouldTick(gateArgs);
    // ignoreTimeGate（手动「立即检查」）：只放行「没到点(含退避)」这一条——用一个让时间闸必然通过的
    // 「最后结束时间」再评一次 shouldTick（其余 10 道闸的判据都不依赖这个值，原样生效）。
    if (!ok && ignoreTimeGate && endedAtMs != null) {
      ok = shouldTick({ ...gateArgs, lastRunEndedAt: now() - effectiveIntervalMs(gateArgs.coach) - 1 });
    }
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
      // `checked_at` 的定义是「最后一次**成功判定**」⇒ 只有拿到合法 verdict 才算（判官失败 / 未按协议答都不算）。
      judged = result?.verdict != null;
      verdict = result?.verdict ?? null;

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
          return { action: 'degraded', verdict };
        }
        return { action: 'fail', verdict };
      }

      // ⑤ 成功判定（含 done/blocked）⇒ 走动作；投递成功路径里 CAS 会把 fail_count 归零。
      const action = nextAction({ verdict: result.verdict, nudgeCount: candidate.nudge_count, escalateAt: COACH_ESCALATE_AT });
      if (action === 'sleep') {
        await disableCoach(sessionId, 'done', { verdict: result.verdict, advice: result.advice, checkedAt: new Date(now()) });
        await makeNotify(notify, candidate, { titleKey: 'notifications.coachDone', title: '教练：判定已完成，已自动停止督促', body: result.advice || '' });
        return { action: 'done', verdict };
      }
      if (action === 'blocked') {
        await disableCoach(sessionId, 'blocked', { verdict: result.verdict, advice: result.advice, checkedAt: new Date(now()) });
        await makeNotify(notify, candidate, { titleKey: 'notifications.coachBlocked', title: '教练：判定需人工，已自动停止督促', body: result.advice || '' });
        return { action: 'blocked', verdict };
      }
      if (action === 'escalate') {
        await disableCoach(sessionId, 'escalated', { verdict: result.verdict, advice: result.advice, checkedAt: new Date(now()) });
        await makeNotify(notify, candidate, { titleKey: 'notifications.coachEscalated', title: `教练：连续 ${COACH_ESCALATE_AT} 次都还有活，已停止自动督促`, body: result.advice || '' });
        return { action: 'escalated', verdict };
      }

      // ⑥ nudge：**投递前 CAS**（enabled 且 nudge_count 未变才投）→ 投 → 成功后记账。
      const allowed = await casGuard(candidate);
      if (!allowed) return { action: 'dropped', verdict }; // 丢弃这次结果、不投、不计账

      const minutes = Math.max(1, Math.floor((now() - (endedAtMs ?? now())) / 60_000));
      const content = formatNudge({ minutes, advice: result.advice });
      try {
        const posted = await postMessage({
          userId: candidate.user_id, sessionId, content,
          triggerKind: 'synthetic', synthetic: true, config: cfg,
        });
        // §6：给这条 run 打 `run_state.host_coach`（照 host_max_rounds / host_review_only 的 `||` 合并写法）——
        // 面板上「今天 N 次 · X token」要按这个键把教练起的 run 挑出来（`trigger_kind='synthetic'` 混着宏与审查，分不开）。
        const coachRunId = posted?.run?.id ?? null;
        if (coachRunId) {
          try { await markCoachRun(coachRunId); } catch (e) { log?.warn?.(`[coach] 打 host_coach 标记失败 run=${coachRunId}：${e?.message || e}`); }
        }
      } catch (e) {
        // 409 run_in_progress ⇒ 正常竞态（用户刚发了一条）：静默跳过，fail_count 不变、不投。
        if (e?.code === 'run_in_progress') return { action: 'skipped_run_in_progress', verdict };
        const failCount = (Number(candidate.fail_count) || 0) + 1;
        await recordJudgeFail({ sessionId, lastError: String(e?.code || e?.message || e), lastVerdict: result.verdict });
        if (failCount >= 2) {
          await disableCoach(sessionId, 'degraded');
          await makeNotify(notify, candidate, { titleKey: 'notifications.coachDegraded', title: '教练：连续判定失败，已自动停用', body: String(e?.code || e?.message || e) });
          return { action: 'degraded', verdict };
        }
        return { action: 'fail', verdict };
      }
      await casNudge(candidate, { today: tz8Date(now()), advice: result.advice });
      return { action: 'nudged', verdict };
    } finally {
      // ⑦ 释放租约；**仅当本次真的判出结果**才写 checked_at（判定水位线，不用于判健康）。
      await releaseLease(sessionId);
      if (judged) await markChecked(sessionId);
    }
  } catch (err) {
    // 单会话判定失败**不影响**同拍其它会话（逐个 try/catch，last_error 各自记）。
    log?.warn?.(`[coach] 单会话处理异常 session=${sessionId}：${err?.message || err}`);
    return { action: 'error', error: String(err?.message || err), verdict };
  }
}

/**
 * 起教练循环。返回 `{ stop(), tick() }`（照 macro-eval 形状）。
 *
 * 注入面（除 log/now/tickMs 外都有打库/打模型的默认实现）：
 *   loadCandidates / loadUserNudgesToday / loadEvidence / judge / postMessage / notify /
 *   acquireLease / releaseLease / markTicked / casGuard / casNudge / disableCoach / recordJudgeFail / markChecked
 */
export function startCoachLoop(pool, config = {}, injected = {}) {
  const cfg = config || {};
  const { log = console, now = () => Date.now(), tickMs = 60_000 } = injected;
  // 默认实现 + 注入覆盖（与 S2 的 `??=` 语义一致：注入覆盖了才换），再组装成共享核心要的 ctx。
  const deps = withOverrides(makeDefaultDeps(pool, cfg, log, now), injected);
  const ctx = { cfg, log, now, ...deps };

  let stopped = false;
  let inflight = null;

  async function processOne(candidate, userNudgesToday) {
    return processCandidate(ctx, candidate, userNudgesToday, { ignoreTimeGate: false });
  }

  const tick = async () => {
    if (stopped) return { handled: 0, stopped: true };
    if (inflight) return inflight; // 重入等同一轮（不并发、不静默丢弃）
    const round = (async () => {
      let candidates;
      try {
        candidates = await deps.loadCandidates();
      } catch (err) {
        log?.warn?.(`[coach] 取候选失败（本轮不处理任何会话）：${err?.message || err}`);
        return { handled: 0, roundError: String(err?.message || err) };
      }
      // 心跳（issue #1157）：本轮真的读到候选之后才刷（候选查询自己挂了 ⇒ 不算「循环看过」）；
      // 与候选筛选解耦，失败只 warn、不挡本轮判定。
      try { await deps.markAllTicked(); } catch (err) { log?.warn?.(`[coach] 心跳写失败（本轮照常判定）：${err?.message || err}`); }
      // 按 ended_at 升序、取前 COACH_MAX_PER_TICK（5）个（等得最久的先判）。
      const list = (Array.isArray(candidates) ? candidates : [])
        .slice()
        .sort((a, b) => (toMs(a?.ended_at) ?? 0) - (toMs(b?.ended_at) ?? 0))
        .slice(0, COACH_MAX_PER_TICK);
      if (list.length === 0) return { handled: 0 };

      let userNudgesToday = new Map();
      try {
        userNudgesToday = await deps.loadUserNudgesToday(list);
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

/**
 * 单会话入口（工单 §4）：自动 tick 与 `POST /check` **共用 `processCandidate` 同一套判定/动作**。
 *
 * `ignoreTimeGate=true`（手动「立即检查」）只跳过「没到点(含退避)」这一条闸，其余 11 道闸全保留；
 * 这次投递也照常计数（走的就是共享核心的 nudge 记账）。
 *
 * 返回 `{ ran, reason?, verdict?, action? }`，`reason` 对齐 HTTP 的三档 409：
 *   `disabled`   无行 或 enabled=false            → 409 coach_disabled
 *   `no_evidence` 没有任何终态 run（没可判证据）  → 409 coach_no_evidence
 *   `busy`       judging_at 在 5 分钟租约内（含抢锁失败） → 409 coach_busy
 *   `not_due`    其余闸门挡下（容器 / 活跃 run / 排队 / 日上限 …）——非 409，HTTP 侧原样回当前态
 */
export async function runCoachForSession(pool, sessionId, {
  config = {}, now, judge, postMessage, notify, log = console,
  loadEvidence, acquireLease, releaseLease, markTicked, casGuard, casNudge, disableCoach, recordJudgeFail, markChecked, markCoachRun, loadUserNudgesToday,
  ignoreTimeGate = false,
} = {}) {
  const cfg = config || {};
  const nowFn = typeof now === 'function' ? now : () => (now == null ? Date.now() : Number(now));
  const injected = { loadEvidence, judge, postMessage, notify, acquireLease, releaseLease, markTicked, casGuard, casNudge, disableCoach, recordJudgeFail, markChecked, markCoachRun, loadUserNudgesToday };
  const deps = withOverrides(makeDefaultDeps(pool, cfg, log, nowFn), injected);
  const ctx = { cfg, log, now: nowFn, ...deps };

  let candidate;
  try {
    candidate = (await pool.query(COACH_SINGLE_SESSION_SQL, [sessionId]))?.rows?.[0] ?? null;
  } catch (e) {
    log?.warn?.(`[coach] 单会话候选读取失败 session=${sessionId}：${e?.message || e}`);
    return { ran: false, reason: 'not_due' };
  }
  // 三档 409 的判据在这里定形（自动候选靠 WHERE 提前过滤掉这些，手动要**逐条上报**）。
  if (!candidate || candidate.enabled !== true) return { ran: false, reason: 'disabled' };
  if (toMs(candidate.ended_at) == null) return { ran: false, reason: 'no_evidence' };
  const j = toMs(candidate.judging_at);
  if (j != null && (nowFn() - j) < COACH_JUDGE_LEASE_MS) return { ran: false, reason: 'busy' };

  let userNudgesToday = new Map();
  try { userNudgesToday = await deps.loadUserNudgesToday([candidate]); } catch { /* 按 0 处理，与自动侧一致 */ }

  const result = await processCandidate(ctx, candidate, userNudgesToday, { ignoreTimeGate });
  if (result?.skipped === 'lease') return { ran: false, reason: 'busy' };
  if (result?.skipped === 'gate') return { ran: false, reason: 'not_due' };
  return { ran: true, action: result?.action, verdict: result?.verdict ?? null };
}
