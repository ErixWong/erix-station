// 会话浏览 composable（issue #94，架构评审裁决瘦身版）：SessionPickerModal 的数据层，与组件解耦便于单测。
// 语义：
//   · 首屏 / 条件变更（scope/cwd）→ 拉第一页（limit=100，后端上限），游标归零；
//   · issue #1213 分页切片 3：接上后端已有的 `next_cursor`（用户面 `GET /api/sessions` 仍是 cursor 式，
//     不改后端形状）——`loadMore()` 带 `cursor=<next_cursor>` 取下一批并**追加**；
//   · 请求序号防竞态：条件变更 / 卸载后到达的迟到响应（含「加载更多」的）一律丢弃；
//   · 宏会话过滤（issue #1043）逐页生效；
//   · 失败保留旧列表 + 重试：首屏失败重拉第一页，续页失败重发同一个游标。
import { computed, onScopeDispose, ref, watch, type Ref } from 'vue';
import { api, ApiError } from '../api';

/** 列表项（GET /api/sessions items 子集；title/cwd/active_run_id 供结果行渲染）。 */
export interface PickerSession {
  id: string;
  title?: string | null;
  cwd?: string | null;
  updated_at?: string;
  active_run_id?: string | null;
  origin?: string | null;
}

/** 单次请求的条数（后端 listSessions 上限 100）。 */
const BROWSE_LIMIT = 100;

export interface UseSessionBrowserOptions {
  /** 当前范围（modal 内 segmented 恒可改 → 传 Ref）。 */
  scope: Ref<'cwd' | 'all'>;
  /** scope='cwd' 时的目录绑定（相对形式 ~/projects/<name>）。 */
  cwd: Ref<string | null>;
}

export function useSessionBrowser(opts: UseSessionBrowserOptions) {
  const items = ref<PickerSession[]>([]);
  const loading = ref(false);
  /** 「加载更多」专用 loading（与首屏 loading 分开：首屏 loading 会让整张列表变成加载态）。 */
  const loadingMore = ref(false);
  const error = ref<string | null>(null);
  /** 后端给的下一页游标（`next_cursor`）；`null` = 没有更多了。 */
  const nextCursor = ref<string | null>(null);
  /** 上一次失败发生在哪一步（retry 据此决定重拉第一页还是重发同一个游标）。 */
  let lastFailed: 'first' | 'more' | null = null;

  let reqSeq = 0; // 请求序号守卫：迟到响应不得覆盖新条件的列表

  async function loadPage(cursor: string | null, append: boolean): Promise<void> {
    const mySeq = ++reqSeq;
    if (append) {
      loadingMore.value = true;
    } else {
      loading.value = true;
      loadingMore.value = false; // 重载接管：旧的续页请求作废（序号已撞开）
    }
    try {
      const p = new URLSearchParams();
      p.set('limit', String(BROWSE_LIMIT));
      if (opts.scope.value === 'cwd' && opts.cwd.value) p.set('cwd', opts.cwd.value);
      if (cursor) p.set('cursor', cursor);
      const data = await api<{ items?: PickerSession[]; next_cursor?: string | null }>(
        `/api/sessions?${p.toString()}`,
      );
      if (mySeq !== reqSeq) return; // 旧请求：丢弃（竞态防护）
      error.value = null;
      lastFailed = null;
      // issue #1043：用户面不再展示宏会话（侧栏「自动化」分组已撤），但后端 `/api/sessions`
      // 仍会返回它们；过滤放在数据层 ⇒ SessionPickerModal 的两个入口（侧栏 🔍、Ctrl/⌘+K）一次覆盖。
      const rows = (data.items ?? []).filter((x) => !String(x.origin ?? '').startsWith('macro:'));
      items.value = append ? [...items.value, ...rows] : rows;
      nextCursor.value = typeof data.next_cursor === 'string' && data.next_cursor !== ''
        ? data.next_cursor : null;
    } catch (e) {
      if (mySeq !== reqSeq) return;
      error.value = e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e);
      lastFailed = append ? 'more' : 'first';
      // 失败保留旧列表：重试走 retry()。
    } finally {
      if (mySeq === reqSeq) {
        loading.value = false;
        loadingMore.value = false;
      }
    }
  }

  /** 条件变更：游标归零 + 立即重新拉第一页。 */
  function reload(): void {
    error.value = null;
    lastFailed = null;
    nextCursor.value = null;
    void loadPage(null, false);
  }

  /** 取下一批（带后端给的 `next_cursor` 追加）。没有更多 / 正在加载时是空操作。 */
  function loadMore(): void {
    if (loading.value || loadingMore.value) return;
    if (nextCursor.value === null) return;
    void loadPage(nextCursor.value, true);
  }

  watch([opts.scope, opts.cwd], reload);
  void loadPage(null, false); // 首屏立即拉取

  /** 三态之「无结果」（非加载、非失败、空列表）。 */
  const empty = computed(() => !loading.value && !error.value && items.value.length === 0);

  /** 还有没有下一批（有游标）。 */
  const hasMore = computed(() => nextCursor.value !== null);

  /** 失败重试：首屏失败重拉第一页；续页失败重发同一个游标。 */
  function retry(): void {
    if (loading.value || loadingMore.value) return;
    if (lastFailed === 'more' && nextCursor.value !== null) {
      void loadPage(nextCursor.value, true);
      return;
    }
    void loadPage(null, false);
  }

  onScopeDispose(() => {
    reqSeq++; // 组件卸载：迟到响应作废
  });

  return { items, loading, loadingMore, error, empty, hasMore, loadMore, retry };
}
