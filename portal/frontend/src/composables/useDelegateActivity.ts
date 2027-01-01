// 子 run（delegation）**活动面板**的数据层（issue #592 / 契约 `docs/api/portal.md` §4.4c，含读侧端点与前端消费口径；宿主侧 `docs/design/runner-integration.md` §18）。
//
// 它只回答一个问题：**当前这个 run 派出去的几个子 run，现在活着几个、各自跑了多久**。
// 零后端改动：消费的端点 `GET /api/sessions/:id/delegates?runId=` 早在 delegation P2 就交付了，
// 一直**零消费者**（设计 §0 的第 1 条「缺的不是数据，是读它的那个读者」）。
//
// 三条不能写成别的样子的口径：
//   ① **触发条件 = 本轮存在 delegate 卡**，不是「run 在跑」。后者会在每一个没派过子任务的 run 上
//      白打 2s 心跳（长 run 常见），而「有没有派过子」前端本来就知道（`tool_use` 在历史白名单里
//      ⇒ 刷新后卡片会被回放重建，所以刷新路径同样要能触发，见 §4.4 ①）。
//      `card.runId` 缺席的卡**不算触发**：宁可少触发，也不要在一个认不出父 run 的老卡上永久轮询。
//   ② **分级唯一入口是 `lib/delegate.ts`**（`delegateBadgeKind` / `DELEGATE_LIVE_STATES`）。
//      本文件**不新造**任何状态枚举，也不写 `state === 'completed' ? 绿` 那种第二份尺规。
//   ③ **失败是静默的**：子 run 是加分项，读不到不该把父界面打成故障态（保留上次数据、不渲染红条），
//      只有连续失败到阈值才置一个**中性** `error` 标记，由 UI 出一行灰字（设计 §4.2 末段）。
//
// 轮询四条纪律（各一条反证用例，缺一不可）：
//   1. **单飞**：`setInterval` + `inFlight` 守卫。**故意不照抄 `DelegateChildDrawer` 的链式
//      `setTimeout`**——那条链结构上不可能并发，所以「单飞」在那儿是不可证伪的判据（设计 §8.7 记的
//      老账）；这里换成 interval + 守卫，判据才真的能红。
//   2. **可见性门控**：`document.visibilityState !== 'visible'` 时不发请求（只让 interval 续着），
//      重新可见**立刻补一发**（后台标签页不给服务端攒请求）。
//   3. **终态即停**：所有子都终态且没有 pending 的 delegate 卡 ⇒ 拆掉 interval。
//   4. **卸载即停**：作用域销毁（`onScopeDispose`）清 timer + abort 在途；abort 之后的 reject
//      **不当故障**（不置 error、不计入连续失败）。
import { computed, getCurrentScope, onScopeDispose, ref, watch } from 'vue';
import { api } from '../api';
import { clampPageOf, normalizePagination, type PaginationMeta } from '../lib/pagination';
import {
  DELEGATE_LIVE_STATES,
  DELEGATE_POLL_MS,
  isDelegateLive,
  isDelegateTerminal,
  parseDelegateResult,
} from '../lib/delegate';

/** 连续失败多少次才降级成「暂不可读」那一行灰字（1~N-1 次失败连灰字都不出，纯静默）。 */
export const DELEGATE_ACTIVITY_FAIL_THRESHOLD = 3;

/** 已跑时长的时钟节拍（1s：与 `RunStatusBar` 的动量时钟同粒度，秒级显示不必更快）。 */
export const DELEGATE_ACTIVITY_TICK_MS = 1000;

/**
 * H1（评审 cp-2612270024）：父空闲时那一发「补拉」的**退避重试**参数（1s 起，翻倍，封顶 30s）。
 *
 * 为什么不能是固定预算：父空闲时 `shouldPoll` 为假 ⇒ 没有轮询 timer、没有任何周期性唤醒源，
 * 重试就成了入口的唯一驱动。预算用完后服务恢复也不会自己好（面板只有「暂不可读」那行灰字，
 * 没有重试按钮）⇒ 入口永久停摆。导出是为了让单测能钉退避序列本身。
 */
export const IDLE_RETRY_MIN_MS = 1000;
export const IDLE_RETRY_MAX_MS = 30_000;

/**
 * 名册端点（**两个 id 都要编码**，路径段不许裸拼）。
 * 与抽屉那条 `delegateTranscriptUrl`（`lib/delegate.ts`）是**两个不同端点**：这条列名册，那条读账本。
 *
 * `&activity=1`（#593 / 设计 §4.1 阶段 1）：让端点顺手给每条 item 一个「最近动作」摘要。
 * 它是**可选参数**：不带就与阶段 0 逐字段相同；带了也只是 additive 一个 `activity` 键
 * （终态子只有 `{kind:'none', turns:null, stale}`，`at/tool/args/text` 都可能缺键
 * ⇒ 消费端逐字段兜底，见 `normalizeActivity`）。它不读 DB、只 `stat` + 读活态子的账本，
 * 缓存键 `(childRunId, size, mtimeMs)` 在服务端 ⇒ 我们这边不需要再加一层。
 */
export function delegateRosterUrl(
  sessionId: string,
  parentRunId: string,
  paging?: { page?: number; pageSize?: number },
): string {
  const base = `/api/sessions/${encodeURIComponent(sessionId)}/delegates?runId=${encodeURIComponent(parentRunId)}&activity=1`;
  // issue #1213 切片 4：名册改页码式分页（§1.3）。不给 paging 时 URL 与旧口径逐字相同（既有 spec 靠它）。
  if (!paging) return base;
  const page = Math.max(1, Math.floor(Number(paging.page ?? 1)) || 1);
  const rawSize = Math.floor(Number(paging.pageSize ?? DELEGATE_ROSTER_PAGE_SIZE));
  const pageSize = Number.isFinite(rawSize) && rawSize >= 1 ? rawSize : DELEGATE_ROSTER_PAGE_SIZE;
  return `${base}&page=${page}&page_size=${pageSize}`;
}

/** 名册默认每页 10 条（与 `Pagination.vue` 的默认选项同一套，§1.3）。 */
export const DELEGATE_ROSTER_PAGE_SIZE = 10;

/** 触发判据要读的卡片字段（`ToolCardState` 的结构子集 ⇒ 真实卡片直接可用，不必适配）。 */
export interface DelegateActivityCardLike {
  name: string;
  ok: boolean | null;
  runId?: string;
  out?: string;
  resultPreview?: string;
}

export interface UseDelegateActivityOptions {
  /** 当前会话 id（`store.sessionId`）。空 ⇒ 不发请求（没有会话就没有名册）。 */
  sessionId: () => string | null | undefined;
  /** 当前活跃 run（`store.es.activeRunId`）= 名册的 `parentRunId`。变 null（run 结束）**不再清账**：
   * issue #1302 E1 后退回「保留的最后那个父 run」继续拉名册（父空闲时子可能还在跑），
   * 只有**换会话**或换成另一个 run 才清。 */
  activeRunId: () => string | null | undefined;
  /** 工具卡片集合（`store.es.toolCards` 的 values）。用 getter 注入 ⇒ 组件侧保持响应式追踪。 */
  cards: () => Iterable<DelegateActivityCardLike>;
  /** 轮询间隔，缺省 `DELEGATE_POLL_MS`（2000）——**复用**抽屉那个常量，不另开一个数。 */
  pollMs?: number;
  /** 连续失败阈值（测试用）。 */
  failThreshold?: number;
  /** 时长时钟（测试可注入固定 `now`；缺省 `Date.now`）。 */
  now?: () => number;
}

/**
 * 「最近动作」摘要（`?activity=1` 的 `items[i].activity`，#593）的四值封闭集。
 * 拿不到/不在集内 ⇒ `'none'`（**不猜**成 tool）。
 */
export const DELEGATE_ACTIVITY_KINDS = ['tool', 'text', 'tool_result', 'none'] as const;
export type DelegateActivityKind = (typeof DELEGATE_ACTIVITY_KINDS)[number];

/**
 * 一行的「在干啥」（服务端从**投影后**的账本倒着扫出来的，折叠口径唯一来源是
 * `foldLedgerRecords` → `projectTranscriptForDisplay`，前端只读不算）。
 * 缺位一律是「没有」：`kind:'none'` + `stale:false`，其余键**缺席**（不写空串、不写 0）。
 */
export interface DelegateActivitySummary {
  kind: DelegateActivityKind;
  tool?: string;
  args?: string;
  text?: string;
  /** 账本 mtime（写盘证据）；脏值 ⇒ 键缺席。 */
  at?: number;
  /** 投影后的逻辑消息数；终态子不给 ⇒ 键缺席。 */
  turns?: number;
  /**
   * 父 run 已终态而名册还写着活态（§4.4 ③：后台子随父进程消失，`finishRun` 永远不会跑）。
   * 只认 `=== true`；它**不是**「失败」也不是「在跑」，而是「状态未知」（D9 的 ⚪ 口径）。
   */
  stale: boolean;
}

/** 面板一行（名册 DTO 的 UI 白名单视图；字段缺席一律兜底成「没有」，不 throw）。 */
export interface DelegateActivityItem {
  childRunId: string;
  /**
   * issue #1302 D1：这个子的**子会话 id**（名册 DTO 的 `sessionId`，#1300/#1301 后子就是真会话）。
   * 缺席（旧子、无 `chat_sessions` 行）⇒ `''` ⇒「停它」不可用（不能拿空 id 去 POST）。
   * 它是「能不能停 / 停哪一个」的唯一依据——拿父会话 id 停子会话会停错对象（父早已终态）。
   */
  childSessionId: string;
  /** 名册 state 原值（脏值 ⇒ `''` ⇒ 分级走 `unknown` 中性灰，**不猜**成 running）。 */
  state: string;
  /** 引擎 termination 的字符串（对象形态 ⇒ `''`，同 `lib/delegate.ts` 的 #212 口径）。 */
  termination: string;
  /** 起跑时刻（毫秒）。缺席 ⇒ null ⇒ **不画时长**（§2：名册没有 `deadlineAt`，也画不了进度条）。 */
  createdAt: number | null;
  endedAt: number | null;
  updatedAt: number | null;
  cwd: string | null;
  model: string | null;
  hasTranscript: boolean;
  /** 「最近动作」（`?activity=1`）；没带参数/字段脏 ⇒ `{ kind: 'none', stale: false }`。 */
  activity: DelegateActivitySummary;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asMs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * `activity` 摘要的逐字段兜底（**网络来的东西一个都不信**，同 `lib/delegate.ts` 对 termination 的口径）：
 *   * `kind` 只认那四个字符串，其余 ⇒ `'none'`（不拿「不认识」升成「在跑工具」）；
 *   * `tool` / `args` / `text` 只认字符串，其余 ⇒ **键缺席**（不写空串，UI 才能「整格不渲染」而不是出一个空框）；
 *   * `at` / `turns` 只认有限数（终态子 `turns: null` ⇒ 键缺席，**不许拿 0 冒充**）；
 *   * `stale` 只认 `=== true`（`'true'` / `1` 都当没这个旗标）。
 * 整个 `activity` 缺席（旧后端 / 没带 `activity=1`）⇒ `{ kind: 'none', stale: false }` ⇒ 那一格不渲染。
 */
function normalizeActivity(raw: unknown): DelegateActivitySummary {
  const record = asRecord(raw);
  const kindRaw = record?.kind;
  const kind = (DELEGATE_ACTIVITY_KINDS as readonly unknown[]).includes(kindRaw)
    ? kindRaw as DelegateActivityKind
    : 'none';
  const summary: DelegateActivitySummary = { kind, stale: record?.stale === true };
  for (const key of ['tool', 'args', 'text'] as const) {
    const value = record?.[key];
    // 空串与脏值都不写键：UI 拿「键在不在」区分「有这句话」与「没这句话」。
    if (typeof value === 'string' && value !== '') summary[key] = value;
  }
  for (const key of ['at', 'turns'] as const) {
    const value = asMs(record?.[key]);
    if (value !== null) summary[key] = value;
  }
  return summary;
}

/**
 * 名册响应 `{ items: [...] }` → 面板行（**逐字段兜底，绝不抛**）。
 *
 * 丢整行的唯一条件：`childRunId` 不是非空字符串——那一行既打不开抽屉（端点路径段就是它）也没法显示
 * 短码，留着只会点出一个 404。其余脏值（state 缺失 / createdAt 是字符串 / items 不是数组）**都保留**
 * 并降级成「没有」，因为「有这么个儿子、但状态不认识」本身就是信息（中性灰，不是绿）。
 */
export function normalizeDelegateItems(raw: unknown): DelegateActivityItem[] {
  const root = asRecord(raw);
  const list = Array.isArray(root?.items) ? (root?.items as unknown[]) : [];
  const rows: DelegateActivityItem[] = [];
  for (const entry of list) {
    const record = asRecord(entry);
    if (!record) continue;
    const childRunId = asString(record.childRunId);
    if (childRunId === '') continue;
    rows.push({
      childRunId,
      // issue #1302 D1：名册里的子会话 id（`null`/缺席 ⇒ `''` = 没有，不猜）。有它才能对**子会话**
      // 本身发起停止（父空闲时「停父」这条路在界面上根本不存在）。
      childSessionId: asString(record.sessionId),
      state: asString(record.state),
      // 上游把对象形态的 termination 归一成 null（P2 读侧裁决），这里只可能收到字符串。
      termination: asString(record.termination),
      createdAt: asMs(record.createdAt),
      endedAt: asMs(record.endedAt),
      updatedAt: asMs(record.updatedAt),
      cwd: typeof record.cwd === 'string' && record.cwd !== '' ? record.cwd : null,
      model: typeof record.model === 'string' && record.model !== '' ? record.model : null,
      hasTranscript: record.hasTranscript === true,
      // 「最近动作」：`?activity=1` 才有；没带参数、旧后端、或脏值 ⇒ kind:'none' ⇒ 那一格不渲染。
      activity: normalizeActivity(record.activity),
    });
  }
  return rows;
}

/** 触发判据（设计 §4.2 的三行伪码，逐字对应）。 */
function cardTriggers(card: DelegateActivityCardLike, activeRunId: string): { hit: boolean; pending: boolean } {
  if (card.name !== 'delegate') return { hit: false, pending: false };
  // `runId` 缺失/不属本 run ⇒ 不算触发（认不出父 run 就不该为它轮询）。
  if (card.runId !== activeRunId || card.runId === undefined || card.runId === '') {
    return { hit: false, pending: false };
  }
  if (card.ok === null) return { hit: true, pending: true }; // 结果还没回来（前台子的常态）
  // 结果已回 ⇒ 只有「子还活着」（后台子 `background:true` 会立刻回 running）才继续轮询。
  const parsed = parseDelegateResult(card.resultPreview) ?? parseDelegateResult(card.out);
  const state = parsed?.state ?? '';
  return { hit: DELEGATE_LIVE_STATES.has(state), pending: false };
}

/** 在途请求被主动打断（卸载 / 换 run）⇒ **不是故障**（纪律 4 的后半句）。 */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function useDelegateActivity(options: UseDelegateActivityOptions) {
  const pollMs = options.pollMs ?? DELEGATE_POLL_MS;
  const failThreshold = options.failThreshold ?? DELEGATE_ACTIVITY_FAIL_THRESHOLD;
  const nowFn = options.now ?? (() => Date.now());

  const items = ref<DelegateActivityItem[]>([]);
  /** 当前页码 / 每页条数（issue #1213 切片 4）。轮询只刷**当前页**，不把页码归 1。 */
  const page = ref(1);
  const pageSize = ref(DELEGATE_ROSTER_PAGE_SIZE);
  /** 服务端回显的分页元数据（缺键/旧后端 ⇒ 按本轮请求值与条数兜底）。 */
  const pagination = ref<PaginationMeta>({
    page: 1, page_size: DELEGATE_ROSTER_PAGE_SIZE, total: 0, total_pages: 0,
  });
  /** 中性降级标记（连续失败到阈值才 true）：UI 只出一行灰字，**不**渲染告警底色。 */
  const error = ref(false);
  /** 至少成功拉到过一次（UI 用它区分「还没拉到」与「真的没有子任务」）。 */
  const loaded = ref(false);
  /** 一发请求在途（页码条的 `loading`；单飞守卫下最多只一个 true）。 */
  const loading = ref(false);
  /**
   * 服务端聚合的**全名册**活态子 run 数（`live_count`，独立评审 MAJOR ①）。
   * `null` = 响应里没这个字段（旧后端）⇒ `liveCount` 回退到「当前页现算」，行为与修前一致。
   */
  const aggregateLiveCount = ref<number | null>(null);
  /**
   * issue #1302 F1（评审 cp-2612262331）：服务端聚合的 `stale_count`（父 run 已终态时名册里仍写着
   * 活态的条数）。为什么不能拿 `live_count` 代替：父终态时它**故意**是 0（stale 不是「在跑」），
   * 而前端徒标/面板一见 0 就收 ⇒「父空闲、子卡在 running」这个唯一需要停子的状态下入口不可达。
   * `null` = 旧后端没这个键 ⇒ 回退到「当前页里标了 stale 的活态行」现算。
   */
  const aggregateStaleCount = ref<number | null>(null);
  /** 1s 时钟（已跑时长的基准；只在轮询期间走表，面板收起/终态后不白跑）。 */
  const nowMs = ref(nowFn());

  let inFlight = false;
  let controller: AbortController | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let clockTimer: ReturnType<typeof setInterval> | null = null;
  let failures = 0;
  /**
   * G1（评审 cp-2612270002）：空闲态补拉做成**待办状态**，不是一次性标记。
   *
   * 上一版先 `idleFetchedFor = rid` 再 `void poll()`，而 `poll()` 有好几条提前 return（单飞
   * `inFlight`——父结束时旧请求正被 `stop()` abort、`inFlight` 要等异步 `finally` 才清；标签页隐藏；
   * 无会话/无 run）与故障路径 ⇒ 那一发可能根本没发出去，标记却已被消耗 ⇒ 父空闲时永远拿不到
   * stale 名册（入口又不可达）。现在：**只有真的采纳了响应才记成已拉**，其余一律保持待办，
   * 并在「本轮单飞释放 / 可见性恢复 / 手动 refresh」这几个时机重试。
   */
  let idleFetchPending = '';
  let idleFetchedFor = '';
  /**
   * H1（评审 cp-2612270024）：空闲补拉的重试是**带退避的定时器**，不是固定预算的微任务补发。
   *
   * 上一版只给 8 次预算：服务下线一会儿就用完，而父空闲时既没有轮询 timer、也没有别的唤醒源
   * ⇒ 服务恢复了也不会自己好，面板那句「暂不可读」旁边又没有重试按钮 ⇒ 入口永久停摆。
   * 现在：1s → 2s → 4s → … 封顶 30s，**不设永久放弃**：只要待办还在、store 还活着就继续试，
   * 直到采纳到响应，或被 `reset()` / `stop()` / 作用域销毁拆掉定时器（定时器形态天然不会微任务风暴）。
   */
  let idleRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let idleRetryDelayMs = IDLE_RETRY_MIN_MS;
  /** 本发落定后需要再补一发（越界页夹回后自动续取）。 */
  let repoll = false;

  /** 会话键（`''` = 没有会话）。**换会话是唯一必须清账的时机**（上一个会话的儿子不是这个会话的儿子）。 */
  const sessionKey = computed(() => {
    const sid = options.sessionId();
    return typeof sid === 'string' ? sid : '';
  });
  /** 当前**活跃** run（`''` = 没有）；只作 watch 的「换 run / run 结束」信号，不直接驱动拉取。 */
  const activeRunKey = computed(() => {
    if (sessionKey.value === '') return '';
    const rid = options.activeRunId();
    return typeof rid === 'string' && rid !== '' ? rid : '';
  });
  /**
   * issue #1302 E1：保留的父 run id（上一个非空 `activeRunId`）。
   *
   * 为什么必须有它：`useEventStream.ts` 在 `run_end` 里把 `activeRunId` 置空，而「父会话空闲、子还在跑」
   * 恰好**就是那一刻**。旧实现在此刻 `reset()` 清空名册并停轮询 ⇒「停子」那颗按钮在唯一需要它的状态
   * 下不可达（评审 E1）。这里只保留一个字符串（不是数据），清它的时机只有两个：换会话、换成另一个 run。
   */
  const retainedRunId = ref('');
  /**
   * 名册实际按哪个父 run 拉。**issue #1302 E1 后它不再等于「当前活跃 run」**：活跃 run 优先，
   * 父空闲时退回保留的那个；两者都没有（**刷新页面时父已终态**——F1 最常见的到达路径）时，
   * 只能从**还在触发的 delegate 工具卡**认（`triggerCardRunId`），否则 `parentRunId` 是空串
   * ⇒ 一发都不发 ⇒ 徽标/面板连一个可说的事实都没有。
   */
  const parentRunId = computed(() => {
    if (activeRunKey.value !== '') return activeRunKey.value;
    if (retainedRunId.value !== '') return retainedRunId.value;
    return triggerCardRunId.value;
  });

  /**
   * F1 补口：最后一条「还在触发」的 delegate 卡的 `runId`（判据复用 `cardTriggers`，不另造）：
   * 未决卡，或卡上那个子还写着活态。它就是「儿子挂在哪个父 run 上」的唯一证据。
   * 取**后出现**的那条（卡片数组按流顺序）⇒ 多个历史卡时认最近的一个。
   */
  function triggerCardRunIdOf(): string {
    let hit = '';
    for (const card of options.cards()) {
      const rid = typeof card.runId === 'string' ? card.runId : '';
      if (rid === '') continue;
      if (cardTriggers(card, rid).hit) hit = rid;
    }
    return hit;
  }
  const triggerCardRunId = computed(() => triggerCardRunIdOf());

  /** 本轮是否存在「值得为它轮询」的 delegate 卡（判据 1/2/7 的正身）。 */
  const hasTriggerCard = computed(() => {
    const runId = parentRunId.value;
    if (runId === '') return false;
    for (const card of options.cards()) {
      if (cardTriggers(card, runId).hit) return true;
    }
    return false;
  });

  /** 还挂着「没有结果」的 delegate 卡（终态即停的第二半条件：这种卡随时可能派出新子）。 */
  const hasPendingCard = computed(() => {
    const runId = parentRunId.value;
    if (runId === '') return false;
    for (const card of options.cards()) {
      if (card.name === 'delegate' && card.runId === runId && card.ok === null) return true;
    }
    return false;
  });

  /** 名册里**全部**子都终态（一条都没拉到 ⇒ 不算「全部终态」，可能只是文件还没落）。 */
  // ⚠ 分页口径（#1213 + 独立评审 MAJOR ①）：判据不能只看当前页——第 1 页全终态、活态子在第 2 页
  // 时，拿本页算就会「页数>1 就不停轮询」（修前）或「本页终态就停」（修后会错）。现在：
  //   * 全名册活态数（服务端聚合 `live_count`）> 0 ⇒ 一定没全终态；
  //   * 聚合说 0 ⇒ 再看本页逐行（未知 state 的行不算终态 ⇒ 不启停轮询，与修前同一条宽口径）；
  //   * 没有聚合值（旧后端回退）⇒ 仍按修前的口径：多页时不敢停。
  const allChildrenTerminal = computed(() => {
    if (pagination.value.total <= 0) return false;
    if (liveCount.value > 0) return false;
    if (aggregateLiveCount.value === null && pagination.value.total_pages > 1) return false;
    return items.value.every((item) => isDelegateTerminal(item.state));
  });

  /**
   * 轮询开关（纪律 3）+ **#270101-01（#1327 全后台子 + #1304 T11a）**：后台子活得比父 run 长，
   * 父 run 结束后子可能仍在跑，故轮询不能再以「父 run 活跃」为唯一前提。
   *
   * 新口径：只要「父 run 还活跃 `activeRunKey`」**或**「全名册还有活态子 `hasLive`（`live_count>0`）」，
   * 就继续轮询；停表条件是「两者都没有」**或**「名册已全终态且无 pending 卡」（`allChildrenTerminal && !hasPendingCard`）。
   * DB 读侧的 `live_count` 不再按父 run 终态归零（父终态是常态），`stale_count` 恒 0（子终态由门户 reaper / agentd 心跳收敛），
   * 所以「父已结束但子还在跑」这一状态由 `hasLive` 接住——它正是过去被 `activeRunKey` 单独卡死、⚪ 分支成死代码的场景。
   * 定时器拆掉的条件不变（watch `shouldPoll`）：当最后一个活子转终态 ⇒ `live_count=0` 且全终态 ⇒ `shouldPoll` 转假 ⇒ 拆 interval。
   */
  const shouldPoll = computed(
    () => (activeRunKey.value !== '' || hasLive.value)
      && parentRunId.value !== ''
      && hasTriggerCard.value
      && !(allChildrenTerminal.value && !hasPendingCard.value),
  );

  /**
   * 当前页的「在跑」数（旧后端 / 响应缺 `live_count` 时的回退口径）。
   * 活态集合 = `lib/delegate.ts#DELEGATE_LIVE_STATES`（判据 5 的唯一尺规，本文件不另造）。
   */
  const pageLiveCount = computed(
    () => items.value.filter((item) => isDelegateLive(item.state) && item.activity.stale !== true).length,
  );
  /**
   * 徽标数字。**两个条件缺一不可**：
   *   * 活态集合 = `lib/delegate.ts#DELEGATE_LIVE_STATES`（判据 5 的唯一尺规，本文件不另造）；
   *   * **减去 `activity.stale`**（#593 / 设计 §4.4 ③）：父 run 已终态而名册还写着 `running` 的行，
   *     它**不是**「在跑」而是「状态未知」——把它计进「几个在跑」就是谎报，与 D9 的「⚪ 不得渲染成绿」
   *     同一条口径（门户不判子 run 死活：名册里的 `pid` 是容器内 PID，与门户不在同一个 namespace）。
   *
   * ⚠ 分页（独立评审 MAJOR ①）：优先用服务端给的**全名册**聚合 `live_count`（与上两条同尺，
   * 服务端共用同一份活态集合）；响应缺该字段（旧后端）才回退到当前页现算。
   */
  const liveCount = computed(
    () => aggregateLiveCount.value ?? pageLiveCount.value,
  );
  const hasLive = computed(() => liveCount.value > 0);
  /**
   * F1：当前页的 stale 现算回退（旧后端没 `stale_count` 时）。尺规与 `pageLiveCount` 同一条，
   * 只是取**反**那一半：活态且 `activity.stale === true`（只认 `=== true`，缺字段不当真）。
   */
  const pageStaleCount = computed(
    () => items.value.filter((item) => isDelegateLive(item.state) && item.activity.stale === true).length,
  );
  /** 「停在那里的孤儿」数：优先服务端全名册聚合，缺字段才回退到本页现算（与 `liveCount` 同构）。 */
  const staleCount = computed(
    () => aggregateStaleCount.value ?? pageStaleCount.value,
  );
  const hasStale = computed(() => staleCount.value > 0);
  /**
   * **降级态**：连续失败到阈值且**一条都没拉到过** ⇒ 「读不到」不等于「没有」。
   *
   * 为什么不直接把 `error` 拿去驱动徒标可见性：面板要在拉到过东西之后用 `error` 保留上次数据继续
   * 画行（那一发挂了不改事实），而徒标的可见性必须区分两种 0：**读到过且真的没儿子**（整段不出）
   * 与**从没读到过**（必须说话）。少了这个量就是验收抓到的真缺陷：首次请求就连着 500
   * ⇒ `liveCount === 0` ⇒ 徒标不渲染 ⇒ 面板开不了 ⇒ 设计 §4.2 要的那句「子任务状态暂不可读」
   * **永远不可达**，用户看到的是「没有子任务」——把「我不知道」说成「没有」，与 D9 的
   * 「⚪ 不得渲染成绿」同一条口径（没证据就没资格下那个结论）。
   */
  const degraded = computed(() => error.value && !loaded.value);
  // ⚠ **取舍（裁定口径）**：`!loaded` 是故意的——**读到过终态、零活态 ⇒ 静默**，不再拿灰字打扰。
  // 那时候界面上本来就没有要报的东西（终态子 run 归工具卡），而「读得到、且真的没儿子」已是
  // 一个完整答案；只有**一次都没读到过**才存着「我不知道」这笔账。所以「已读到过东西后连续失败」
  // 不降级是设计而非缺陷（面板靠 `error` 在**已有行**上补一行灰字，入口仍然存在）。
  /** 面板要不要挂：拉到过东西，或已经降级到「暂不可读」那句。 */
  const hasRows = computed(() => items.value.length > 0 || error.value);

  function clearTimers(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (clockTimer !== null) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  }

  /** H1：拆掉空闲补拉的退避定时器（`reset()` / `stop()` / 作用域销毁 / 采纳响应都要走到）。 */
  function clearIdleRetry(): void {
    if (idleRetryTimer !== null) {
      clearTimeout(idleRetryTimer);
      idleRetryTimer = null;
    }
  }

  /**
   * H1：把空闲那一发排成**退避重试**（不是一次性补发，也不设永久放弃）。
   * 只在「待办非空 + 父仍空闲 + 页面可见」时排；隐藏时不排（交回 `visibilitychange`，
   * 那里会把退避重置）。隐藏期间 interval 也不该白烧，这是同一条口径。
   */
  function armIdleRetry(): void {
    if (idleFetchPending === '' || activeRunKey.value !== '' || idleRetryTimer !== null) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    const delay = idleRetryDelayMs;
    idleRetryDelayMs = Math.min(delay * 2, IDLE_RETRY_MAX_MS);
    idleRetryTimer = setTimeout(() => {
      idleRetryTimer = null;
      if (idleFetchPending === '' || activeRunKey.value !== '') return;
      void poll();
    }, delay);
  }

  function abortInFlight(): void {
    if (controller !== null) {
      controller.abort();
      controller = null;
    }
  }

  /**
   * 服务端聚合的 `live_count` → 非负整数；缺位/脏值 ⇒ `null`（交给当前页回退口径）。
   * 只认有限数且 `>= 0`：`0` 是一个**有效答案**（读到且真的没活态），不能和 `null` 混。
   */
  function normalizeLiveCount(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  }

  async function poll(): Promise<void> {
    if (inFlight) return; // §4.4c 轮询口径：单飞（上一发没落定就一个都不多发）
    const sessionId = options.sessionId();
    const runId = parentRunId.value;
    if (typeof sessionId !== 'string' || sessionId === '' || runId === '') return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return; // 纪律 2
    // 本次请求要的页码/条数（独立评审 MINOR③）：响应回来时拿它们与**当前**值对比，
    // 对不上就说明用户在途期间切了页/切了条数 ⇒ 这一发是旧页的答案，丢掉并立刻补发。
    const reqPage = page.value;
    const reqPageSize = pageSize.value;
    inFlight = true;
    loading.value = true;
    const own = new AbortController();
    controller = own;
    try {
      const dto = await api<unknown>(delegateRosterUrl(sessionId, runId, {
        page: reqPage, pageSize: reqPageSize,
      }), { signal: own.signal });
      // abort 之后 fetch 可能仍然**正常 resolve**（桩/某些实现不一定抛），所以还要看信号；
      // 换 run / 换会话之后迟到的响应也不许盖到新 run 头上（同 store 里 loadSessions 的 reqSeq 口径）。
      if (own.signal.aborted) return;
      if (sessionId !== options.sessionId() || runId !== parentRunId.value) return;
      // 在途期间换了页 / 换了每页条数 ⇒ **丢掉这发旧页的响应**（不然会把用户刚翻到的那页覆盖回去），
      // 并在 `finally` 里立刻重拉当前页（`repoll`）。
      if (reqPage !== page.value || reqPageSize !== pageSize.value) {
        repoll = true;
        return;
      }
      const rows = normalizeDelegateItems(dto);
      items.value = rows;
      const root = asRecord(dto);
      aggregateLiveCount.value = normalizeLiveCount(root?.live_count);
      aggregateStaleCount.value = normalizeLiveCount(root?.stale_count);
      pagination.value = normalizePagination(root?.pagination, {
        page: page.value, pageSize: pageSize.value, itemCount: rows.length,
      });
      // 数据缩水后的越界页（page > total_pages）：夹回末页，并在 finally 后再补一发。
      const clamp = clampPageOf(pagination.value);
      if (clamp !== null && clamp !== page.value) {
        page.value = clamp;
        repoll = true;
      }
      loaded.value = true;
      failures = 0;
      error.value = false;
      // G1：**只有真的采纳了这一发响应**才算「空闲态那一发已经拉到」（abort / 旧页 / 迟到的响应
      // 都不算，它们上面已经 return 掉了）。
      if (idleFetchPending !== '' && runId === idleFetchPending) {
        idleFetchedFor = runId;
        idleFetchPending = '';
        // H1：采纳到了 ⇒ 退避回到起点、待定的重试定时器拆掉（不再多发）。
        clearIdleRetry();
        idleRetryDelayMs = IDLE_RETRY_MIN_MS;
      }
    } catch (e) {
      if (own.signal.aborted || isAbortError(e)) return; // 主动打断不是故障（纪律 4）
      // 失败**静默**：保留上次数据（面板不闪、不红条），只有连续到阈值才置中性标记。
      failures += 1;
      if (failures >= failThreshold) error.value = true;
    } finally {
      if (controller === own) controller = null;
      inFlight = false;
      loading.value = false;
      if (repoll) {
        repoll = false;
        void poll();
      }
      // H1：上面那一发若因 `inFlight` / abort / 旧页 / 故障被吃掉，待办仍在 ⇒ 排一次退避重试。
      // 这就是「服务恢复后自己就好」的唯一驱动源（父空闲时没有轮询 timer 可拦）。
      armIdleRetry();
    }
  }

  /** 立即补一发（「恢复可见立刻刷」与 watch 的上升沿用；被门控挡住时就是 no-op，interval 会续）。 */
  function refresh(): void {
    void poll();
  }

  function start(): void {
    nowMs.value = nowFn();
    if (pollTimer === null) {
      // §4.4c 轮询口径的结构前提：**固定间隔** + `inFlight` 守卫（链式 setTimeout 会让「单飞」无法证伪）。
      pollTimer = setInterval(() => void poll(), pollMs);
    }
    if (clockTimer === null) {
      clockTimer = setInterval(() => {
        nowMs.value = nowFn();
      }, DELEGATE_ACTIVITY_TICK_MS);
    }
    void poll();
  }

  /** 拆掉一切（纪律 3 的落点；也是纪律 4 的共用收尾）。 */
  function stop(): void {
    clearTimers();
    // H1：空闲补拉的退避定时器也一起拆（不泄漏）。这不破坏空闲重试：`stop()` 只由 `shouldPoll`
    // 落假与作用域销毁触发，而那时待办要么刚挂上（首发走 `pumpIdleFetch` 的微任务，在途请求的
    // `finally` 在 watch 之后才跑 ⇒ 重试在那之后才排），要么已由 `reset()` 清空。
    clearIdleRetry();
    abortInFlight();
  }

  /** 换 run / 换会话：上一个 run 的儿子不是这个 run 的儿子，一项都不许留。 */
  function reset(): void {
    items.value = [];
    page.value = 1;
    pagination.value = { page: 1, page_size: pageSize.value, total: 0, total_pages: 0 };
    loaded.value = false;
    error.value = false;
    aggregateLiveCount.value = null;
    aggregateStaleCount.value = null;
    repoll = false;
    failures = 0;
    // G2（评审 cp-2612270002）：空闲补拉的状态也必须跟着清——否则「拉过空闲 run A ⇒ 切会话 ⇒
    // 切回来」这一路上 `shouldPoll` 为假、标记又说「拉过了」⇒ 一发都不发，徽标与停子入口就此消失。
    idleFetchPending = '';
    idleFetchedFor = '';
    // H1：重试的定时器与退避也一起清（否则换会话后旧退避还挂在表上）。
    clearIdleRetry();
    idleRetryDelayMs = IDLE_RETRY_MIN_MS;
    abortInFlight();
  }

  /** 翻页（用户点页码）：立即拉那一页；轮询依旧只刷当前页。 */
  function setPage(next: number): void {
    const n = Math.floor(Number(next));
    if (!Number.isFinite(n) || n < 1 || n === page.value) return;
    page.value = n;
    if (parentRunId.value === '') return;
    // inFlight 时 `poll()` 会直接返回（单飞）⇒ 必须置 `repoll`，让在途那一发落定后立刻拉新页。
    if (inFlight) repoll = true;
    else void poll();
  }

  /** 切每页条数：页码归 1 并立即拉。 */
  function setPageSize(next: number): void {
    const size = Math.floor(Number(next));
    if (!Number.isFinite(size) || size < 1) return;
    pageSize.value = size;
    page.value = 1;
    if (parentRunId.value === '') return;
    if (inFlight) repoll = true;
    else void poll();
  }

  // ⚠ **issue #1302 E1**：只有**换会话**与**换成另一个 run**才清账；父 run 结束（`activeRunId` 变空）
  // **不清**，而是把那个 run id 交给 `retainedRunId` 继续用——面板是父空闲时停子的唯一入口。
  // 「什么时候可以收起来」不靠这里：轮询由 `shouldPoll`（父不在了就停）收，面板由 `DelegateActivityBar`
  // 对「活态 + 孤儿」计数的 watch 收（⇒ 两者都归 0 才会真的收起）。
  watch([sessionKey, activeRunKey], ([sid, next], [prevSid, prev]) => {
    if (sid !== prevSid) {
      retainedRunId.value = '';
      reset();
      return;
    }
    if (next === prev) return;
    if (next === '') {
      retainedRunId.value = prev; // 父 run 结束：名册保留、轮询继续（E1）
      return;
    }
    retainedRunId.value = '';      // 换成另一个 run：上一个 run 的儿子一项不剩
    reset();
  });

  /**
   * F1/F2 + **G1（评审 cp-2612270002）**：父空闲时**不轮询，但要确保拉到一次**。
   *
   * 为什么需要：`shouldPoll` 改成「父还活着」后，「刷新页面时父已终态」这条最常见的到达路径上
   * 一发请求都不会发 ⇒ `stale_count` 永远不知道 ⇒ 徽标不出、面板开不了（又是一个「入口不可达」）。
   * 也不拿它当轮询：定时器一个不挖，只留一条**待办**；`idleFetchedFor` 只记「真的采纳过响应」的
   * 那个 run（G1），所以单飞冲突 / abort / 隐藏 / 5xx 都不会把机会偷走。
   * 父刚结束的那一刻也会走到这里 ⇒ 那一发把最新名册拉回来；#270101-01 起父结束而子仍活态时
   * `live_count` 保持 >0（不再归 0、`stale_count` 恒 0），`shouldPoll` 靠 `hasLive` 把轮询续住，
   * 直到全终态（`live_count=0`）才停表。
   */
  function pumpIdleFetch(): void {
    const rid = idleFetchPending;
    if (rid === '' || activeRunKey.value !== '') return;
    // ⚠ 排到微任务：`activeRunId` 变空这一批效应里，`shouldPoll` 的 watch 会紧跟着 `stop()`
    // ⇒ `abortInFlight()`，同步发的那发会被打断（G1 之后即便被打断也仍保留待办，这里只是让
    // 第一次就尽量发出去）。微任务之间再判一次：用户可能已经开了新 run、或待办已被别的路径消费。
    void Promise.resolve().then(() => {
      if (idleFetchPending !== rid || activeRunKey.value !== '') return;
      void poll();
    });
  }

  // G2（评审 cp-2612270002）：`sessionKey` 也是这条待办的依赖——名册是**会话内**的事实，而
  // 「切会话 ⇒ 切回来」这一路上 `parentRunId` / `activeRunKey` 可以一个都没变（空闲时父 run id
  // 从工具卡认），不把会话列入依赖就没人重新挂待办 ⇒ 切回来一发都不发。
  watch([sessionKey, parentRunId, hasTriggerCard, activeRunKey], ([, rid, trigger]) => {
    if (rid === '' || trigger !== true || activeRunKey.value !== '') return;
    if (idleFetchedFor === rid || idleFetchPending === rid) return;
    idleFetchPending = rid;
    pumpIdleFetch();
  }, { immediate: true });

  // 轮询开关（纪律 3）：判据假 ⇒ 当场拆 timer + abort，不等下一拍。
  watch(shouldPoll, (on) => (on ? start() : stop()), { immediate: true });

  // 纪律 2 的后半句：重新可见 ⇒ 立刻补一发（隐藏期间 interval 照常走，只是 poll 自己 return）。
  const onVisibilityChange = (): void => {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
    if (shouldPoll.value) {
      void poll();
      return;
    }
    // G1：空闲态不轮询，但隐藏期间被挡掉的那一发仍挂着**待办** ⇒ 恢复可见就是它的正当补发时机
    //（上一版这里只看 `shouldPoll` ⇒ 空闲态永远不补，那一发的机会就被隐藏吞掉了）。
    if (idleFetchPending !== '' && activeRunKey.value === '') {
      // H1：恢复可见 ⇒ 退避重置并**立刻**试一次（隐藏期间的等待不该继续累加到退避里）。
      clearIdleRetry();
      idleRetryDelayMs = IDLE_RETRY_MIN_MS;
      void poll();
    }
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange);

  // 纪律 4：作用域销毁（组件卸载 / pinia 复位）⇒ 清 timer + abort 在途。
  // 用 `onScopeDispose` 而不是 `onUnmounted`：本 composable 的宿主是 **pinia store**（见下），
  // store 作用域在组件卸载时不会销毁，而 store 被 `pinia.dispose()` 时会——两种情况这里都能收摊。
  if (getCurrentScope()) onScopeDispose(() => {
    stop();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange);
  });

  /**
   * 一行的已跑时长（§2 的结论：名册没有 deadline，只能画「已跑多久」）。
   *
   * ⚠ **终态行必须定格**：`endedAt` 是有限数且不早于 `createdAt` ⇒ 用 `endedAt - createdAt`。
   * 只用共享的 1s 时钟减 `createdAt` 的话，一个子 completed、另一个还在跑时，终态那一行的
   * 「已跑 Ns」会跟着时钟一路涨上去（跑得越久越假）。
   *
   * ⚠ **终态但拿不到 `endedAt` ⇒ 整段不出**（裁定：不回落时钟）。引擎 `finishRun` / `reconcile` 都会写
   * `endedAt`，所以这只在脏记录/引擎变更时可达；而「已结束却还在涨」是拿假数据填空白——宁可不说。
   * 活态行（含脏 state 的中性态）仍用客户端时钟；脏 `endedAt`（早于 `createdAt`）当没有。
   */
  function elapsedMs(item: DelegateActivityItem): number | null {
    if (item.createdAt === null) return null;
    const endedAt = item.endedAt !== null && item.endedAt >= item.createdAt ? item.endedAt : null;
    // 终态行没有可用的结束时刻 ⇒ 整段不出（**不回落时钟**）；宁可不说，不说一个在涨的假时长。
    if (endedAt === null && isDelegateTerminal(item.state)) return null;
    const delta = (endedAt ?? nowMs.value) - item.createdAt;
    return Number.isFinite(delta) && delta >= 0 ? delta : null;
  }

  return {
    items,
    page,
    pageSize,
    pagination,
    setPage,
    setPageSize,
    error,
    loaded,
    loading,
    degraded,
    liveCount,
    hasLive,
    staleCount,
    hasStale,
    /** F3：名册**当前在用的**父 run id（含父空闲时保留的那个）——「查看」拼 transcript URL 要用它。 */
    rosterParentRunId: parentRunId,
    hasRows,
    nowMs,
    shouldPoll,
    poll,
    refresh,
    start,
    stop,
    reset,
    elapsedMs,
  };
}

export type DelegateActivityHandle = ReturnType<typeof useDelegateActivity>;
