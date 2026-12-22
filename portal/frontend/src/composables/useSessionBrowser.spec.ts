// useSessionBrowser 单测（issue #94，评审裁决瘦身版）：单次全量拉取 / 请求序号防竞态 / 三态。
// fetch 全局桩掉；effectScope 包裹以驱动 onScopeDispose。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref, type Ref } from 'vue';
import { useSessionBrowser, type PickerSession } from './useSessionBrowser';

interface Ctx {
  scope: Ref<'cwd' | 'all'>;
  cwd: Ref<string | null>;
  browser: ReturnType<typeof useSessionBrowser>;
  stop: () => void;
}

function mountBrowser(opts: { scope?: 'cwd' | 'all'; cwd?: string | null } = {}): Ctx {
  const scope = ref(opts.scope ?? 'cwd');
  const cwd = ref(opts.cwd ?? '~/projects/demo');
  const s = effectScope();
  let browser!: ReturnType<typeof useSessionBrowser>;
  s.run(() => {
    browser = useSessionBrowser({ scope, cwd });
  });
  return { scope, cwd, browser, stop: () => s.stop() };
}

const resp = (items: PickerSession[]) => page(items, null);

/** 带 `next_cursor` 的一页（issue #1213 分页切片 3：`/api/sessions` 仍是 cursor 式）。 */
const page = (items: PickerSession[], next_cursor: string | null) =>
  new Response(JSON.stringify({ items, next_cursor }), { status: 200, headers: { 'Content-Type': 'application/json' } });

/** 受控 fetch：每次调用返回的 promise 由调用方决定 resolve 时机（竞态测试用）。 */
function controlledFetch() {
  const calls: Array<{ url: string; deferred: { resolve: (r: Response) => void; reject: (e: unknown) => void } }> = [];
  const mock = vi.fn((url: string) => {
    let resolve!: (r: Response) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<Response>((res, rej) => { resolve = res; reject = rej; });
    calls.push({ url: String(url), deferred: { resolve, reject } });
    return promise;
  });
  vi.stubGlobal('fetch', mock);
  return calls;
}

async function settle() {
  await nextTick();
  for (let i = 0; i < 20; i++) await Promise.resolve(); // Response.json() 链式微任务冲刷
}

/** 取第 i 次 fetch 的请求 URL（解析后断言，避开 ~ / 空格的编码差异）。 */
function urlOf(mock: ReturnType<typeof vi.fn>, i: number): URL {
  return new URL(String(mock.mock.calls[i][0]), 'http://x');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useSessionBrowser（issue #94 评审裁决瘦身版）', () => {
  it('首屏立即加载：单次全量（limit=100 后端上限），带 cwd、无 cursor', async () => {
    const fetchMock = vi.fn(async () => resp([{ id: 's1' }]));
    vi.stubGlobal('fetch', fetchMock);
    const { browser, stop } = mountBrowser();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = urlOf(fetchMock, 0);
    expect(url.pathname).toBe('/api/sessions');
    expect(url.searchParams.get('limit')).toBe('100');
    expect(url.searchParams.get('cwd')).toBe('~/projects/demo');
    expect(url.searchParams.get('cursor')).toBeNull();
    expect(browser.items.value.map((s) => s.id)).toEqual(['s1']);
    expect(browser.loading.value).toBe(false);
    stop();
  });

  it('竞态防护：条件变更后旧请求的迟到响应被忽略（请求序号）', async () => {
    const calls = controlledFetch();
    const { scope, browser, stop } = mountBrowser();
    await settle(); // 首屏请求挂起（calls[0]）
    scope.value = 'all'; // 条件变更立即重拉
    await settle(); // 第二个请求发出（calls[1]）
    expect(calls).toHaveLength(2);
    // 先 resolve 新请求，再 resolve 旧请求：旧响应不得覆盖新列表
    calls[1].deferred.resolve(resp([{ id: 'new' }]));
    await settle();
    calls[0].deferred.resolve(resp([{ id: 'stale' }]));
    await settle();
    expect(browser.items.value.map((s) => s.id)).toEqual(['new']);
    stop();
  });

  it('条件变更：下一请求按新条件重拉全量（不带 cwd），列表替换为新结果', async () => {
    const bodies: PickerSession[][] = [[{ id: 'p1' }], [{ id: 'p2' }, { id: 'p3' }]];
    const fetchMock = vi.fn(async () => resp(bodies[fetchMock.mock.calls.length - 1] ?? []));
    vi.stubGlobal('fetch', fetchMock);
    const { scope, browser, stop } = mountBrowser();
    await settle();
    expect(browser.items.value.map((s) => s.id)).toEqual(['p1']);
    scope.value = 'all';
    await settle();
    expect(browser.items.value.map((s) => s.id)).toEqual(['p2', 'p3']); // 列表替换
    const url = urlOf(fetchMock, 1);
    expect(url.searchParams.get('cwd')).toBeNull();
    expect(url.searchParams.get('limit')).toBe('100');
    stop();
  });

  it('三态·失败：保留旧列表，retry 重新拉全量成功', async () => {
    let fail = true;
    const fetchMock = vi.fn(async () => {
      if (fail) throw new Error('网络错误');
      return resp([{ id: 'a' }, { id: 'b' }]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { browser, stop } = mountBrowser();
    await settle();
    expect(browser.error.value).toBe('网络错误');
    expect(browser.items.value).toEqual([]); // 首屏失败：旧列表为空
    expect(browser.loading.value).toBe(false);
    fail = false;
    browser.retry();
    expect(browser.loading.value).toBe(true);
    await settle();
    expect(browser.error.value).toBeNull();
    expect(browser.items.value.map((s) => s.id)).toEqual(['a', 'b']);
    stop();
  });

  it('三态·失败：非首屏失败保留旧列表', async () => {
    const bodies: PickerSession[][] = [[{ id: 'a' }]];
    const fetchMock = vi.fn(async () => {
      if (fetchMock.mock.calls.length > 1) throw new Error('网络错误');
      return resp(bodies[fetchMock.mock.calls.length - 1]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { scope, browser, stop } = mountBrowser();
    await settle();
    expect(browser.items.value.map((s) => s.id)).toEqual(['a']);
    scope.value = 'all'; // 条件变更重拉 → 失败
    await settle();
    expect(browser.error.value).toBe('网络错误');
    expect(browser.items.value.map((s) => s.id)).toEqual(['a']); // 旧列表保留
    stop();
  });

  it('三态·无结果：empty 为真（非加载、非失败、空列表）', async () => {
    const fetchMock = vi.fn(async () => resp([]));
    vi.stubGlobal('fetch', fetchMock);
    const { browser, stop } = mountBrowser();
    expect(browser.loading.value).toBe(true); // 加载中
    await settle();
    expect(browser.loading.value).toBe(false);
    expect(browser.empty.value).toBe(true);
    expect(browser.error.value).toBeNull();
    stop();
  });

  it('组件卸载：reqSeq 推进，迟到响应不再写状态', async () => {
    const calls = controlledFetch();
    const { browser, stop } = mountBrowser();
    await settle();
    expect(calls).toHaveLength(1);
    stop();
    calls[0].deferred.resolve(resp([{ id: 'late' }]));
    await settle();
    expect(browser.items.value).toEqual([]); // 卸载后迟到响应被丢弃
  });
});

// ---------------------------------------------------------------------------
// issue #1213 分页切片三：`next_cursor` 续页（loadMore / hasMore / loadingMore / retry 分支）
// ---------------------------------------------------------------------------
describe('useSessionBrowser · issue #1213 游标续页', () => {
  it('首屏带 next_cursor ⇒ hasMore 为真；loadMore() 带 cursor + limit=100 并**追加**（不是替换）', async () => {
    const pages: Array<{ items: PickerSession[]; next: string | null }> = [
      { items: [{ id: 's1' }, { id: 's2' }], next: 'cur-1' },
      { items: [{ id: 's3' }], next: null },
    ];
    let i = 0;
    const fetchMock = vi.fn(async () => {
      const p = pages[Math.min(i, pages.length - 1)];
      i += 1;
      return page(p.items, p.next);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { browser, stop } = mountBrowser();
    await settle();
    expect(browser.items.value.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(browser.hasMore.value).toBe(true);
    expect(urlOf(fetchMock, 0).searchParams.get('cursor')).toBeNull();

    browser.loadMore();
    expect(browser.loadingMore.value).toBe(true); // 续页专用 loading（不把整张列表变加载态）
    expect(browser.loading.value).toBe(false);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const more = urlOf(fetchMock, 1);
    expect(more.searchParams.get('cursor')).toBe('cur-1');
    expect(more.searchParams.get('limit')).toBe('100');
    expect(more.searchParams.get('cwd')).toBe('~/projects/demo');
    // 追加：旧两条还在，新的一条接在后面（append 改 replace 就会在这里红）。
    expect(browser.items.value.map((s) => s.id)).toEqual(['s1', 's2', 's3']);
    expect(browser.hasMore.value).toBe(false); // next_cursor=null ⇒ 到底
    stop();
  });

  it('到底（next_cursor: null）后 hasMore 为假，再调 loadMore() 不发请求', async () => {
    const fetchMock = vi.fn(async () => page([{ id: 'only' }], null));
    vi.stubGlobal('fetch', fetchMock);
    const { browser, stop } = mountBrowser();
    await settle();
    expect(browser.hasMore.value).toBe(false);
    browser.loadMore();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(browser.items.value.map((s) => s.id)).toEqual(['only']);
    stop();
  });

  it('条件（scope/cwd）变更 ⇒ 游标归零、首屏替换（不带上一轮的 cursor）', async () => {
    const pages: Array<{ items: PickerSession[]; next: string | null }> = [
      { items: [{ id: 'p1' }], next: 'cur-old' },
      { items: [{ id: 'q1' }], next: null },
    ];
    let i = 0;
    const fetchMock = vi.fn(async () => {
      const p = pages[Math.min(i, pages.length - 1)];
      i += 1;
      return page(p.items, p.next);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { scope, browser, stop } = mountBrowser();
    await settle();
    expect(browser.hasMore.value).toBe(true);

    scope.value = 'all';
    await settle();
    const url = urlOf(fetchMock, 1);
    expect(url.searchParams.get('cursor')).toBeNull(); // 游标已归零
    expect(url.searchParams.get('limit')).toBe('100');
    expect(browser.items.value.map((s) => s.id)).toEqual(['q1']); // 替换
    expect(browser.hasMore.value).toBe(false);
    stop();
  });

  it('条件变更时续页在飞 ⇒ 迟到续页响应被丢弃（请求序号）', async () => {
    const calls = controlledFetch();
    const { scope, browser, stop } = mountBrowser();
    await settle();
    calls[0].deferred.resolve(page([{ id: 's1' }], 'cur-1'));
    await settle();
    expect(browser.hasMore.value).toBe(true);

    browser.loadMore(); // calls[1] = 续页，挂起
    await settle();
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1].url, 'http://x').searchParams.get('cursor')).toBe('cur-1');

    scope.value = 'all'; // 条件变更：calls[2] 首屏
    await settle();
    expect(calls).toHaveLength(3);
    calls[2].deferred.resolve(page([{ id: 'new' }], null));
    await settle();
    expect(browser.items.value.map((s) => s.id)).toEqual(['new']);

    calls[1].deferred.resolve(page([{ id: 'stale-more' }], 'cur-2')); // 迟到的续页
    await settle();
    expect(browser.items.value.map((s) => s.id)).toEqual(['new']); // 未被追加
    expect(browser.hasMore.value).toBe(false); // 游标也未被旧响应写回
    stop();
  });

  it('续页失败 ⇒ 保留已有列表 + error 可见；retry() 重发**同一个游标**（不是重拉第一页）', async () => {
    let failMore = true;
    const fetchMock = vi.fn(async () => {
      if (fetchMock.mock.calls.length === 1) return page([{ id: 's1' }, { id: 's2' }], 'cur-1');
      if (failMore) {
        return new Response(JSON.stringify({ error: { code: 'x', message: '续页炸了' } }), {
          status: 500, headers: { 'Content-Type': 'application/json' },
        });
      }
      return page([{ id: 's3' }], null);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { browser, stop } = mountBrowser();
    await settle();
    expect(browser.hasMore.value).toBe(true);

    browser.loadMore();
    await settle();
    expect(browser.error.value).toBe('续页炸了'); // 错误可见
    expect(browser.items.value.map((s) => s.id)).toEqual(['s1', 's2']); // 旧列表保留
    expect(browser.hasMore.value).toBe(true); // 游标不变
    expect(browser.loadingMore.value).toBe(false);

    failMore = false;
    browser.retry();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const retried = urlOf(fetchMock, 2);
    expect(retried.searchParams.get('cursor')).toBe('cur-1'); // 同一个游标
    expect(retried.searchParams.get('limit')).toBe('100');
    expect(browser.error.value).toBeNull();
    expect(browser.items.value.map((s) => s.id)).toEqual(['s1', 's2', 's3']);
    stop();
  });

  it('首屏失败 ⇒ retry() 重拉第一页（不带 cursor）', async () => {
    let fail = true;
    const fetchMock = vi.fn(async () => {
      if (fail) return new Response(JSON.stringify({ error: { code: 'x', message: '首屏炸了' } }), {
        status: 500, headers: { 'Content-Type': 'application/json' },
      });
      return page([{ id: 'a' }], null);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { browser, stop } = mountBrowser();
    await settle();
    expect(browser.error.value).toBe('首屏炸了');
    expect(browser.items.value).toEqual([]);
    fail = false;
    browser.retry();
    await settle();
    const retried = urlOf(fetchMock, 1);
    expect(retried.searchParams.get('cursor')).toBeNull();
    expect(retried.searchParams.get('limit')).toBe('100');
    expect(retried.searchParams.get('cwd')).toBe('~/projects/demo');
    expect(browser.items.value.map((s) => s.id)).toEqual(['a']);
    stop();
  });
});
