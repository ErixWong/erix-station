// issue #1213 第一片：管理台工位内容 store 的 FDE 下拉数据源改走 `GET /api/admin/fdes`。
// 判据：
//   • 请求的是 `/api/admin/fdes`（**不再**是分页的 `/api/admin/users`）；
//   • 只保留 `fde_name` 非空的用户，字段只取 `{ fde_name, login }`；
//   • 失败时写 error、usersLoaded 保持 false（不假装加载过）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useAdminSeatContentStore } from './adminSeatContent';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(handler: (url: string) => Response): string[] {
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    return handler(url);
  }));
  return urls;
}

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('adminSeatContent.loadUsers（GET /api/admin/fdes，issue #1213 第一片）', () => {
  it('打的是 /api/admin/fdes（最小读面），不是分页的 /api/admin/users', async () => {
    const urls = stubFetch(() => jsonResponse(200, {
      items: [
        { fde_name: 'alpha', login: 'alice' },
        { fde_name: null, login: 'nobody' },
        { fde_name: '', login: 'empty' },
        { fde_name: 'beta', login: 'bob' },
      ],
    }));
    const store = useAdminSeatContentStore();

    const err = await store.loadUsers();

    expect(err).toBeNull();
    expect(urls).toEqual(['/api/admin/fdes']);
    expect(store.fdeOptions).toEqual([
      { fde_name: 'alpha', login: 'alice' },
      { fde_name: 'beta', login: 'bob' },
    ]);
    expect(store.usersLoaded).toBe(true);
    expect(store.loading).toBe(false);
  });

  it('缺 login / 整份 items 缺位都不炸（旧后端形状兜底）', async () => {
    stubFetch(() => jsonResponse(200, { items: [{ fde_name: 'alpha' }] }));
    const store = useAdminSeatContentStore();
    await store.loadUsers();
    expect(store.fdeOptions).toEqual([{ fde_name: 'alpha', login: '' }]);

    stubFetch(() => jsonResponse(200, {}));
    await store.loadUsers();
    expect(store.fdeOptions).toEqual([]);
  });

  it('失败：返回并写入 error 原文，usersLoaded 保持 false', async () => {
    stubFetch(() => jsonResponse(403, { error: { code: 'forbidden', message: '需要管理员权限' } }));
    const store = useAdminSeatContentStore();

    const err = await store.loadUsers();

    expect(err).toBe('需要管理员权限');
    expect(store.error).toBe('需要管理员权限');
    expect(store.usersLoaded).toBe(false);
    expect(store.loading).toBe(false);
  });
});

// issue #1213 评审返修：旧后端只回 `{ dirs }`（无 `items`）⇒ 合成单页分页元数据。
describe('adminSeatContent.loadApplications（issue #1213 评审返修：旧 `{dirs}` 形状）', () => {
  it('旧形状 15 个目录 ⇒ 单页元数据（page=1 / page_size=15 / total_pages=1）', async () => {
    const dirs = Array.from({ length: 15 }, (_, i) => ({
      name: `d${i + 1}`, cwd: `~/projects/d${i + 1}`, running_count: 0, queued_count: 0,
    }));
    const urls = stubFetch(() => jsonResponse(200, { dirs }));
    const store = useAdminSeatContentStore();

    const data = await store.loadApplications('alpha-fde', { page: 1, pageSize: 10 });

    expect(urls[0]).toContain('/api/admin/fdes/alpha-fde/dirs?page=1&page_size=10');
    expect(data.items).toHaveLength(15);
    expect(data.pagination).toEqual({ page: 1, page_size: 15, total: 15, total_pages: 1 });
  });

  it('新形状（带 `items` + `pagination`）照旧原样透传，不被旧形状判定吃掉', async () => {
    stubFetch(() => jsonResponse(200, {
      items: [{ name: 'd1', cwd: '~/projects/d1', running_count: 0, queued_count: 0 }],
      pagination: { page: 1, page_size: 10, total: 12, total_pages: 2 },
    }));
    const store = useAdminSeatContentStore();

    const data = await store.loadApplications('alpha-fde', { page: 1, pageSize: 10 });

    expect(data.pagination).toEqual({ page: 1, page_size: 10, total: 12, total_pages: 2 });
  });
});

// issue #1213 切片 4：会话详情透传消息游标（`cursor` / `limit`）并原样回 `next_cursor`。
describe('adminSeatContent.loadSession（#1213 切片 4：消息游标透传）', () => {
  it('cursor / limit 进 query，响应里的 next_cursor 原样返回', async () => {
    const urls = stubFetch(() => jsonResponse(200, {
      session: { id: 's-1' }, messages: [], last_seq: 9, next_cursor: 3,
    }));
    const store = useAdminSeatContentStore();

    const detail = await store.loadSession('alpha-fde', 's-1', { cursor: 8, limit: 5 });

    expect(urls[0]).toContain('/api/admin/fdes/alpha-fde/sessions/s-1?');
    const params = new URL(urls[0]!, 'http://x').searchParams;
    expect(params.get('cursor')).toBe('8');
    expect(params.get('limit')).toBe('5');
    expect(detail.next_cursor).toBe(3);
  });

  it('未给游标 ⇒ 两个键都不出现在 URL（首屏不带 cursor）', async () => {
    const urls = stubFetch(() => jsonResponse(200, {
      session: { id: 's-1' }, messages: [], last_seq: 9, next_cursor: null,
    }));
    const store = useAdminSeatContentStore();

    const detail = await store.loadSession('alpha-fde', 's-1');

    expect(urls[0]).toBe('/api/admin/fdes/alpha-fde/sessions/s-1');
    expect(detail.next_cursor).toBe(null);
  });
});
