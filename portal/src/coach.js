// portal/src/coach.js —— 进度教练的纯逻辑层（issue #974，设计稿 docs/design/coach.md）
//
// 纪律（S1，硬约束）：
//   * **零 import**：不 import 任何 portal 模块，不用 fs/net/DB，只用语言内置能力与 `Date`。
//     这样它能在 `node --test` 下不碰 DB/网络/文件系统被逐格钉死（§13.1）。
//   * 导出名与签名**一字不改**：S2（循环）/ S3（HTTP）会按它接线。
//   * 这里只做「闸门判定 + 机械解析 + 文案 + 状态派生」，不做循环、判定调用、HTTP、前端。
//
// 时间约定：所有 `now` / 时间戳参数都用**毫秒 epoch**（`Date.now()` 同源）。DB 里是
//   `timestamptz`，接线层负责转成毫秒数再喂进来。日上限的桶用 UTC+8（`tz8Date`）。

export const COACH_MIN_INTERVAL_MS = 300_000;
export const COACH_MAX_INTERVAL_MS = 14_400_000;
export const COACH_DEFAULT_INTERVAL_MS = 1_200_000;
export const COACH_JUDGE_LEASE_MS = 300_000;
export const COACH_ESCALATE_AT = 6;
export const COACH_SESSION_DAILY_CAP = 20;
export const COACH_USER_DAILY_CAP = 60;
export const COACH_MAX_PER_TICK = 5;
export const COACH_STALE_MS = 180_000;              // 3 × 60s
export const COACH_VERDICT_RE = /^COACH_VERDICT: (DONE|CONTINUE|BLOCKED)$/;

// 生效间隔：max(2^min(nudge_count,2), 2^min(fail_count,2))，封顶 4×（取两者较大，**不是相乘**）。
// interval_ms 非正整数 ⇒ 用默认值（§4.2 退避 + 失败退避合并）。
export function effectiveIntervalMs(coach) {
  const c = coach || {};
  const raw = c.interval_ms;
  const base = (Number.isInteger(raw) && raw > 0) ? raw : COACH_DEFAULT_INTERVAL_MS;
  const nudgeFactor = 2 ** Math.min(Number(c.nudge_count) || 0, 2);
  const failFactor = 2 ** Math.min(Number(c.fail_count) || 0, 2);
  return base * Math.max(nudgeFactor, failFactor);
}

// UTC+8 的 'YYYY-MM-DD'（日上限的桶，与设计稿 §3 的 `(now() AT TIME ZONE 'Asia/Shanghai')::date` 对齐）。
export function tz8Date(nowMs) {
  const shifted = new Date(Number(nowMs) + 8 * 3_600_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// 11 道闸全过才 true（§4.2）；任一项不满足 ⇒ false。`now`/各时间戳为毫秒 epoch。
// issue #1303 T10：`hasActiveRun` 之外另读 `hasActiveChildRun`（**活跃子 run 也算忙**）：
// 后台子还在跑时催一把，用户会得到第二条「你还有什么没做」而子刚巧同时交回来——重复劳动。
// 分开两个信号而不是在 SQL 里合成一列：409 `coach_busy` 的文案要说得出是“本会话在跑”还是“子还在跑”。
export function shouldTick({ now, coach, lastRunEndedAt, hasActiveRun, hasActiveChildRun, hasQueuedInput, hasContainer,
                             sessionActive, userActive, isHumanSession, judgingAt, userNudgesToday }) {
  if (!coach || coach.enabled !== true) return false;          // ① 关着（无行按关处理）
  if (!sessionActive) return false;                            // 会话已归档
  if (!userActive) return false;                               // 用户已禁用 / 离职中
  if (!isHumanSession) return false;                           // 非人类会话
  if (!hasContainer) return false;                             // 容器不可用
  if (hasActiveRun) return false;                              // 有活跃 run
  if (hasActiveChildRun) return false;                         // 有活跃**子** run（#1303 T10）
  if (hasQueuedInput) return false;                            // 有排队消息
  if (judgingAt != null && (now - Number(judgingAt)) < COACH_JUDGE_LEASE_MS) return false; // 判定在飞（租约内）
  if (lastRunEndedAt == null) return false;                    // 没跑过：没有可判的证据
  if (now - Number(lastRunEndedAt) < effectiveIntervalMs(coach)) return false; // 没到点（含退避）
  const today = tz8Date(now);
  const sessionToday = (coach.nudged_day !== today) ? 0 : (Number(coach.nudged_day_count) || 0);
  if (sessionToday >= COACH_SESSION_DAILY_CAP) return false;   // 会话日上限（不关，只停到明天）
  if ((Number(userNudgesToday) || 0) >= COACH_USER_DAILY_CAP) return false; // 用户日上限
  return true;
}

// 机械解析：从后往前找最后一次严格匹配的协议行；紧邻前一行必须是空行（第 0 行除外）。
// 建议正文 = 那个空行之前的全部内容（压空白、截 500 字）。找不到 ⇒ verdict:null, advice:''（§5.3）。
export function parseCoachVerdict(text) {
  // CRLF 归一 + 逐行 trim：模型输出带 `\r\n` 或行尾空格是常态，而"空行"与"协议行"都按**去掉首尾空白**判
  // （与 pi 的 `parseJudgeVerdict` 同口径）。这不放宽契约：三档取值仍然严格、不做任何语义猜测。
  const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].trim().match(COACH_VERDICT_RE);
    if (!m) continue;
    if (i > 0 && lines[i - 1].trim() !== '') continue;        // 紧邻前一行须为空行（第 0 行豁免）
    const verdict = m[1].toLowerCase();
    const advice = lines.slice(0, i > 0 ? i - 1 : 0).join('\n').replace(/\s+/g, ' ').trim().slice(0, 500);
    return { verdict, advice };
  }
  return { verdict: null, advice: '' };
}

// 动作决策：DONE→sleep；BLOCKED→blocked；CONTINUE 或 null 且 nudgeCount>=escalateAt→escalate；否则 nudge（§5.6 先判后说）。
export function nextAction({ verdict, nudgeCount, escalateAt = COACH_ESCALATE_AT }) {
  if (verdict === 'done') return 'sleep';
  if (verdict === 'blocked') return 'blocked';
  if ((verdict === 'continue' || verdict == null) && (Number(nudgeCount) || 0) >= escalateAt) return 'escalate';
  return 'nudge';
}

// §6.2 逐字模板；advice 为空时中段退化为「判定：还有未完成项。」（不留空的破折号）。
export function formatNudge({ minutes, advice }) {
  const head = `【教练·自动】本会话已空闲 ${minutes} 分钟。判定：还有未完成项`;
  const mid = advice ? `——${advice}` : '。';
  const tail = '请直接推进这一项（改文件 / 跑命令），不要只复述计划。若这一步需要人定，说明卡点并停下。';
  return `${head}${mid}\n${tail}`;
}

// §11 派生表（优先级从上到下，命中即停）。对外唯一一处状态定义，面板与 API 都读它。
export function deriveCoachState({ coach, now, nextCheckAt }) {
  if (!coach) return 'off';
  if (coach.enabled === false && coach.disabled_reason === 'user_off') return 'off';
  const r = coach.disabled_reason;
  if (r === 'done') return 'done';
  if (r === 'blocked') return 'blocked';
  if (r === 'escalated') return 'escalated';
  if (r === 'user_stop') return 'user_stop';
  if (r === 'archived') return 'archived';
  if (r === 'degraded') return 'degraded';
  // 兜底：`enabled=false` 但原因缺失/未知（CHECK 挡住非法写入，这里防的是绕过写侧的脏行）⇒ 按关处理，
  // 绝不让一行坏数据在面板上显示成「已武装」。
  if (coach.enabled !== true) return 'off';
  const j = coach.judging_at;
  if (coach.enabled && j != null && (now - Number(j)) < COACH_JUDGE_LEASE_MS) return 'checking';
  const t = coach.ticked_at;
  // `ticked_at` 为空有两种含义，别混：
  //   ① 行**刚建**（用户刚开开关，循环还没跑到它）⇒ 正常，是 `waiting`（否则开关一开就显示「判定不可用」= 说谎）；
  //   ② 行建了很久却从没被评估过 / 最后一次评估超过 3 分钟 ⇒ 循环没在跑（平台故障）⇒ `degraded`。
  // 判据 = 行创建时刻（`created_at`，可选）：拿不到创建时刻时退回旧口径（空 ⇒ degraded）。
  const created = coach.created_at == null ? null : Number(coach.created_at);
  if (t == null) {
    if (created != null && (now - created) <= COACH_STALE_MS) return coach.enabled ? 'waiting' : 'off';
    return 'degraded';
  }
  if ((now - Number(t)) > COACH_STALE_MS) return 'degraded';
  if (coach.enabled && Number(nextCheckAt) > now) return 'waiting';
  // `nextCheckAt` 为空 = 还没有终态 run（§4.2 闸⑧：没证据不判）。它不能被当成「已到期」
  // （`Number(null) === 0` 会让它落进 `due` ⇒ 前端报「即将检查」，但自动路径永远不会选它，
  //   手动 /check 还会 409 coach_no_evidence）；与面板那支「还没判过 ⇒ 报间隔本身」同一件事。
  if (coach.enabled && nextCheckAt == null) return 'waiting';
  return 'due';
}
