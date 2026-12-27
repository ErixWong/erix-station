// issue #1304 M3 / T12：运行中子 run 快照注入。
//
// 问题：父 run 启动那一刻，本会话可能已经有在跑的后台子 run（脱离式子，§13/§15）。父模型对此毫无感知，
//   只能靠 `delegate list` 主动去问。T12 在**父 run 被认领的那一刻**把一条宿主合成的账本行写进
//   `transcript_rounds`，让引擎 resume 时自然把它读进上下文——不进系统提示、不拼进用户原文、UI 不可见。
//
// 为什么写在 `tryClaim`（run 启动时刻）而不是别处：引擎公开 API 没有「不落库的临时宿主注入口」
//   （`systemCatalog` 进系统提示被排除；`config.input.initialMessages/initialUserMessage` 在 resume 时被
//   丢弃；`capabilities.hooks.nextUserTurn` 每轮问且落 `:msg:` 行、要改站点事件豁免表）。写成宿主预写
//   账本行 ⇒ 引擎/runner 零改动（worker 的 `store.load` 自然读到），resume 从账本原样读回 ⇒ 内容一致。
//
// 归属：`:host:` 命名空间（见 `node_modules/erix-agent/src/loop/resume-manager.js` 的归属判据：非
//   `:engine:`/`:msg:`/`:round:` 的键 = 宿主行），与 `:input:` 先例同族。

import { appendHostNoticeTurn } from './transcript-store.js';
import { USER_INITIATED_TRIGGER_KINDS } from './sessions.js';

/** 快照行的 `meta.source`（`display-projection.js#syntheticInfo` 凭它判 synthetic，UI 不渲染成用户气泡）。 */
export const SUBAGENT_SNAPSHOT_SOURCE = 'subagent-snapshot';

/**
 * 活跃子 run 的状态集合——与 `portal/src/coach-loop.js` 的 `has_active_child_run` 谓词**同族同值**。
 * 两处各写一份完整 SQL（coach-loop 是嵌在大 SELECT 里的 EXISTS 子查询，本模块是独立点查），
 * 唯一能共享的是「哪些状态算活跃」这一词汇表；它钉在此处，`subagent-snapshot-claim.test.js` 有一条
 * 跨文件源码锁比对 coach-loop 的字面量，防止其中一处悄悄改了状态集而另一处没跟。
 */
export const LIVE_SUBAGENT_RUN_STATUSES = Object.freeze(['queued', 'running', 'cancelling']);

/**
 * 快照行的 `dedupKey` / `roundKey`：`<sessionId>:host:subagent-snapshot:<runId>`。
 * `:host:` 命名空间 ⇒ resume-manager 认它为宿主行；同一 (session, run) 恒同键 ⇒ 幂等（重领不重写）。
 */
export function subagentSnapshotDedupKey(sessionId, runId) {
  return `${sessionId}:host:subagent-snapshot:${runId}`;
}

/**
 * 确定性时长格式化（同输入同输出，无本机时钟/坐标）。
 * <60s ⇒ `Ns`；<3600s ⇒ `Mm Ss`；否则 `Hh Mm`。负数/NaN 视作 0（`0s`）。
 * @param {number} ms
 * @returns {string}
 */
export function formatSnapshotDuration(ms) {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
  const s = Math.floor(total / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/** 把 `since`（pg timestamptz ⇒ Date；测试种子可能给 number/string）归一成 epoch ms；不可解析 ⇒ NaN。 */
function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? NaN : parsed;
  }
  return NaN;
}

/** `now`（Date/number/string）→ epoch ms；缺省 ⇒ NaN（渲染成「时长未知」而非编造一个数）。 */
function nowToMs(now) {
  return now === undefined || now === null ? Date.now() : toMs(now);
}

/**
 * 渲染快照文本（确定性：同 `children` 同 `now` ⇒ 同输出；无本机路径/坐标）。
 * children 为空 ⇒ `''`（空串不写行，零噪声）。
 * 文本必含：数量、每个子的 run id、已运行时长、快照取自 run 启动时刻/之后可能变化、实时状态调 `delegate list`。
 * @param {{ children: Array<{child_run_id:string, since:unknown}>, now?:unknown }} input
 * @returns {string}
 */
export function renderSubagentSnapshot({ children, now } = {}) {
  if (!Array.isArray(children) || children.length === 0) return '';
  const baseMs = nowToMs(now);
  const lines = children.map((child) => {
    const sinceMs = toMs(child?.since);
    const duration = Number.isNaN(sinceMs) || Number.isNaN(baseMs)
      ? '未知'
      : formatSnapshotDuration(baseMs - sinceMs);
    return `- 子 run ${child?.child_run_id}：已运行 ${duration}`;
  });
  return [
    `（运行中子 run 快照）本次运行启动时，本会话有 ${children.length} 个在跑的子 run：`,
    ...lines,
    '本快照取自本次运行启动时刻，之后各子 run 的状态可能已变化；实时状态请调用 `delegate list` 查询。',
  ].join('\n');
}

/**
 * 本会话**在跑**的子 run（按 `chat_sessions.parent_session_id`，不是 `parent_run_id`）。
 * 与 coach-loop 的 `has_active_child_run` 同族：父子关系在子会话的 `parent_session_id`（迁移 0070），
 * 不在 runs 上，所以要 JOIN 一层 chat_sessions。
 * @param {{ query: Function }} pool
 * @param {string} parentSessionId
 * @returns {Promise<Array<{child_run_id:string, child_session_id:string, status:string, since:unknown}>>}
 */
export async function listLiveChildren(pool, parentSessionId) {
  const res = await pool.query(
    // 模型面的子 run 身份是 `sub-<childSessionId>`（引擎 `delegate` 的 runId；`delegate list/status/result/tail/cancel`
    // 都只认这个形状）。这里必须输出同一个字面值——输出 `runs.id`（另一枚 uuid）会让模型拿着它去调 delegate 时
    // 全部 invalid_input（真机 e2e 抓到：模型自己点名「快照里的 id 与 list 里的不是同一个字面值」）。
    `SELECT 'sub-' || r.session_id::text AS child_run_id, r.session_id AS child_session_id, r.status,
            COALESCE(r.started_at, r.queued_at) AS since
       FROM chat_sessions c
       JOIN runs r ON r.session_id = c.id
      WHERE c.parent_session_id = $1
        AND c.kind = 'subagent'
        AND r.status IN ('queued', 'running', 'cancelling')
      ORDER BY since ASC, r.id ASC`,
    [parentSessionId],
  );
  return res.rows ?? [];
}

/** 用户发起类 trigger_kind（可写快照）；排除 `synthetic`（合成通知）与 `subagent`（子自身）。 */
// 用户发起类 trigger_kind 的唯一真源在 `sessions.js`（`USER_INITIATED_TRIGGER_KINDS`）；这里 import 它，
// 不另抄一份（新增 trigger_kind 时两处静默漂移会让「通知 run 也写快照」这类洞无声出现）。

/**
 * best-effort 在认领时刻写一条子 run 快照宿主行。
 * 条件门：`attempts === 1`（重领不重写，保 resume 一致）**且** `triggerKind` 是用户发起类。
 * 空子列表 ⇒ 不写（渲染空串跳过）。整段 try/catch，失败只 `log.warn`，**绝不阻断 claim**。
 * @returns {Promise<{written:boolean, skipped?:string, dedupKey?:string, round?:number, error?:string}>}
 */
export async function maybeWriteSubagentSnapshot(
  pool,
  { sessionId, runId, attempts, triggerKind, now, log } = {},
) {
  try {
    if (attempts !== 1) return { written: false, skipped: 'not_first_attempt' };
    if (!USER_INITIATED_TRIGGER_KINDS.has(triggerKind)) {
      return { written: false, skipped: 'trigger_kind_not_user_initiated' };
    }
    const children = await listLiveChildren(pool, sessionId);
    const text = renderSubagentSnapshot({ children, now });
    if (text === '') return { written: false, skipped: 'no_live_children' };
    const dedupKey = subagentSnapshotDedupKey(sessionId, runId);
    const result = await appendHostNoticeTurn(pool, {
      key: sessionId, dedupKey, source: SUBAGENT_SNAPSHOT_SOURCE, text,
    });
    return {
      written: result.written === true,
      skipped: result.written === true ? undefined : 'already_written',
      dedupKey,
      round: result.round,
    };
  } catch (err) {
    log?.warn?.(`[internal] subagent snapshot write failed (claim not blocked): ${String(err?.message ?? err)}`);
    return { written: false, skipped: 'error', error: String(err?.message ?? err) };
  }
}
