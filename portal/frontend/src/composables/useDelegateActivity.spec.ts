// `useDelegateActivity` 的轮询纪律与归一化（issue #592 交付 1，判据 9~13/16 的数据层那一半）。
// 形状照 `useGitLight.spec.ts`：`effectScope()` 包住（`onScopeDispose` 才会走）+ 全局 `fetch` 桩，
// 不引 pinia（本 composable 不依赖 store，三个入参以 getter 显式注入 ⇒ 单测能直接驱动判据）。
//
// ⚠ 这里**不用** `w.emitted()`（`NODE_ENV=production` 下恒空，AGENTS.md §4 / issue #496），
//   本文件压根没有组件，只数 `fetch` 的调用次数与 ref 的值。
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import {
  DELEGATE_ACTIVITY_FAIL_THRESHOLD,
  IDLE_RETRY_MAX_MS,
  IDLE_RETRY_MIN_MS,
  delegateRosterUrl,
  normalizeDelegateItems,
  useDelegateActivity,
  type DelegateActivityCardLike,
} from './useDelegateActivity';
import { DELEGATE_POLL_MS } from '../lib/delegate';

const PARENT = 'run-1';
const SESSION = 'sess-1';

/** 一条名册记录（缺省是「活着的 running 子」，各用例只覆盖自己要的那一格）。 */
function rosterItem(overrides: Record<string, unknown> = {}) {
  return {
    childRunId: 'sub-aaaa',
    state: 'running',
    cwd: '~/projects/demo',
    model: 'gpt-6-luna',
    createdAt: 1_700_000_000_000,
    endedAt: null,
    updatedAt: null,
    termination: null,
    errorMessage: null,
    resultTruncated: false,
    hasTranscript: true,
    ...overrides,
  };
}

function rosterBody(...items: unknown[]) {
  return { items, skipped: 0 };
}

/** delegate 卡（真实 `ToolCardState` 的结构子集）；缺省是「结果还没回来」的前台子常态。 */
function delegateCard(overrides: Record<string, unknown> = {}): DelegateActivityCardLike {
  return {
    name: 'delegate',
    ok: null,
    runId: PARENT,
    out: '',
    resultPreview: '',
    ...overrides,
  } as DelegateActivityCardLike;
}

const fetchMock = vi.fn();

function ok(body: unknown) {
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => body };
}

function fail(status: number) {
  // `api()` 会读 `Retry-After` 头（#255）⇒ 桩必须带 headers，否则 headers.get 自己抛 TypeError，
  // 用例验的就不再是「服务端 500」这个形状了。
  return {
    ok: false,
    status,
    headers: { get: () => null },
    json: async () => ({ error: { message: 'boom', code: 'internal_error' } }),
  };
}

/** 依次吐响应；用尽后重复最后一个（免得尾部拿到 undefined 变成假形状）。 */
function queueResponses(...responses: Array<{ ok: boolean; status: number; headers: { get: (k: string) => null }; json: () => Promise<unknown> }>) {
  fetchMock.mockImplementation(async () => {
    const next = responses.length > 1 ? responses.shift() : responses[0];
    return next;
  });
}

interface Harness {
  sessionId: { value: string | null };
  activeRunId: { value: string | null };
  cards: { value: DelegateActivityCardLike[] };
  handle: ReturnType<typeof useDelegateActivity>;
  scope: ReturnType<typeof effectScope>;
}

function setup(options: {
  sessionId?: string | null;
  activeRunId?: string | null;
  cards?: DelegateActivityCardLike[];
  pollMs?: number;
} = {}): Harness {
  const sessionId = ref<string | null>(options.sessionId === undefined ? SESSION : options.sessionId);
  const activeRunId = ref<string | null>(options.activeRunId === undefined ? PARENT : options.activeRunId);
  const cards = ref<DelegateActivityCardLike[]>(options.cards ?? []);
  const scope = effectScope();
  const handle = scope.run(() => useDelegateActivity({
    sessionId: () => sessionId.value,
    activeRunId: () => activeRunId.value,
    cards: () => cards.value,
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
  }))!;
  // 不收尾就会漏：interval 活到下一个用例，一开 fake timers 全部一起响（"6 次请求"这种假象的来处）。
  onTestFinished(() => scope.stop());
  return { sessionId, activeRunId, cards, handle, scope };
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => ok(rosterBody()));
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_060_000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 推进 fake timers 并冲刷微任务（fetch 桩是 promise，纯 advanceTimersByTime 不够）。 */
async function tick(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  await nextTick();
}

function setVisible(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
}

describe('触发判据（本轮存在 delegate 卡才轮询，设计 §4.2）', () => {
  it('判据 1：没有任何 delegate 卡 ⇒ 一个请求都不发（哪怕 run 在跑）', async () => {
    const { handle } = setup({ cards: [{ name: 'bash', ok: null, runId: PARENT }] });
    await tick(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(handle.shouldPoll.value).toBe(false);
  });

  it('判据 1 反证面：没有会话 ⇒ 一次都不发；父空闲 ⇒ 不轮询但**恰好拉一次**（#1302 F1/F2）', async () => {
    const noSession = setup({ sessionId: null, cards: [delegateCard()] });
    await tick(6_000);
    expect(fetchMock).not.toHaveBeenCalled();
    noSession.scope.stop();

    // F2：父空闲 ⇒ 定时器一个都不挖。旧契约是「一次都不发」，但那让「刷新页面时父已终态」这条
    // 到达路径上的徽标/面板永远拿不到事实 ⇒ F1 的入口又不可达。改成**一次性**拉取。
    const idle = setup({ activeRunId: null, cards: [delegateCard()] });
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(idle.handle.shouldPoll.value, '空闲不是轮询的理由').toBe(false);
    expect(vi.getTimerCount(), '一次性拉取不留 timer').toBe(0);
    await tick(6_000);
    expect(fetchMock.mock.calls.length, '只拉一次，不许变成隐形轮询').toBe(1);
    idle.scope.stop();

    // 父空闲且**没有** delegate 卡 ⇒ 没理由读名册，一次都不发（旧契约在这一支照旧成立）
    fetchMock.mockClear();
    setup({ activeRunId: null, cards: [] });
    await tick(6_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('卡 `runId` 缺失 / 属于别的 run ⇒ 不算触发（宁可少触发，也不在老 run 上永久轮询）', async () => {
    const { handle } = setup({
      cards: [
        { name: 'delegate', ok: null } as DelegateActivityCardLike, // 没有 runId（脏数据/旧卡片）
        delegateCard({ runId: 'some-older-run' }),                  // 属于上一个 run
      ],
    });
    await tick(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(handle.shouldPoll.value).toBe(false);
  });

  it('结果已回且子已终态（completed）⇒ 不触发（工具卡自己就够了，不必再开面板）', async () => {
    const { handle } = setup({
      cards: [delegateCard({
        ok: true,
        resultPreview: JSON.stringify({ ok: true, runId: 'sub-aaaa', state: 'completed', action: 'dispatch' }),
      })],
    });
    await tick(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(handle.shouldPoll.value).toBe(false);
  });

  it('判据 2：pending 卡（ok:null；形状与硬刷新回放重建的那张同形）⇒ 立刻一发，之后每 2s 一发', async () => {
    queueResponses(ok(rosterBody(rosterItem())), ok(rosterBody(rosterItem())), ok(rosterBody(rosterItem())));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = String(fetchMock.mock.calls[0][0]);
    // `&activity=1`（#593）：面板要「最近动作」那一格 ⇒ 必须带这个可选参数（不带就永远拿不到）。
    // `&page=1&page_size=10`（#1213 切片 4）：名册改页码式分页，首屏拉第 1 页。
    expect(url).toBe(`/api/sessions/${SESSION}/delegates?runId=${PARENT}&activity=1&page=1&page_size=10`);
    expect(handle.shouldPoll.value).toBe(true);

    await tick(DELEGATE_POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await tick(DELEGATE_POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('两个 id 都被 encode，且 `activity=1` 仍在（会话 id 里有 `/` 也不越界）', async () => {
    const { handle } = setup({ sessionId: 'a/b', activeRunId: 'r 1' });
    await handle.poll();
    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/sessions/a%2Fb/delegates?runId=r%201&activity=1&page=1&page_size=10');
  });

  it('后台子（结果已回但 state=running）⇒ 照样触发轮询', async () => {
    setup({
      cards: [delegateCard({
        ok: true,
        out: `✓ ${JSON.stringify({ ok: true, runId: 'sub-aaaa', state: 'running', action: 'dispatch' })} (0.1s)`,
      })],
    });
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('轮询四条纪律', () => {
  it('纪律 1：上一发挂住 ⇒ 到点也不并发第二发；落定后恢复按拍', async () => {
    let release: (value: unknown) => void = () => {};
    fetchMock.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    setup({ cards: [delegateCard()] });
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await tick(DELEGATE_POLL_MS * 4);
    expect(fetchMock).toHaveBeenCalledTimes(1); // 挂住期间一次都没多发

    release(ok(rosterBody(rosterItem())));
    await tick(0);
    await tick(DELEGATE_POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('纪律 2：hidden 期间零请求；恢复可见立刻补一发', async () => {
    setVisible('visible');
    queueResponses(ok(rosterBody(rosterItem())));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setVisible('hidden');
    await tick(DELEGATE_POLL_MS * 3);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setVisible('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    handle.stop();
  });

  it('纪律 3：全部子终态且没有 pending 卡 ⇒ 停（之后再也不发）', async () => {
    queueResponses(
      ok(rosterBody(rosterItem({ state: 'running' }))),
      ok(rosterBody(rosterItem({ state: 'completed' }))),
    );
    const { handle } = setup({
      cards: [delegateCard({
        ok: true,
        resultPreview: JSON.stringify({ ok: true, runId: 'sub-aaaa', state: 'running', action: 'dispatch' }),
      })],
    });
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await tick(DELEGATE_POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(handle.shouldPoll.value).toBe(false);

    await tick(DELEGATE_POLL_MS * 5);
    expect(fetchMock).toHaveBeenCalledTimes(2); // 终态 ⇒ 一条都不多发
  });

  it('纪律 3 的另一半：子全终态但还有 pending 卡 ⇒ 不许停（那个卡随时还会再生子）', async () => {
    queueResponses(ok(rosterBody(rosterItem({ state: 'completed' }))));
    const { handle } = setup({ cards: [delegateCard()] }); // ok:null 的卡
    await tick(0);
    await tick(DELEGATE_POLL_MS);
    expect(handle.shouldPoll.value).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('E1 + F2 + #270101-01：父 run 结束但名册还有活态子 ⇒ 轮询不停（后台子随父结束后继续跟）', async () => {
    // #270101-01：旧 F2 契约「父结束就当场停」被全后台子现实推翻——父 run 结束是常态，子可能还在跑。
    // 名册里那条子还是 running（无 live_count 字段 ⇒ 回退当前页现算，活态数 >0）。
    queueResponses(ok(rosterBody(rosterItem())));
    const { activeRunId, handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(handle.items.value).toHaveLength(1);
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2);

    activeRunId.value = null; // `useEventStream` 在 `run_end` 里做的就是这件事
    await nextTick();

    expect(handle.items.value, '父结束了但儿子还挂在名册里 ⇒ 一项都不许清').toHaveLength(1);
    expect(handle.rosterParentRunId.value, '保留的父 run id 还在（查看/停子/刷新都要用）').toBe(PARENT);
    expect(handle.hasLive.value, '新口径：还有活态子 ⇒ 徽标说有活态').toBe(true);
    expect(handle.shouldPoll.value, '#270101-01：父结束了但儿子还在跑 ⇒ 必须继续轮询，不能判停').toBe(true);
    expect(vi.getTimerCount(), '轮询 timer 与 1s 时钟都还在（没被拆）').toBeGreaterThanOrEqual(1);
    const at = fetchMock.mock.calls.length;
    await tick(DELEGATE_POLL_MS * 2);
    expect(fetchMock.mock.calls.length, '父结束后定时器仍在拉名册（后台子要跟到终态）').toBeGreaterThan(at);
    expect(String(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0])).toContain(`runId=${PARENT}`);

    // 手动刷新（停子/翻页走的同一条路）照样用**保留的** runId 拉
    handle.refresh();
    await tick(0);
    expect(String(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0])).toContain(`runId=${PARENT}`);
    expect(handle.items.value).toHaveLength(1);
  });

  it('#270101-01：父结束后活子还在⇒仍轮询；下一拍响应转全终态（live_count=0）⇒ shouldPoll 变 false、interval 拆掉', async () => {
    // 首拍：子 running（活态）；次拍：全终态且 live_count=0（reaper 收敛完了）。卡上的子报 running ⇒ 是触发卡。
    queueResponses(
      ok(rosterBody(rosterItem())),
      ok({ ...rosterBody(rosterItem({ state: 'completed', endedAt: 1_700_000_001_000 })), live_count: 0 }),
    );
    const { activeRunId, handle } = setup({ cards: [delegateCard({ ok: true, resultPreview: JSON.stringify({ childRunId: 'sub-aaaa', state: 'running', action: 'dispatch' }) })] });
    await tick(0);
    activeRunId.value = null; // 父结束，但名册此刻仍是活子
    await nextTick();
    expect(handle.hasLive.value, '父刚结束、名册仍活态 ⇒ 有活态').toBe(true);
    expect(handle.shouldPoll.value, '父刚结束、还有活子 ⇒ 仍轮询').toBe(true);

    await tick(DELEGATE_POLL_MS); // 定时器拉第二拍：全终态 + live_count=0
    await nextTick();
    expect(handle.hasLive.value, '下一拍 live_count=0 ⇒ 无活态').toBe(false);
    expect(handle.shouldPoll.value, '全终态 + 无 pending 卡 ⇒ 判停').toBe(false);
    expect(vi.getTimerCount(), '判停后轮询 interval 真的被拆').toBe(0);
  });

  it('F1：`stale_count` 进聚合（父终态时 `live_count=0` 也数得到孤儿）；缺字段回退当前页现算', async () => {
    const staleRow = rosterItem({ activity: { kind: 'none', turns: null, stale: true } });
    queueResponses(ok({ ...rosterBody(staleRow), live_count: 0, stale_count: 2 }));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(handle.liveCount.value, '既有语义：stale 不算活').toBe(0);
    expect(handle.staleCount.value, 'F1 新键：两条孤儿要数得到').toBe(2);
    expect(handle.hasStale.value).toBe(true);
    expect(handle.items.value[0].activity.stale, '逐条 stale 也照原样进模型').toBe(true);

    // 旧后端没有这个键 ⇒ 回退到「当前页里标了 stale 的活态行」现算（不是 0 冒充没有）
    queueResponses(ok(rosterBody(staleRow)));
    const fallback = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(fallback.handle.staleCount.value).toBe(1);
  });

  it('父 run 已结束且名册已无活态子 ⇒ 轮询照旧停（timer 清零，不拿保留的 runId 白轮）', async () => {
    queueResponses(ok({ ...rosterBody(rosterItem({ state: 'completed', endedAt: 1_700_000_001_000 })), live_count: 0 }));
    const { activeRunId, handle } = setup({
      cards: [delegateCard({ ok: true, resultPreview: JSON.stringify({ childRunId: 'sub-aaaa', state: 'completed' }) })],
    });
    await tick(0);
    activeRunId.value = null;
    await nextTick();

    expect(handle.hasLive.value, 'live_count=0 ⇒ 徽标该说没活态').toBe(false);
    expect(handle.shouldPoll.value, '没有卡上的活态子也没有 pending 卡 ⇒ 终态即停仍成立').toBe(false);
    expect(vi.getTimerCount(), '轮询 timer 真的被拆了（不是只在 poll 里早退）').toBe(0);
    const at = fetchMock.mock.calls.length;
    await tick(DELEGATE_POLL_MS * 3);
    expect(fetchMock.mock.calls.length).toBe(at);
  });

  it('换会话 ⇒ 清空名册且作废保留的 runId（上一个会话的儿子不是这个会话的儿子）', async () => {
    queueResponses(ok(rosterBody(rosterItem())));
    const { sessionId, activeRunId, cards, handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    activeRunId.value = null; // 先让保留生效（E1）
    await nextTick();
    expect(handle.items.value).toHaveLength(1);

    // ⚠ 换会话时把卡也一起换掉：`openSession` 会重建流水（旧会话的 delegate 卡不再在这条流里），
    // 而空闲补拉的父 run id 有一条「从还在触发的卡上认」的退路（#1302 F1）——留着旧卡就等于
    // 假装新会话还有那张卡。断言本身（一发都不多发）没动。
    sessionId.value = 'sess-2';
    cards.value = [];
    await nextTick();
    expect(handle.items.value, '换会话必须清账').toEqual([]);
    expect(handle.shouldPoll.value, '新会话没有活跃 run ⇒ 不拿上一个会话的 runId 继续拉').toBe(false);
    const at = fetchMock.mock.calls.length;
    await tick(DELEGATE_POLL_MS * 2);
    expect(fetchMock.mock.calls.length).toBe(at);
  });

  it('纪律 4：作用域销毁 ⇒ 清 timer + **abort 在途**，abort 之后的 reject 不当故障', async () => {
    let rejectRequest: (e: unknown) => void = () => {};
    // 把传给 fetch 的 `init.signal` **拿在手上**（验收复核指出的假绿：不抓 signal 的话，
    // 「去掉 abortInFlight()」这条用例照样绿 —— 手动 reject 只计一次失败，低于阈值 3）。
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation(
      (_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
        if (init?.signal) signals.push(init.signal);
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        rejectRequest = reject;
      }),
    );
    const { scope, handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    scope.stop();
    // 判据本体：**在途请求当场被 abort**（不是「等它自己落定」）。
    expect(signals[0].aborted).toBe(true);

    rejectRequest(new Error('should never surface as a fault'));
    await tick(DELEGATE_POLL_MS * 3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(handle.error.value).toBe(false);
    expect(handle.hasRows.value).toBe(false);
  });
});

describe('归一化与徽标计数', () => {
  it('判据 5：徽标数 = 活态子数（终态子不计数，脏 state 走中性灰但不计数）', async () => {
    queueResponses(ok(rosterBody(
      rosterItem({ childRunId: 'sub-a1', state: 'running' }),
      rosterItem({ childRunId: 'sub-a2', state: 'queued' }),
      rosterItem({ childRunId: 'sub-a3', state: 'completed' }),
      rosterItem({ childRunId: 'sub-a4', state: 'failed' }),
      rosterItem({ childRunId: 'sub-a5', state: 42 }),
    )));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(handle.items.value).toHaveLength(5);
    expect(handle.liveCount.value).toBe(2);
    expect(handle.hasLive.value).toBe(true);
  });

  it('脏响应不 throw：items 不是数组 / 记录不是对象 / childRunId 缺席 ⇒ 只丢那一行', () => {
    expect(normalizeDelegateItems(null)).toEqual([]);
    expect(normalizeDelegateItems({ items: 'nope' })).toEqual([]);
    expect(normalizeDelegateItems({ items: [null, 'x', 7] })).toEqual([]);
    expect(normalizeDelegateItems({ items: [{ state: 'running' }] })).toEqual([]); // 没有身份 ⇒ 丢
    const rows = normalizeDelegateItems({ items: [{ childRunId: 'c1', createdAt: 'nope', state: 42 }] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ childRunId: 'c1', state: '', createdAt: null, cwd: null, hasTranscript: false });
  });

  it('必修 2：**终态行的「已跑」定格在 endedAt**（同一时钟下活态行继续涨）', async () => {
    vi.setSystemTime(1_700_000_042_000);
    queueResponses(ok(rosterBody(
      rosterItem({ childRunId: 'sub-done-1', state: 'completed', createdAt: 1_700_000_000_000, endedAt: 1_700_000_030_000 }),
      rosterItem({ childRunId: 'sub-live-1', state: 'running', createdAt: 1_700_000_000_000, endedAt: null }),
      // 脏值：endedAt 早于 createdAt ⇒ 不可用；而这一行是**终态**（failed）⇒ 整段不出（裁定 2）。
      rosterItem({ childRunId: 'sub-bad-1', state: 'failed', createdAt: 1_700_000_000_000, endedAt: 999 }),
    )));
    const { handle } = setup({ cards: [delegateCard()] }); // pending 卡 ⇒ 时钟与轮询都继续
    await tick(0);
    const [done, live, dirty] = handle.items.value;
    expect(handle.elapsedMs(done)).toBe(30_000); // 定格在 endedAt - createdAt
    expect(handle.elapsedMs(live)).toBe(42_000);
    expect(handle.elapsedMs(dirty)).toBeNull();

    await tick(3_000); // 3 拍
    expect(handle.elapsedMs(done), '终态行不许跟着共享时钟涨').toBe(30_000);
    expect(handle.elapsedMs(live)).toBe(45_000);
    expect(handle.elapsedMs(dirty)).toBeNull();
  });

  it('裁定 2：**终态但 `endedAt` 缺失 ⇒ 整段不出时长**（不回落时钟；活态行仍用时钟）', async () => {
    vi.setSystemTime(1_700_000_042_000);
    queueResponses(ok(rosterBody(
      rosterItem({ childRunId: 'sub-noend', state: 'completed', createdAt: 1_700_000_000_000, endedAt: null }),
      rosterItem({ childRunId: 'sub-live-2', state: 'running', createdAt: 1_700_000_000_000, endedAt: null }),
    )));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    const [terminal, live] = handle.items.value;
    expect(handle.elapsedMs(terminal), '拿不到结束时刻就不说，而不是给一个在涨的假时长').toBeNull();
    expect(handle.elapsedMs(live)).toBe(42_000);

    await tick(4_000);
    expect(handle.elapsedMs(terminal)).toBeNull(); // 连拍也不复活
    expect(handle.elapsedMs(live)).toBe(46_000);
  });

  it('裁定 2 反面：**脏 state（既非活态也非终态）不拿终态口径处理**⇒ 仍按时钟（中性态不是「已结束」）', async () => {
    vi.setSystemTime(1_700_000_042_000);
    queueResponses(ok(rosterBody(rosterItem({ childRunId: 'sub-weird', state: 'waiting_for_ghosts', endedAt: null }))));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(handle.elapsedMs(handle.items.value[0])).toBe(42_000);
  });

  it('已跑时长用 createdAt + 客户端时钟；createdAt 缺席 ⇒ null（不画 0s 假时长）', async () => {
    vi.setSystemTime(1_700_000_042_000);
    queueResponses(ok(rosterBody(
      rosterItem({ childRunId: 'sub-a1', createdAt: 1_700_000_000_000 }),
      rosterItem({ childRunId: 'sub-a2', createdAt: null }),
    )));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(handle.elapsedMs(handle.items.value[0])).toBe(42_000);
    expect(handle.elapsedMs(handle.items.value[1])).toBeNull();

    await tick(5_000); // 1s 时钟继续走
    expect(handle.elapsedMs(handle.items.value[0])).toBe(47_000);
  });
});

describe('activity 归一化与 stale（#593 / 设计 §4.1 阶段 1 + §4.4 ③）', () => {
  it('kind 只认四值（脏值 ⇒ none）；tool/args/text 只认字符串；at/turns 只认有限数；stale 只认 === true', () => {
    const [ok1] = normalizeDelegateItems({ items: [{
      childRunId: 'c1', state: 'running',
      activity: { kind: 'tool', tool: 'bash', args: 'npm test', at: 1_700_000_000_001, turns: 7, stale: false },
    }] });
    expect(ok1.activity).toEqual({
      kind: 'tool', tool: 'bash', args: 'npm test', at: 1_700_000_000_001, turns: 7, stale: false,
    });

    const [dirty] = normalizeDelegateItems({ items: [{
      childRunId: 'c2',
      // 每一项都是脏的：kind 不在集内 / tool 不是字符串 / args 是空串 / text 是对象 / at+turns 不是有限数 /
      // stale 是字符串 'true'（**不是** true）。
      activity: { kind: 'TOOL', tool: 7, args: '', text: { deep: true }, at: 'nope', turns: null, stale: 'true' },
    }] });
    expect(dirty.activity).toEqual({ kind: 'none', stale: false }); // 一个脏字段都不落键

    // 终态子的形状（#593：只有 kind/turns/stale，turns 还是 null）。
    const [terminal] = normalizeDelegateItems({ items: [{ childRunId: 'c3', state: 'completed', activity: { kind: 'none', turns: null, stale: false } }] });
    expect(terminal.activity).toEqual({ kind: 'none', stale: false });

    // stale 只认真布尔：`true` 就落下来。
    const [stale] = normalizeDelegateItems({ items: [{ childRunId: 'c4', state: 'running', activity: { kind: 'none', stale: true } }] });
    expect(stale.activity.stale).toBe(true);
  });

  it('activity 整块缺席（旧后端 / 没带 `activity=1`）⇒ `{ kind: none, stale: false }`，不 throw', () => {
    const [row] = normalizeDelegateItems({ items: [{ childRunId: 'c5', state: 'running' }] });
    expect(row.activity).toEqual({ kind: 'none', stale: false });
    const [junk] = normalizeDelegateItems({ items: [{ childRunId: 'c6', activity: 'not an object' }] });
    expect(junk.activity).toEqual({ kind: 'none', stale: false });
  });

  it('判据 ②：**`stale` 的活态行不计入徽标数**（⚪ 不是「在跑」，D9 口径）', async () => {
    queueResponses(ok(rosterBody(
      rosterItem({ childRunId: 'sub-real-live', state: 'running' }),
      rosterItem({ childRunId: 'sub-zombie', state: 'running', activity: { kind: 'tool', tool: 'bash', args: 'npm test', stale: true } }),
      rosterItem({ childRunId: 'sub-queued', state: 'queued', activity: { kind: 'none', stale: true } }),
      rosterItem({ childRunId: 'sub-done', state: 'completed' }),
    )));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(handle.items.value).toHaveLength(4);
    // 名册字面上的活态有 3 条（两条 stale），**报出来只能是 1**。
    expect(handle.liveCount.value).toBe(1);
    expect(handle.hasLive.value).toBe(true);
  });

  it('全是 stale 的活态行 ⇒ liveCount=0（徽标不该拿一堆「不知道」报成「在跑」）', async () => {
    queueResponses(ok(rosterBody(
      rosterItem({ childRunId: 'sub-z1', state: 'running', activity: { kind: 'none', stale: true } }),
      rosterItem({ childRunId: 'sub-z2', state: 'running', activity: { kind: 'none', stale: true } }),
    )));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(handle.liveCount.value).toBe(0);
    expect(handle.hasLive.value).toBe(false);
    // 但行仍然拉到（面板要能列出这些行并逐行标「状态未知」），不只是计数为 0。
    expect(handle.items.value.every((item) => item.activity.stale)).toBe(true);
  });
});

describe('失败语义（判据 16：静默保留，不渲染红条）', () => {
  it('一发 500 ⇒ 保留上次的行、不置 error（面板连灰字都不出）', async () => {    queueResponses(ok(rosterBody(rosterItem())), fail(500));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(handle.items.value).toHaveLength(1);

    await tick(DELEGATE_POLL_MS);
    expect(handle.items.value).toHaveLength(1); // 数据没被清空
    expect(handle.error.value).toBe(false);
  });

  it(`连续 ${DELEGATE_ACTIVITY_FAIL_THRESHOLD} 次失败 ⇒ 才置中性 error；中途一次成功就清零`, async () => {
    queueResponses(fail(500));
    const { handle } = setup({ cards: [delegateCard()] });
    for (let i = 1; i < DELEGATE_ACTIVITY_FAIL_THRESHOLD; i += 1) {
      await tick(i === 1 ? 0 : DELEGATE_POLL_MS);
      expect(handle.error.value, `第 ${i} 次失败`).toBe(false);
    }
    await tick(DELEGATE_POLL_MS);
    expect(handle.error.value).toBe(true);
    expect(handle.hasRows.value).toBe(true); // 「暂不可读」那一行要挂得住

    queueResponses(ok(rosterBody(rosterItem())));
    await tick(DELEGATE_POLL_MS);
    expect(handle.error.value).toBe(false);
    expect(handle.items.value).toHaveLength(1);
  });

  it('degraded（必修 1）：一次都没拉到 ⇒ degraded=true；拉到过之后的失败只 error、**不** degraded', async () => {
    // 「读不到」与「没有」必须分家：徒标的可见性靠 degraded，只看 `liveCount` 会把首次就失败的
    // 情形说成「没有子任务」（那句「暂不可读」就永远不可达）。
    queueResponses(fail(500));
    const { handle } = setup({ cards: [delegateCard()] });
    for (let i = 0; i < DELEGATE_ACTIVITY_FAIL_THRESHOLD; i += 1) {
      await tick(i === 0 ? 0 : DELEGATE_POLL_MS);
    }
    expect(handle.error.value).toBe(true);
    expect(handle.loaded.value).toBe(false);
    expect(handle.degraded.value).toBe(true);

    // 一旦拉到过，就退回「保留上次数据 + 一行灰字」，徒标不再进降级态。
    queueResponses(ok(rosterBody(rosterItem())));
    await tick(DELEGATE_POLL_MS);
    expect(handle.loaded.value).toBe(true);
    expect(handle.degraded.value).toBe(false);

    queueResponses(fail(500));
    for (let i = 0; i < DELEGATE_ACTIVITY_FAIL_THRESHOLD; i += 1) {
      await tick(DELEGATE_POLL_MS);
    }
    expect(handle.error.value).toBe(true);
    expect(handle.degraded.value).toBe(false);
    expect(handle.items.value).toHaveLength(1); // 上次数据仍在
  });

  it('URL 构造器对两个 id 都编码，并总是带 `activity=1`（端点路径段不许裸拼）', () => {
    expect(delegateRosterUrl('s/1', 'r 2')).toBe('/api/sessions/s%2F1/delegates?runId=r%202&activity=1');
  });
});

// issue #1213 切片 4：名册改页码式分页（§1.3）。判据：翻页带 page/page_size 且**轮询只刷当前页**、
// 切条数页码归 1、越界页夹回末页并续取、分页元数据从响应归一化（缺键兜底）。
describe('#1213 切片 4：名册页码式分页', () => {
  function paged(items: unknown[], meta: Record<string, unknown>) {
    return { items, skipped: 0, pagination: meta };
  }

  it('翻页：setPage(2) 立刻带 page=2 拉取，之后每拍轮询仍停在 page=2（不重置回 1）', async () => {
    queueResponses(ok(paged([rosterItem()], { page: 1, page_size: 10, total: 12, total_pages: 2 })));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(handle.pagination.value).toEqual({ page: 1, page_size: 10, total: 12, total_pages: 2 });

    queueResponses(ok(paged([rosterItem({ childRunId: 'sub-bbbb' })], {
      page: 2, page_size: 10, total: 12, total_pages: 2,
    })));
    handle.setPage(2);
    await tick(0);
    expect(String(fetchMock.mock.calls[1][0])).toContain('&page=2&page_size=10');
    expect(handle.items.value.map((i) => i.childRunId)).toEqual(['sub-bbbb']);
    expect(handle.pagination.value.page).toBe(2);

    // 轮询两拍：URL 里仍然是 page=2（「轮询刷新只刷当前页」的可证伪形式）。
    await tick(DELEGATE_POLL_MS);
    await tick(DELEGATE_POLL_MS);
    const urls = fetchMock.mock.calls.slice(2).map(([u]) => String(u));
    expect(urls.length).toBe(2);
    for (const url of urls) expect(url).toContain('&page=2&page_size=10');
  });

  it('切每页条数：setPageSize(20) ⇒ 页码归 1 并立即重拉', async () => {
    queueResponses(ok(paged([rosterItem()], { page: 1, page_size: 10, total: 25, total_pages: 3 })));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    queueResponses(ok(paged([rosterItem()], { page: 2, page_size: 10, total: 25, total_pages: 3 })));
    handle.setPage(2);
    await tick(0);
    expect(String(fetchMock.mock.calls[1][0])).toContain('&page=2&page_size=10');

    queueResponses(ok(paged([rosterItem()], { page: 1, page_size: 20, total: 25, total_pages: 2 })));
    handle.setPageSize(20);
    await tick(0);
    expect(String(fetchMock.mock.calls[2][0])).toContain('&page=1&page_size=20');
    expect(handle.pagination.value.page).toBe(1);
    expect(handle.pagination.value.page_size).toBe(20);
  });

  it('越界页（数据缩水后 page > total_pages）⇒ 夹回末页并自动续取那一页', async () => {
    queueResponses(ok(paged([rosterItem()], { page: 1, page_size: 10, total: 25, total_pages: 3 })));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    queueResponses(ok(paged([rosterItem()], { page: 3, page_size: 10, total: 25, total_pages: 3 })));
    handle.setPage(3);
    await tick(0);
    expect(String(fetchMock.mock.calls[1][0])).toContain('&page=3');

    // 第 3 页回来时名单缩水成 1 页：请求的是 page=3，服务端回 page=3 / total_pages=1 ⇒ 夹回 1 再拉一发。
    queueResponses(
      ok(paged([] as unknown[], { page: 3, page_size: 10, total: 4, total_pages: 1 })),
      ok(paged([rosterItem()], { page: 1, page_size: 10, total: 4, total_pages: 1 })),
    );
    await tick(DELEGATE_POLL_MS);
    await tick(0);
    expect(handle.pagination.value.page).toBe(1);
    const last = String(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0]);
    expect(last).toContain('&page=1&page_size=10');
  });

  it('响应缺 pagination 键（旧后端）⇒ 按本轮请求值与条数兜底，不把 total_pages 当 0', async () => {
    queueResponses(ok(rosterBody(rosterItem(), rosterItem({ childRunId: 'sub-bbbb' }))));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(handle.pagination.value).toEqual({ page: 1, page_size: 10, total: 2, total_pages: 1 });
  });

  it('换 run ⇒ 页码归 1（上一个 run 的分页元数据不残留）', async () => {
    queueResponses(ok(paged([rosterItem()], { page: 1, page_size: 10, total: 25, total_pages: 3 })));
    const { handle, activeRunId, cards } = setup({ cards: [delegateCard()] });
    await tick(0);
    queueResponses(ok(paged([rosterItem()], { page: 2, page_size: 10, total: 25, total_pages: 3 })));
    handle.setPage(2);
    await tick(0);
    expect(handle.pagination.value.page).toBe(2);

    // 新 run 自己有一张 delegate 卡（触发判据看卡上的 runId），换 run 后页码归 1。
    queueResponses(ok(paged([rosterItem()], { page: 1, page_size: 10, total: 3, total_pages: 1 })));
    cards.value = [delegateCard({ runId: 'run-2' })];
    activeRunId.value = 'run-2';
    await tick(0);
    expect(handle.page.value).toBe(1);
    // 触发判据在换 run 前后都是 true ⇒ 轮询开关不重开；下一拍（interval）发的就是新 run 的第 1 页。
    await tick(DELEGATE_POLL_MS);
    const lastUrl = String(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0]);
    expect(lastUrl).toContain('runId=run-2');
    expect(lastUrl).toContain('&page=1&page_size=10');
  });

  it('delegateRosterUrl 带 paging 时追加 page / page_size（不给时与旧口径逐字相同）', () => {
    expect(delegateRosterUrl('s/1', 'r 2')).toBe('/api/sessions/s%2F1/delegates?runId=r%202&activity=1');
    expect(delegateRosterUrl('s/1', 'r 2', { page: 3, pageSize: 20 }))
      .toBe('/api/sessions/s%2F1/delegates?runId=r%202&activity=1&page=3&page_size=20');
    expect(delegateRosterUrl('s1', 'r1', { page: 0, pageSize: -5 }))
      .toBe('/api/sessions/s1/delegates?runId=r1&activity=1&page=1&page_size=10');
  });

  it('live_count 是全名册聚合：第 1 页全终态但 live_count=2 ⇒ liveCount=2、徽标在、不停轮询（MAJOR ①）', async () => {
    queueResponses(ok({
      items: [rosterItem({ childRunId: 'sub-done-aaaa', state: 'completed' })],
      skipped: 0,
      pagination: { page: 1, page_size: 10, total: 12, total_pages: 2 },
      live_count: 2,
    }));
    // 卡已回结果但子还活着（背景子形态）⇒ 触发轮询、也不因 pending 卡而赖着不停。
    const { handle } = setup({
      cards: [delegateCard({
        ok: true,
        resultPreview: JSON.stringify({ ok: true, runId: 'sub-done-aaaa', state: 'running', action: 'dispatch' }),
      })],
    });
    await tick(0);
    expect(handle.items.value.every((i) => i.state === 'completed')).toBe(true);
    expect(handle.liveCount.value, '只数当前页 ⇒ 0 ⇒ 这里红').toBe(2);
    expect(handle.hasLive.value).toBe(true);
    expect(handle.shouldPoll.value, '全名册还有活态 ⇒ 不停轮询').toBe(true);

    await tick(DELEGATE_POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('live_count=0 且本页全终态 ⇒ allChildrenTerminal ⇒ 停轮询（不再拿「页数≤1」兜底）', async () => {
    queueResponses(ok({
      items: [rosterItem({ childRunId: 'sub-done-aaaa', state: 'completed' })],
      skipped: 0,
      pagination: { page: 1, page_size: 10, total: 12, total_pages: 2 },
      live_count: 0,
    }));
    const { handle } = setup({
      cards: [delegateCard({
        ok: true,
        resultPreview: JSON.stringify({ ok: true, runId: 'sub-done-aaaa', state: 'running', action: 'dispatch' }),
      })],
    });
    await tick(0);
    expect(handle.liveCount.value).toBe(0);
    expect(handle.shouldPoll.value).toBe(false);
    await tick(DELEGATE_POLL_MS * 3);
    expect(fetchMock, '全名册无活态 ⇒ 一发都不再多').toHaveBeenCalledTimes(1);
  });

  it('响应缺 live_count（旧后端）⇒ 回退到当前页现算，多页时仍不敢停（与修前逐条相同）', async () => {
    queueResponses(ok(paged(
      [rosterItem({ childRunId: 'sub-live-aaaa' })],
      { page: 1, page_size: 10, total: 12, total_pages: 2 },
    )));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(handle.liveCount.value).toBe(1);
    // `allChildrenTerminal` 在回退口径下仍是「多页不敢停」
    expect(handle.shouldPoll.value).toBe(true);

    // 单页 + 全终态 + 快键没有聚合值 ⇒ 仍按当前页现算（0）⇒ 停
    queueResponses(ok(rosterBody(rosterItem({ state: 'completed' }))));
    const done = setup({
      cards: [delegateCard({
        ok: true,
        resultPreview: JSON.stringify({ ok: true, runId: 'sub-aaaa', state: 'running', action: 'dispatch' }),
      })],
    });
    await tick(0);
    expect(done.handle.liveCount.value).toBe(0);
    expect(done.handle.shouldPoll.value).toBe(false);
  });

  it('在途期间 setPage：旧页响应晚到被丢弃，且落定后立刻补发新页（MINOR③）', async () => {
    const resolvers: Array<(body: unknown) => void> = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => {
      resolvers.push((body) => resolve(ok(body)));
    }));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(handle.loading.value).toBe(true);

    // 在途时切到第 2 页：单飞 ⇒ 旧请求落定前不发新请求，但记下「落定后补发」
    handle.setPage(2);
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(handle.page.value).toBe(2);

    // 旧页（page=1）的响应晚到：必须被丢弃（否则把用户刚翻到的页盖回去）
    resolvers[0](paged([rosterItem({ childRunId: 'sub-page1-aaaa' })],
      { page: 1, page_size: 10, total: 12, total_pages: 2 }));
    await tick(0);
    expect(handle.items.value, '旧页响应被丢弃，不覆盖 items').toEqual([]);
    expect(fetchMock, '落定后立刻补发当前页').toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain('&page=2&page_size=10');

    resolvers[1](paged([rosterItem({ childRunId: 'sub-page2-bbbb' })],
      { page: 2, page_size: 10, total: 12, total_pages: 2 }));
    await tick(0);
    expect(handle.items.value.map((i) => i.childRunId)).toEqual(['sub-page2-bbbb']);
    expect(handle.pagination.value.page).toBe(2);
    expect(handle.loading.value).toBe(false);
  });

  it('在途期间 setPageSize：同样丢弃旧响应并补发（页码归 1）（MINOR③）', async () => {
    const resolvers: Array<(body: unknown) => void> = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => {
      resolvers.push((body) => resolve(ok(body)));
    }));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    handle.setPageSize(20);
    await tick(0);
    expect(fetchMock, '单飞：旧请求落定前不发').toHaveBeenCalledTimes(1);

    resolvers[0](paged([rosterItem({ childRunId: 'sub-page1-aaaa' })],
      { page: 1, page_size: 10, total: 12, total_pages: 2 }));
    await tick(0);
    expect(handle.items.value, '旧条数的响应被丢弃').toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain('&page=1&page_size=20');

    resolvers[1](paged([rosterItem({ childRunId: 'sub-page2-bbbb' })],
      { page: 1, page_size: 20, total: 12, total_pages: 1 }));
    await tick(0);
    expect(handle.pagination.value.page_size).toBe(20);
    expect(handle.loading.value).toBe(false);
  });

  it('loading：请求在途 true、落定（含失败）`false`（页码条的 `loading` 源）', async () => {
    queueResponses(ok(paged([rosterItem()], { page: 1, page_size: 10, total: 12, total_pages: 2 })), fail(500));
    const { handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(handle.loading.value, '首屏落定后回 false').toBe(false);

    await tick(DELEGATE_POLL_MS);
    expect(handle.loading.value, '失败也回 false（不许卡在转圈）').toBe(false);
  });
});

// ---------------------------------------------------------------------------
// issue #1302 G1 / G2（评审 cp-2612270002）：父空闲时的「一次性拉取」曾被**提前消耗**。
// `poll()` 有若干提前 return（单飞 `inFlight` / 标签页隐藏 / 无会话）与故障路径，而上一版是
// 「先标记已拉，再 fire-and-forget」⇒ 那一发可能根本没发出去，机会却已被吃掉 ⇒ 徽标/停子入口
// 又不可达。这两组用例专门钉：**只有真的采纳了响应才算拉过**，以及换会话回来要能重挂待办。
// ---------------------------------------------------------------------------
describe('#1302 G1/G2：空闲补拉的待办不被提前消耗', () => {
  /** 一条 stale 行 + 真实聚合（`live_count:0` / `stale_count:1`）。 */
  function staleBody() {
    return {
      ...rosterBody(rosterItem({ childRunId: 'sub-orphan-aaaa', activity: { kind: 'none', turns: null, stale: true } })),
      live_count: 0,
      stale_count: 1,
    };
  }

  function setVisibility(state: string): void {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  }

  afterEach(() => {
    // 摘掉本用例挂在实例上的影子 getter，别污染下一个用例
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
  });

  it('G1①：父结束时旧请求仍在途 ⇒ 那一发不被吞，单飞释放后自动补发并采纳（stale 进模型）', async () => {
    // 第一发（父活跃期间的轮询）握在手上不 resolve；`activeRunId` 变空时 `stop()` 会 abort 它，
    // 但 `inFlight` 要等异步 `finally` 才清 ⇒ 空闲补拉撞上单飞守卫，正是上一版丢请求的地方。
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    fetchMock.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) { await gate; return ok(rosterBody(rosterItem())); }
      return ok(staleBody());
    });
    const { activeRunId, handle } = setup({ cards: [delegateCard()] });
    await nextTick();
    expect(fetchMock.mock.calls.length, '第一发在途').toBe(1);

    activeRunId.value = null;   // `run_end`：shouldPoll 落假 ⇒ stop() abort 在途
    await nextTick();
    expect(handle.items.value, '那一发被 abort 丢弃 ⇒ 什么都没采纳').toHaveLength(0);
    expect(handle.staleCount.value, '补发还没落地 ⇒ 聚合仍是旧的那发').toBe(0);

    release();                  // 旧请求落定（被 abort 丢弃）⇒ `finally` 挂上退避重试（H1）
    await tick(0);
    expect(fetchMock.mock.calls.length, 'H1：补发改成退避定时器 ⇒ 不再同步抢发').toBe(1);
    expect(vi.getTimerCount(), '但重试定时器必须挂着（待办没被消耗）').toBeGreaterThanOrEqual(1);
    await tick(IDLE_RETRY_MIN_MS);
    expect(fetchMock.mock.calls.length, '退避到点自动补发那一发').toBe(2);
    expect(handle.staleCount.value, 'F1 的聚合口径真的生效了').toBe(1);
    expect(handle.items.value[0].activity.stale).toBe(true);
    expect(handle.shouldPoll.value).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('G1②④：隐藏时父结束 ⇒ 一发都不补；恢复可见补**且只补**一次', async () => {
    setVisibility('hidden');
    let calls = 0;
    fetchMock.mockImplementation(async () => { calls += 1; return ok(staleBody()); });
    const { activeRunId, handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    expect(calls, '隐藏 ⇒ 纪律 2 拦住所有请求（连空闲那一发也不发）').toBe(0);

    activeRunId.value = null;
    await tick(0);
    expect(calls, '隐藏期间不排重试（否则就是微任务风暴）').toBe(0);

    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(0);
    expect(calls, '恢复可见是空闲那一发的正当补发时机').toBe(1);
    expect(handle.staleCount.value).toBe(1);

    document.dispatchEvent(new Event('visibilitychange'));
    await tick(DELEGATE_POLL_MS * 2);
    expect(calls, '已经采纳过 ⇒ 之后的可见性变化不再发（也不轮询）').toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('G1③：空闲那一发 5xx ⇒ 不记成已拉，随后自动重试并采纳', async () => {
    let calls = 0;
    fetchMock.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return ok(rosterBody(rosterItem())); // 父活跃期间的轮询：成功
      if (calls === 2) return fail(500);                     // 空闲补拉的第一次：故障
      return ok(staleBody());                                // 重试：成功
    });
    const { activeRunId, handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    activeRunId.value = null;
    await tick(IDLE_RETRY_MIN_MS);   // 失败 ⇒ 退避到点自动重试（H1）
    expect(calls, '失败不能把机会吃掉 ⇒ 自动补第二发').toBeGreaterThanOrEqual(3);
    expect(handle.staleCount.value, '重试成功后才记成已拉').toBe(1);
    const at = calls;
    await tick(DELEGATE_POLL_MS * 3);
    expect(calls, '已采纳 ⇒ 不再多发（空闲态不留隐形轮询）').toBe(at);
  });

  it('H1①：连续失败远超旧预算 8 后服务恢复 ⇒ 仍自动补发并采纳（不设永久放弃）', async () => {
    // 第 1 发（父活跃期间的轮询）成功；之后连续 10 发 5xx（> 旧版的 8 次预算）；第 12 发起服务恢复。
    let calls = 0;
    fetchMock.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return ok(rosterBody(rosterItem()));
      return calls <= 11 ? fail(500) : ok(staleBody());
    });
    const { activeRunId, handle } = setup({ cards: [delegateCard()] });
    await tick(0);
    activeRunId.value = null;
    // 父空闲 ⇒ 没有轮询 timer，重试是入口的唯一驱动：推进到退避爬到 30s 一级并跑够多级
    //（1+2+4+8+16+30×n：要爬到第 11 次重试累计约 211s，所以这里给 300s 的时间预算）
    for (let i = 0; i < 10; i += 1) await tick(IDLE_RETRY_MAX_MS);
    expect(calls, '预算耗尽后还在试（撤掉「无永久放弃」这条就红）').toBeGreaterThanOrEqual(12);
    expect(handle.staleCount.value, '服务恢复后 stale 入口自己回来了').toBe(1);
    expect(handle.items.value).toHaveLength(1);
    expect(vi.getTimerCount(), '采纳到之后不再留任何定时器').toBe(0);
  });

  it('H1②：空闲重试按 1s→2s→4s→…封顶 30s 退避（不是同频轰炸）', async () => {
    const stamps: number[] = [];
    fetchMock.mockImplementation(async () => { stamps.push(Date.now()); return fail(500); });
    setup({ activeRunId: null, cards: [delegateCard()] });   // 一开始就空闲（刷新页面那条路径）
    await tick(IDLE_RETRY_MAX_MS * 3);
    const deltas = stamps.slice(1).map((t, i) => t - (stamps as number[])[i]);
    expect(deltas.slice(0, 5), '逐级翻倍').toEqual([1000, 2000, 4000, 8000, 16000]);
    expect(deltas[5], '翻倍到封顶后就停在 30s').toBe(IDLE_RETRY_MAX_MS);
    expect(stamps.length).toBeGreaterThanOrEqual(7);
  });

  it('H1③：空闲重试定时器不泄漏——`reset()`（换会话）与作用域销毁都会拆掉它', async () => {
    fetchMock.mockImplementation(async () => fail(500));
    const { sessionId, activeRunId, cards, scope } = setup({ cards: [delegateCard()] });
    await tick(0);
    activeRunId.value = null;
    await tick(0);
    expect(vi.getTimerCount(), '失败后挂着退避重试').toBeGreaterThanOrEqual(1);

    sessionId.value = 'sess-2';
    cards.value = [];        // `openSession` 会重建流水（同上面那条换会话用例）
    await tick(0);
    expect(vi.getTimerCount(), 'reset() 必须拆掉旧会话的退避重试').toBe(0);

    sessionId.value = SESSION;
    cards.value = [delegateCard()];
    await tick(0);
    expect(vi.getTimerCount(), '切回来重新挂上重试').toBeGreaterThanOrEqual(1);

    scope.stop();            // 作用域销毁（`onScopeDispose` → `stop()`）
    await tick(0);
    expect(vi.getTimerCount(), '卸载不留定时器').toBe(0);
  });

  it('G2：空闲 run 拉过 ⇒ 切到别的会话 ⇒ 切回来必须重发一次并恢复 stale 入口', async () => {
    let calls = 0;
    fetchMock.mockImplementation(async () => { calls += 1; return ok(staleBody()); });
    const { sessionId, cards, handle } = setup({
      activeRunId: null,          // 一开始就是「父已终态」这条到达路径（刷新页面）
      cards: [delegateCard()],
    });
    await tick(0);
    expect(calls, '空闲但有名册可读 ⇒ 恰好一发').toBe(1);
    expect(handle.staleCount.value).toBe(1);

    sessionId.value = 'sess-2';
    cards.value = [];             // `openSession` 会重建流水（见上面那条换会话用例的说明）
    await tick(0);
    expect(handle.items.value, '换会话必须清账').toEqual([]);

    // 切回来：同一个空闲 run（历史回放重建出那张未决卡），名册空着 ⇒ 必须重新挂待办
    sessionId.value = SESSION;
    cards.value = [delegateCard()];
    await tick(0);
    expect(calls, 'G2：reset 也要清空闲补拉的记账，否则这一路永不重拉').toBe(2);
    expect(handle.items.value).toHaveLength(1);
    expect(handle.staleCount.value, '徽标/停子入口恢复了').toBe(1);
  });
});
