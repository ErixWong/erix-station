// AdminMacroRunsView 单测（issue #529，事件平台 W6）。装配照 `AdminMailView.spec.ts`：
// 直接挂视图 + 真实 i18n + 按 URL 分派的 fetch 桩。红线：**不用 w.emitted()**。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import AdminMacroRunsView from './AdminMacroRunsView.vue';
import { i18n, setLocale } from '../i18n';

interface Recorded { url: string; method: string; params: URLSearchParams }
type Handler = (c: Recorded) => Response | undefined;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(handler: Handler): Recorded[] {
  const calls: Recorded[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const params = new URL(url, 'http://localhost').searchParams;
    const rec: Recorded = { url, method, params };
    calls.push(rec);
    const res = handler(rec);
    if (!res) throw new Error(`fetch 桩没处理 ${method} ${url}`);
    return res;
  }));
  return calls;
}

function run(id: string, templateId: string, templateName: string, status: string, verdict: string | null = null): Record<string, unknown> {
  return {
    id, startedAt: `2026-11-16T08:0${id}:00.000Z`, templateId, templateName,
    userId: 'u1', userName: 'alice', anchor: null, criterion: 'terminal',
    status, verdict, durationMs: 120, usage: null,
  };
}

// 模板表：tpl-deleted 已软删，tpl-live 正常。
const TEMPLATES = [
  { id: 'tpl-deleted', name: '旧告警', deleted_at: '2026-11-01T00:00:00.000Z' },
  { id: 'tpl-live', name: '失败告警', deleted_at: null },
];

async function mountView(): Promise<VueWrapper> {
  const w = mount(AdminMacroRunsView, { global: { plugins: [i18n] } });
  await flushPromises();
  return w;
}

/** 可手动结算的响应（测「旧请求晚于新请求落地」的竞态用）。 */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** 与 `stubFetch` 同义，但处理函数可以返回 Promise（挂住某个请求）。 */
function stubFetchAsync(handler: (c: Recorded) => Response | Promise<Response> | undefined): Recorded[] {
  const calls: Recorded[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const params = new URL(url, 'http://localhost').searchParams;
    const rec: Recorded = { url, method, params };
    calls.push(rec);
    const res = await handler(rec);
    if (!res) throw new Error(`fetch 桩没处理 ${method} ${url}`);
    return res;
  }));
  return calls;
}

const EMPTY_SUMMARY = {
  triggered: 1, done: 1, skipped: 0, failed: 0,
  byVerdict: { pass: 1, red: 0, 'no-op-claim': 0, 'needs-human': 0, unclassified: 0 }, usage: null,
};

function text(wrapper: VueWrapper, testId: string): string {
  return wrapper.get(`[data-test="${testId}"]`).text().trim();
}

beforeEach(() => setLocale('zh-CN'));
afterEach(() => vi.unstubAllGlobals());

describe('③ 百分比分母是 done 而不是 triggered', () => {
  it('done=3 / triggered=5 / pass=1 ⇒ 判决占比显示 33%（不是被 triggered 摊薄的 20%），且整块不出现 60%', async () => {
    stubFetch((c) => {
      if (c.url.startsWith('/api/admin/macro-templates')) return json(200, { items: TEMPLATES });
      if (c.url.startsWith('/api/admin/macro-runs/summary')) {
        return json(200, { triggered: 5, done: 3, skipped: 2, failed: 0,
          byVerdict: { pass: 1, red: 1, 'no-op-claim': 0, 'needs-human': 0, unclassified: 1 }, usage: null });
      }
      if (c.url.startsWith('/api/admin/macro-runs')) return json(200, { items: [], pagination: { page: 1, page_size: 10, total: 0, total_pages: 0 } });
      return undefined;
    });
    const wrapper = await mountView();

    // 1/3 = 33%（分母 done），绝不是 1/5 = 20%（分母 triggered）。
    const passLine = wrapper.get('[data-test="ratio-pass"]').text();
    expect(passLine).toContain('33%');
    expect(passLine).not.toContain('20%');
    // 也绝不把「完成率」按 triggered 摊成 60%（3/5）显示。
    expect(wrapper.get('[data-test="macro-runs-summary"]').text()).not.toContain('60%');
  });
});

describe('① 「跳过」单独成列（不并进「完成」）', () => {
  it('sum-done 只显示 done(3)、sum-skipped 单独显示 skipped(2)，互不掺和', async () => {
    stubFetch((c) => {
      if (c.url.startsWith('/api/admin/macro-templates')) return json(200, { items: TEMPLATES });
      if (c.url.startsWith('/api/admin/macro-runs/summary')) {
        return json(200, { triggered: 5, done: 3, skipped: 2, failed: 1,
          byVerdict: { pass: 3, red: 0, 'no-op-claim': 0, 'needs-human': 0, unclassified: 0 }, usage: null });
      }
      if (c.url.startsWith('/api/admin/macro-runs')) return json(200, { items: [], pagination: { page: 1, page_size: 10, total: 0, total_pages: 0 } });
      return undefined;
    });
    const wrapper = await mountView();

    expect(text(wrapper, 'sum-done')).toBe('3');
    expect(text(wrapper, 'sum-skipped')).toBe('2');
    expect(text(wrapper, 'sum-failed')).toBe('1');
    expect(text(wrapper, 'sum-triggered')).toBe('5');
    // 完成 ≠ 完成+跳过（若把跳过并进完成，sum-done 会显示 5）。
    expect(text(wrapper, 'sum-done')).not.toBe('5');
  });
});

describe('③ LEFT JOIN：软删模板显示「（已删除）」', () => {
  it('引用软删模板的行标「已删除」，引用正常模板的行不标', async () => {
    stubFetch((c) => {
      if (c.url.startsWith('/api/admin/macro-templates')) return json(200, { items: TEMPLATES });
      if (c.url.startsWith('/api/admin/macro-runs/summary')) {
        return json(200, { triggered: 2, done: 0, skipped: 0, failed: 0,
          byVerdict: { pass: 0, red: 0, 'no-op-claim': 0, 'needs-human': 0, unclassified: 0 }, usage: null });
      }
      if (c.url.startsWith('/api/admin/macro-runs')) {
        return json(200, { items: [run('1', 'tpl-deleted', '旧告警', 'done', 'pass'), run('2', 'tpl-live', '失败告警', 'done', 'red')], pagination: { page: 1, page_size: 10, total: 2, total_pages: 1 } });
      }
      return undefined;
    });
    const wrapper = await mountView();
    const rows = wrapper.findAll('[data-test="macro-run-row"]');
    expect(rows).toHaveLength(2);
    const deletedRow = rows.find((r) => r.attributes('data-template-id') === 'tpl-deleted');
    const liveRow = rows.find((r) => r.attributes('data-template-id') === 'tpl-live');
    expect(deletedRow!.get('[data-test="row-template"]').text()).toContain('已删除');
    expect(liveRow!.get('[data-test="row-template"]').text()).not.toContain('已删除');
    // 后端 admin 流水不下发 session 列 ⇒ 表里不该有「会话」列链接。
    expect(wrapper.text()).not.toContain('sessionId');
  });
});

describe('④ 页码式分页（#1213）：page/page_size 请求、翻页替换、汇总不跟页码变', () => {
  it('首屏带 page=1&page_size=10；total_pages=2 ⇒ 页码条可见，无 cursor', async () => {
    const calls = stubFetch((c) => {
      if (c.url.startsWith('/api/admin/macro-templates')) return json(200, { items: TEMPLATES });
      if (c.url.startsWith('/api/admin/macro-runs/summary')) {
        return json(200, { triggered: 3, done: 3, skipped: 0, failed: 0,
          byVerdict: { pass: 3, red: 0, 'no-op-claim': 0, 'needs-human': 0, unclassified: 0 }, usage: null });
      }
      if (c.url.startsWith('/api/admin/macro-runs?')) {
        return json(200, {
          items: [run('1', 'tpl-a', '记录一', 'done'), run('2', 'tpl-b', '记录二', 'done')],
          pagination: { page: 1, page_size: 10, total: 12, total_pages: 2 },
        });
      }
      return undefined;
    });
    const wrapper = await mountView();
    const listCall = calls.find((c) => c.url.startsWith('/api/admin/macro-runs?'));
    expect(listCall?.params.get('page')).toBe('1');
    expect(listCall?.params.get('page_size')).toBe('10');
    expect(listCall?.params.has('cursor')).toBe(false);
    expect(listCall?.params.has('limit')).toBe(false);
    expect(wrapper.findAll('[data-test="macro-run-row"]')).toHaveLength(2);
    const bar = wrapper.get('[data-test="macro-runs-pagination"]');
    expect(bar.find('[data-test="pagination-page-2"]').exists()).toBe(true);
  });

  it('点第 2 页 ⇒ 带 page=2 重拉列表（替换不追加），且不重发 summary', async () => {
    const calls = stubFetch((c) => {
      if (c.url.startsWith('/api/admin/macro-templates')) return json(200, { items: TEMPLATES });
      if (c.url.startsWith('/api/admin/macro-runs/summary')) {
        return json(200, { triggered: 3, done: 3, skipped: 0, failed: 0,
          byVerdict: { pass: 3, red: 0, 'no-op-claim': 0, 'needs-human': 0, unclassified: 0 }, usage: null });
      }
      if (c.url.startsWith('/api/admin/macro-runs?')) {
        const page = c.params.get('page');
        return json(200, {
          items: page === '2'
            ? [run('3', 'tpl-c', '记录三', 'done')]
            : [run('1', 'tpl-a', '记录一', 'done'), run('2', 'tpl-b', '记录二', 'done')],
          pagination: { page: Number(page ?? '1'), page_size: 10, total: 12, total_pages: 2 },
        });
      }
      return undefined;
    });
    const wrapper = await mountView();
    const summaryBefore = calls.filter((c) => c.url.startsWith('/api/admin/macro-runs/summary')).length;

    await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
    await flushPromises();

    const rows = wrapper.findAll('[data-test="macro-run-row"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].attributes('data-template-id')).toBe('tpl-c');
    const last = calls[calls.length - 1];
    expect(last.url.startsWith('/api/admin/macro-runs?')).toBe(true);
    expect(last.params.get('page')).toBe('2');
    expect(last.params.has('cursor')).toBe(false);
    expect(calls.filter((c) => c.url.startsWith('/api/admin/macro-runs/summary')).length)
      .toBe(summaryBefore);
  });

  it('改筛选 ⇒ 页码归 1 重拉列表与汇总', async () => {
    const calls = stubFetch((c) => {
      if (c.url.startsWith('/api/admin/macro-templates')) return json(200, { items: TEMPLATES });
      if (c.url.startsWith('/api/admin/macro-runs/summary')) {
        return json(200, { triggered: 5, done: 0, skipped: 0, failed: 0,
          byVerdict: { pass: 0, red: 0, 'no-op-claim': 0, 'needs-human': 0, unclassified: 0 }, usage: null });
      }
      if (c.url.startsWith('/api/admin/macro-runs?')) {
        const page = c.params.get('page');
        return json(200, {
          items: [run('1', 'tpl-a', '记录一', 'done')],
          pagination: { page: Number(page ?? '1'), page_size: 10, total: 12, total_pages: 2 },
        });
      }
      return undefined;
    });
    const wrapper = await mountView();
    await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
    await flushPromises();

    await wrapper.get('[data-test="filter-status"]').setValue('failed');
    await flushPromises();

    const lastList = [...calls].reverse().find((c) => c.url.startsWith('/api/admin/macro-runs?'));
    expect(lastList?.params.get('page')).toBe('1');
    expect(lastList?.params.get('status')).toBe('failed');
  });
});

describe('② 筛选后汇总跟着变', () => {
  it('改状态筛选 ⇒ 重新请求 summary 并带上新条件，DOM 汇总从 5 变 9', async () => {
    const calls = stubFetch((c) => {
      if (c.url.startsWith('/api/admin/macro-templates')) return json(200, { items: TEMPLATES });
      if (c.url.startsWith('/api/admin/macro-runs/summary')) {
        // 汇总跟着 status 变：failed ⇒ triggered=9，否则 5。
        const triggered = c.params.get('status') === 'failed' ? 9 : 5;
        return json(200, { triggered, done: 0, skipped: 0, failed: 0,
          byVerdict: { pass: 0, red: 0, 'no-op-claim': 0, 'needs-human': 0, unclassified: 0 }, usage: null });
      }
      if (c.url.startsWith('/api/admin/macro-runs')) return json(200, { items: [], pagination: { page: 1, page_size: 10, total: 0, total_pages: 0 } });
      return undefined;
    });
    const wrapper = await mountView();
    expect(text(wrapper, 'sum-triggered')).toBe('5');

    await wrapper.get('[data-test="filter-status"]').setValue('failed');
    await flushPromises();

    expect(calls.some((c) => c.url.startsWith('/api/admin/macro-runs/summary') && c.params.get('status') === 'failed')).toBe(true);
    expect(text(wrapper, 'sum-triggered')).toBe('9');
  });
});

describe('⑤ 过期请求不得污染错误与 loading（代次保护）', () => {
  it('旧筛选请求延迟 reject 晚于新请求成功 ⇒ 不显示旧错误，新结果保留', async () => {
    const stale = deferred<Response>();
    let listCalls = 0;
    stubFetchAsync((c) => {
      if (c.url.startsWith('/api/admin/macro-templates')) {
        return json(200, { items: TEMPLATES, pagination: { page: 1, page_size: 100, total: 2, total_pages: 1 } });
      }
      if (c.url.startsWith('/api/admin/macro-runs/summary')) return json(200, EMPTY_SUMMARY);
      if (c.url.startsWith('/api/admin/macro-runs?')) {
        listCalls += 1;
        if (listCalls === 1) return stale.promise; // 首次（旧筛选）请求先挂住
        return json(200, {
          items: [run('3', 'tpl-live', '失败告警', 'failed')],
          pagination: { page: 1, page_size: 10, total: 1, total_pages: 1 },
        });
      }
      return undefined;
    });
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="macro-runs-error"]').exists()).toBe(false);

    // 改筛选 ⇒ 新请求（第 2 次）成功落地。
    await wrapper.get('[data-test="filter-status"]').setValue('failed');
    await flushPromises();
    const rows = wrapper.findAll('[data-test="macro-run-row"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].attributes('data-template-id')).toBe('tpl-live');

    // 旧请求现在才 reject：不得写 error，也不得把新结果冲掉。
    stale.reject(new Error('旧筛选请求失败'));
    await flushPromises();
    expect(wrapper.find('[data-test="macro-runs-error"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('旧筛选请求失败');
    const after = wrapper.findAll('[data-test="macro-run-row"]');
    expect(after).toHaveLength(1);
    expect(after[0].attributes('data-template-id')).toBe('tpl-live');
  });

  it('旧请求 reject 不得提前清 loading（新请求还在飞时仍显示 loading）', async () => {
    const stale = deferred<Response>();
    const fresh = deferred<Response>();
    let listCalls = 0;
    stubFetchAsync((c) => {
      if (c.url.startsWith('/api/admin/macro-templates')) {
        return json(200, { items: TEMPLATES, pagination: { page: 1, page_size: 100, total: 2, total_pages: 1 } });
      }
      if (c.url.startsWith('/api/admin/macro-runs/summary')) return json(200, EMPTY_SUMMARY);
      if (c.url.startsWith('/api/admin/macro-runs?')) {
        listCalls += 1;
        return listCalls === 1 ? stale.promise : fresh.promise;
      }
      return undefined;
    });
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="macro-runs-loading"]').exists()).toBe(true);

    await wrapper.get('[data-test="filter-status"]').setValue('failed');
    await flushPromises();

    // 旧请求 reject：新请求（第 2 次）仍在飞 ⇒ loading 必须还是 true。
    stale.reject(new Error('旧请求失败'));
    await flushPromises();
    expect(wrapper.find('[data-test="macro-runs-loading"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="macro-runs-error"]').exists()).toBe(false);

    // 新请求落地后才收 loading。
    fresh.resolve(json(200, {
      items: [run('4', 'tpl-live', '失败告警', 'failed')],
      pagination: { page: 1, page_size: 10, total: 1, total_pages: 1 },
    }));
    await flushPromises();
    expect(wrapper.find('[data-test="macro-runs-loading"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="macro-run-row"]')).toHaveLength(1);
  });
});

describe('⑥ 模板表按 total_pages 翻页拉齐（不只取前 100 个）', () => {
  it('total_pages=2 ⇒ 发 page=1 与 page=2 两次请求，第二页模板进下拉与「已删除」标记集合', async () => {
    const calls = stubFetch((c) => {
      if (c.url.startsWith('/api/admin/macro-templates')) {
        const pageNo = Number(c.params.get('page') ?? '1');
        const items = pageNo === 2
          ? [{ id: 'tpl-p2', name: '第二页模板', deleted_at: '2026-11-02T00:00:00.000Z' }]
          : TEMPLATES;
        return json(200, { items, pagination: { page: pageNo, page_size: 100, total: 3, total_pages: 2 } });
      }
      if (c.url.startsWith('/api/admin/macro-runs/summary')) return json(200, EMPTY_SUMMARY);
      if (c.url.startsWith('/api/admin/macro-runs?')) {
        return json(200, {
          items: [run('5', 'tpl-p2', '第二页模板', 'done')],
          pagination: { page: 1, page_size: 10, total: 1, total_pages: 1 },
        });
      }
      return undefined;
    });
    const wrapper = await mountView();

    const tplCalls = calls.filter((c) => c.url.startsWith('/api/admin/macro-templates'));
    expect(tplCalls.map((c) => c.params.get('page'))).toEqual(['1', '2']);
    expect(tplCalls.every((c) => c.params.get('page_size') === '100')).toBe(true);
    expect(tplCalls.every((c) => c.params.get('includeDeleted') === 'true')).toBe(true);

    // 第二页模板既进了筛选下拉（模板候选），也进了「（已删除）」标记集合。
    const options = wrapper.findAll('[data-test="filter-template"] option').map((o) => o.text());
    expect(options).toContain('第二页模板');
    expect(options).toContain('失败告警');
    expect(wrapper.get('[data-test="row-template"]').text()).toContain('已删除');
  });
});
