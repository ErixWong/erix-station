// AdminRolesView 单测（issue #1237 切片 4）。装配照 `AdminMacrosView.spec.ts` / `AdminUploadView.spec.ts`：
// 直接挂视图 + 真实 i18n 单例 + 每例一个新 pinia + 按 URL/方法分派的 fetch 桩。
// 红线：**不用 w.emitted()**，全部经 DOM 与请求体断言。
//
// 覆盖：列表字段（含 is_admin 标记 / user_count / mcp_grant_count）、新建与编辑的请求体、
// 删除前的二次确认、以及三种 409（role_name_conflict / role_in_use / last_admin）的**可读文案**。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import AdminRolesView from './AdminRolesView.vue';
import { i18n, setLocale } from '../i18n';

const ROLES = '/api/admin/roles';

interface Recorded { url: string; method: string; body: unknown }
type Handler = (c: Recorded) => Response | undefined;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
function apiError(status: number, code: string, message: string, details?: Record<string, unknown>): Response {
  return json(status, { error: { code, message, retryable: false, ...(details ? { details } : {}) } });
}
function stubFetch(handler: Handler): Recorded[] {
  const calls: Recorded[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const raw = typeof init?.body === 'string' ? init.body : null;
    const rec: Recorded = { url, method, body: raw === null ? null : JSON.parse(raw) };
    calls.push(rec);
    const res = handler(rec);
    if (!res) throw new Error(`fetch 桩没处理 ${method} ${url}`);
    return res;
  }));
  return calls;
}

function role(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'role-fde', name: 'fde', display_name: 'FDE', description: '一线工程师', is_admin: false,
    user_count: 3, mcp_grant_count: 1, created_at: '2026-12-01T00:00:00.000Z', updated_at: null, ...over,
  };
}

const LIST: Record<string, unknown>[] = [
  role({ id: 'role-admin', name: 'admin', display_name: '管理员', description: '全权', is_admin: true, user_count: 1, mcp_grant_count: 2 }),
  role(),
];

async function mountView(handler: Handler): Promise<{ wrapper: VueWrapper; calls: Recorded[] }> {
  const calls = stubFetch(handler);
  const wrapper = mount(AdminRolesView, { global: { plugins: [i18n] } });
  await flushPromises();
  return { wrapper, calls };
}

const listHandler = (over: Partial<Record<string, (c: Recorded) => Response>> = {}): Handler => (c) => {
  const key = `${c.method} ${c.url}`;
  const custom = over[key];
  if (custom) return custom(c);
  if (c.url === ROLES && c.method === 'GET') return json(200, { items: LIST });
  return undefined;
};

const textOf = (w: VueWrapper, testId: string): string => w.get(`[data-test="${testId}"]`).text();

beforeEach(() => {
  setLocale('zh-CN');
  setActivePinia(createPinia());
});
afterEach(() => vi.unstubAllGlobals());

describe('① 列表渲染', () => {
  it('把 name / display_name / description / is_admin / user_count / mcp_grant_count 照实渲染', async () => {
    const { wrapper } = await mountView(listHandler());
    const rows = wrapper.findAll('[data-test="role-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].get('[data-test="role-name"]').text()).toBe('admin');
    expect(rows[0].get('[data-test="role-display-name"]').text()).toBe('管理员');
    expect(rows[0].get('[data-test="role-description"]').text()).toBe('全权');
    expect(rows[0].get('[data-test="role-is-admin"]').text()).toBe('是');
    expect(rows[0].get('[data-test="role-user-count"]').text()).toBe('1');
    expect(rows[0].get('[data-test="role-grant-count"]').text()).toBe('2');
    expect(rows[1].get('[data-test="role-is-admin"]').text()).toBe('否');
    expect(rows[1].get('[data-test="role-user-count"]').text()).toBe('3');
    expect(rows[1].get('[data-test="role-grant-count"]').text()).toBe('1');
    // 「一人一角色」的说明常驻（指派在用户管理页）
    expect(textOf(wrapper, 'roles-hint')).toContain('一人一角色');
  });

  it('缺 user_count / mcp_grant_count 时显示破折号，不拿 0 冒充', async () => {
    const { wrapper } = await mountView(listHandler({
      [`GET ${ROLES}`]: () => json(200, { items: [{ ...role(), user_count: undefined, mcp_grant_count: undefined }] }),
    }));
    expect(textOf(wrapper, 'role-user-count')).toBe('—');
    expect(textOf(wrapper, 'role-grant-count')).toBe('—');
  });

  it('拉列表失败 ⇒ 错误条可见', async () => {
    const { wrapper } = await mountView(listHandler({
      [`GET ${ROLES}`]: () => apiError(500, 'internal', '数据库不可用'),
    }));
    expect(textOf(wrapper, 'roles-error')).toContain('数据库不可用');
  });
});

describe('② 新建 / 编辑', () => {
  it('新建：提交体逐字一致，成功后关窗并重拉列表', async () => {
    const { wrapper, calls } = await mountView(listHandler({
      [`POST ${ROLES}`]: () => json(201, { role: role({ id: 'role-ops', name: 'ops', display_name: '运维' }) }),
    }));
    await wrapper.get('[data-test="roles-create-open"]').trigger('click');
    await wrapper.get('[data-test="role-form-name"]').setValue('ops');
    await wrapper.get('[data-test="role-form-display-name"]').setValue('运维');
    await wrapper.get('[data-test="role-form-description"]').setValue('值班');
    await wrapper.get('[data-test="role-form-is-admin"]').setValue(true);
    await wrapper.get('[data-test="role-form-submit"]').trigger('click');
    await flushPromises();

    const post = calls.find((c) => c.method === 'POST' && c.url === ROLES)!;
    expect(post.body).toEqual({ name: 'ops', display_name: '运维', description: '值班', is_admin: true });
    expect(wrapper.find('[data-test="role-form"]').exists()).toBe(false);
    // POST 成功后重拉一次列表（store 的 createRole 就这么做）
    expect(calls.filter((c) => c.method === 'GET' && c.url === ROLES).length).toBeGreaterThanOrEqual(2);
  });

  it('新建冲突（409 role_name_conflict）⇒ 表单里给可读文案，不关窗', async () => {
    const { wrapper } = await mountView(listHandler({
      [`POST ${ROLES}`]: () => apiError(409, 'role_name_conflict', '角色名已存在'),
    }));
    await wrapper.get('[data-test="roles-create-open"]').trigger('click');
    await wrapper.get('[data-test="role-form-name"]').setValue('fde');
    await wrapper.get('[data-test="role-form-display-name"]').setValue('FDE 2');
    await wrapper.get('[data-test="role-form-submit"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="role-form"]').exists()).toBe(true);
    expect(textOf(wrapper, 'role-form-error')).toContain('角色名已被占用');
  });

  it('编辑：预填行内字段，提交 PUT /api/admin/roles/:id', async () => {
    const { wrapper, calls } = await mountView(listHandler({
      [`PUT ${ROLES}/role-fde`]: () => json(200, { role: role({ display_name: 'FDE 新' }) }),
    }));
    await wrapper.get('[data-test="role-edit-role-fde"]').trigger('click');
    expect((wrapper.get('[data-test="role-form-name"]').element as HTMLInputElement).value).toBe('fde');
    expect((wrapper.get('[data-test="role-form-display-name"]').element as HTMLInputElement).value).toBe('FDE');
    expect((wrapper.get('[data-test="role-form-description"]').element as HTMLTextAreaElement).value).toBe('一线工程师');
    expect((wrapper.get('[data-test="role-form-is-admin"]').element as HTMLInputElement).checked).toBe(false);

    await wrapper.get('[data-test="role-form-display-name"]').setValue('FDE 新');
    await wrapper.get('[data-test="role-form-submit"]').trigger('click');
    await flushPromises();

    const put = calls.find((c) => c.method === 'PUT' && c.url === `${ROLES}/role-fde`)!;
    expect(put.body).toEqual({ name: 'fde', display_name: 'FDE 新', description: '一线工程师', is_admin: false });
    expect(wrapper.find('[data-test="role-form"]').exists()).toBe(false);
  });

  it('取消关窗且零写请求', async () => {
    const { wrapper, calls } = await mountView(listHandler());
    await wrapper.get('[data-test="roles-create-open"]').trigger('click');
    await wrapper.get('[data-test="role-form-cancel"]').trigger('click');
    expect(wrapper.find('[data-test="role-form"]').exists()).toBe(false);
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
  });
});

describe('③ 删除与 409 的可读文案', () => {
  it('删除先确认再 DELETE（点确认前零写请求）', async () => {
    const { wrapper, calls } = await mountView(listHandler({
      [`DELETE ${ROLES}/role-fde`]: () => json(200, { id: 'role-fde', deleted: true }),
    }));
    await wrapper.get('[data-test="role-delete-role-fde"]').trigger('click');
    expect(wrapper.find('[data-test="role-delete-confirm-role-fde"]').exists()).toBe(true);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);

    await wrapper.get('[data-test="role-delete-confirm-yes-role-fde"]').trigger('click');
    await flushPromises();
    expect(calls.filter((c) => c.method === 'DELETE' && c.url === `${ROLES}/role-fde`)).toHaveLength(1);
    expect(wrapper.find('[data-test="role-delete-confirm-role-fde"]').exists()).toBe(false);
  });

  it('409 role_in_use ⇒ 错误条里的人话带上占用用户数', async () => {
    const { wrapper } = await mountView(listHandler({
      [`DELETE ${ROLES}/role-fde`]: () => apiError(409, 'role_in_use', 'role 仍被用户使用', { user_count: 4 }),
    }));
    await wrapper.get('[data-test="role-delete-role-fde"]').trigger('click');
    await wrapper.get('[data-test="role-delete-confirm-yes-role-fde"]').trigger('click');
    await flushPromises();
    const err = textOf(wrapper, 'roles-error');
    expect(err).toContain('4');
    expect(err).toContain('用户属于这个角色');
  });

  it('409 last_admin ⇒ 错误条里说清「不能没有活跃管理员」', async () => {
    const { wrapper } = await mountView(listHandler({
      [`DELETE ${ROLES}/role-admin`]: () => apiError(409, 'last_admin', '最后一个管理员角色'),
    }));
    await wrapper.get('[data-test="role-delete-role-admin"]').trigger('click');
    await wrapper.get('[data-test="role-delete-confirm-yes-role-admin"]').trigger('click');
    await flushPromises();
    expect(textOf(wrapper, 'roles-error')).toContain('活跃管理员');
  });

  it('未知错误码 ⇒ 回落「admin.errorPrefix + 服务端 message」（不吞原文）', async () => {
    const { wrapper } = await mountView(listHandler({
      [`DELETE ${ROLES}/role-fde`]: () => apiError(500, 'internal', '写库失败'),
    }));
    await wrapper.get('[data-test="role-delete-role-fde"]').trigger('click');
    await wrapper.get('[data-test="role-delete-confirm-yes-role-fde"]').trigger('click');
    await flushPromises();
    expect(textOf(wrapper, 'roles-error')).toContain('写库失败');
  });
});
