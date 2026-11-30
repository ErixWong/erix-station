// API 客户端：语义逐行对齐旧 portal/static/index.html 的 api() 内联实现——
// JSON 信封、错误 message 取自 body.error.message，兜底文案走 errors.requestFailed（issue #101 P2）。

import { i18n } from './i18n';
import { isPasswordChangeRequired, notifyRestrictedSession } from './lib/restrictedSession';

export class ApiError extends Error {
  status: number;
  code: string | undefined;
  /**
   * 服务端 `error.details`（#246 交付② 需要：400 validation_failed 的 `details.field` 用来把错误
   * 指到具体输入框，见 portal.md §4.7a）。此前被 api() 丢掉 ⇒ 前端只能显示「参数不合法」而不知道
   * 是哪个字段。纯增量：既有调用方只读 status/code/message，行为不变。
   */
  details: Record<string, unknown> | undefined;
  /**
   * `Retry-After` 头里的**秒数**（#255：429 `rate_limited` 与 503 `kdf_busy` 都带它，portal.md §2.6a）。
   * 没带头 / 头不可解 ⇒ `null`（文案退到不带秒数的版本，而不是显示 "undefined 秒"）。
   * 纯 additive：既有调用方不读它。
   */
  retryAfter: number | null;

  constructor(
    message: string,
    status: number,
    code?: string,
    details?: Record<string, unknown>,
    retryAfter: number | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

/**
 * 把服务端错误信封里的**任意**值收成展示字符串（#255）。
 *
 * 契约上 `error.message` / `error.code` 是字符串，但前端不赌它：`new Error(非字符串)` 在构造函数里
 * 就被 ToString 成 `[object Object]`，事后救不回来 ⇒ 必须在**进 Error 之前**退化。
 * 对象/数组 ⇒ JSON 文本（宁可难看也不丢信息）；无 JSON 表示时 String 兜底。
 */
export function toDisplayText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    try {
      const json = JSON.stringify(value);
      return json === undefined ? String(value) : json;
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/**
 * `Retry-After` 头 → 秒数（#255）。契约上 429/503 带的是「秒」（portal.md §2.6a），
 * 但 §1.2 的通用口径允许 HTTP-date ⇒ 两种都收，不可解一律 `null`（宁可少说一个数字，不说假数字）。
 */
export function parseRetryAfter(value: string | null | undefined): number | null {
  const text = (value ?? '').trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isFinite(seconds) ? seconds : null;
  }
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.round((at - Date.now()) / 1000));
}

/**
 * #255 全局兜底（§2.11a）：任意请求撞上受限会话门 ⇒ 在抛出前先把旗标交给集中的监听器
 * （接线见 lib/restrictedSession.ts + router.ts），于是调用方的 catch 看到的是「旗标已置位」之后的
 * 世界——切屏不靠每个视图自己判码。监听器里出错绝不能吞掉真正的请求失败，故 try/catch 包住。
 */

// 401/403 之外的非预期错误（网络断开等）也会带兜底文案，便于登录页直接展示。
export async function api<T = unknown>(path: string, opts: RequestInit = {}): Promise<T> {
  const r = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const body = (await r.json().catch(() => ({}))) as {
    error?: { message?: string; code?: string; details?: Record<string, unknown> };
  } & T;
  if (!r.ok) {
    // 兜底文案在抛出时取词（非组件上下文：i18n.global.t）；服务端 error.message 原样透传（不在前端翻译范围）。
    const code = body?.error?.code === undefined ? undefined : toDisplayText(body.error.code);
    const error = new ApiError(
      toDisplayText(body?.error?.message) || i18n.global.t('errors.requestFailed', { status: r.status }),
      r.status,
      code,
      body?.error?.details,
      parseRetryAfter(r.headers.get('Retry-After')),
    );
    // #255 全局兜底（§2.11a）：先置旗标再抛出（上面那段注释说明了为什么顺序不能倒）。
    if (isPasswordChangeRequired(error)) {
      try {
        notifyRestrictedSession(error);
      } catch {
        /* 接线方的异常不许掩盖真正的 403 */
      }
    }
    throw error;
  }
  return body;
}

/**
 * issue #107：会话重命名（PATCH /api/sessions/:id，body `{ title }`）。
 * 成功返回 `{ session }`（含落库后的 title/title_source）；失败抛 ApiError（400 validation_failed /
 * 404 not_found / 401 未登录）。后端 ≥200 字符拒绝、成功后置 title_source='manual'（手工优先守卫）。
 */
export function patchSessionTitle(
  sessionId: string,
  title: string,
): Promise<{ session: { id: string; title: string | null; title_source?: string | null } }> {
  return api(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ title }),
  });
}

/**
 * issue #114：「AI 改名」——POST /api/sessions/:id/ai-title（空体 `{}`）。
 * 服务端取该会话前 3 条 user 消息调**一次** LLM 生成 ≤30 字标题，落库 title_source='manual'。
 * 失败抛 ApiError：409 llm_not_configured（未配置 provider）/ 502 llm_upstream_failed（上游失败）/ 404。
 */
export function postSessionAiTitle(
  sessionId: string,
): Promise<{ session: { id: string; title: string | null; title_source?: string | null } }> {
  return api(`/api/sessions/${encodeURIComponent(sessionId)}/ai-title`, { method: 'POST', body: '{}' });
}

// ---- coach（进度教练，feat-261130-17，`docs/design/coach.md` §3 状态模型 / §8 API 契约）----

/**
 * §11 派生状态的**全部**十个字面值。收窄只认这张表：不认识的值 ⇒ `'off'`
 * （与后端「不认识的值一律按最中性的一态处理」同口径，也守住 §10.1 的文案面：
 * 未知状态画不出 chip，宁可显示「关」也不要编一个没依据的倒计时）。
 */
export const COACH_STATES = [
  'off', 'done', 'blocked', 'escalated', 'user_stop', 'archived', 'degraded', 'checking', 'waiting', 'due',
] as const;
export type CoachState = (typeof COACH_STATES)[number];

/** §5.3 的四种判定（`null` = 从没判过）。 */
export const COACH_VERDICTS = ['done', 'continue', 'blocked', 'unclassified'] as const;
export type CoachVerdict = (typeof COACH_VERDICTS)[number];

/** §3 的 `disabled_reason` 七值（`null` = 开着，或从没开过）。 */
export const COACH_DISABLED_REASONS = [
  'user_off', 'done', 'blocked', 'escalated', 'user_stop', 'degraded', 'archived',
] as const;
export type CoachDisabledReason = (typeof COACH_DISABLED_REASONS)[number];

/** 后端 `interval_ms` 的缺省值（迁移 0051 的 DEFAULT，也是面板四个档位之外的兜底）。 */
export const COACH_INTERVAL_DEFAULT_MS = 1200000;

/**
 * `session_coach` 的读侧 DTO（§8 端点响应体里那个 `coach`，逐键）。
 *
 * ⚠ 与 `session.compaction` 同一纪律：**这是网络来的值，`unknown` 才是诚实类型**，
 * 界面只吃 {@link normalizeCoach} 收窄后的这一份。三个端点（GET / PUT / coach/check）与
 * `GET /api/sessions/:id` 的 `session.coach` **同形**，所以收窄只此一处。
 */
export interface CoachDTO {
  enabled: boolean;
  interval_ms: number;
  state: CoachState;
  nudge_count: number;
  checked_at: string | null;
  ticked_at: string | null;
  nudged_at: string | null;
  next_check_at: string | null;
  last_verdict: CoachVerdict | null;
  last_advice: string | null;
  last_error: string | null;
  disabled_reason: CoachDisabledReason | null;
}

function coachTextOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function coachCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function coachOneOf<T extends string>(value: unknown, table: readonly T[]): T | null {
  return typeof value === 'string' && (table as readonly string[]).includes(value) ? (value as T) : null;
}

/**
 * 网络来的 coach → {@link CoachDTO}（脏值一律退化成「没有」，绝不补出半个数字）。
 *
 * 退化的口径：
 *  - 整个键缺席 / 非对象（旧后端、被中间层改写过）⇒ 一个「关着、从没判过」的 DTO，chip 因此画 `教练 关`；
 *  - 不认识的状态/判定/原因 ⇒ `off` / `null`（上面注释里说了为什么不能猜）；
 *  - 时间戳只认非空字符串（`null` 就是 `null`，不参与任何倒计时）；
 *  - `interval_ms` 必须是非负有限数，否则退回后端的缺省 20 分钟（面板上会看见它退回，而不是拿 0 去算）。
 */
export function normalizeCoach(raw: unknown): CoachDTO {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      enabled: false,
      interval_ms: COACH_INTERVAL_DEFAULT_MS,
      state: 'off',
      nudge_count: 0,
      checked_at: null,
      ticked_at: null,
      nudged_at: null,
      next_check_at: null,
      last_verdict: null,
      last_advice: null,
      last_error: null,
      disabled_reason: null,
    };
  }
  const v = raw as Record<string, unknown>;
  const interval = typeof v.interval_ms === 'number' && Number.isFinite(v.interval_ms) && v.interval_ms > 0
    ? Math.floor(v.interval_ms)
    : COACH_INTERVAL_DEFAULT_MS;
  return {
    enabled: v.enabled === true,
    interval_ms: interval,
    state: coachOneOf(v.state, COACH_STATES) ?? 'off',
    nudge_count: coachCount(v.nudge_count),
    checked_at: coachTextOrNull(v.checked_at),
    ticked_at: coachTextOrNull(v.ticked_at),
    nudged_at: coachTextOrNull(v.nudged_at),
    next_check_at: coachTextOrNull(v.next_check_at),
    last_verdict: coachOneOf(v.last_verdict, COACH_VERDICTS),
    last_advice: coachTextOrNull(v.last_advice),
    last_error: coachTextOrNull(v.last_error),
    disabled_reason: coachOneOf(v.disabled_reason, COACH_DISABLED_REASONS),
  };
}

/** 三个 coach 端点共用的一条收口：信封照旧（{@link api}），只把 `coach` 键收窄一遍。 */
async function coachRequest(path: string, opts: RequestInit): Promise<{ coach: CoachDTO }> {
  const body = await api<{ coach?: unknown }>(path, opts);
  // 工单钉的响应信封是 `{ coach: <DTO> }`；而设计稿 §8 的表把字段直列在顶层（后端那片正在并行实现）。
  // 两种都收：`coach` 键在就用它，缺席就整体当 DTO——认死一种会让 chip 永远画「关」，那是**说谎**而非报错。
  return { coach: normalizeCoach(body && typeof body === 'object' && 'coach' in body ? body.coach : body) };
}

/**
 * `GET /api/sessions/:id/coach`（§8）。**恒 200**：没有行就是「关」，返回 `{ enabled: false }`。
 * 这是 pill 的 60s 轮询与面板的 15s 轮询唯一的取数口（面板数据只有这一个来源，§10.2）。
 */
export function getSessionCoach(sessionId: string): Promise<{ coach: CoachDTO }> {
  return coachRequest(`/api/sessions/${encodeURIComponent(sessionId)}/coach`, {});
}

/**
 * `PUT /api/sessions/:id/coach`（§8）：body 只带要改的键（`{enabled}` / `{interval_ms}`）。
 * 响应体是 `RETURNING` 出来的库里现值 ⇒ **界面以它为准，不做乐观更新**（§10.2）。
 * 失败抛 {@link ApiError}：400 `validation_failed`（间隔越界，上限 4 小时）/ 404 `not_found`。
 */
export function putSessionCoach(
  sessionId: string,
  body: { enabled?: boolean; interval_ms?: number },
): Promise<{ coach: CoachDTO }> {
  return coachRequest(`/api/sessions/${encodeURIComponent(sessionId)}/coach`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

/**
 * `POST /api/sessions/:id/coach/check`（§8，手动跑一拍，§4.4 的租约与自动同一条路）。
 * 失败抛 {@link ApiError}：409 `coach_disabled`（关着，UI 应先禁用）/ 409 `coach_no_evidence` /
 * 409 `coach_busy`（判定已在飞，**等一等再点**）/ 409 `run_in_progress`（人的 run 在飞）/
 * 404 `not_found` / 409 `llm_not_configured`（未配判定模型）。
 */
export function postSessionCoachCheck(sessionId: string): Promise<{ coach: CoachDTO }> {
  return coachRequest(`/api/sessions/${encodeURIComponent(sessionId)}/coach/check`, { method: 'POST', body: '{}' });
}
