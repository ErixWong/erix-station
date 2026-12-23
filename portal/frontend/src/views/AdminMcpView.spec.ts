// AdminMcpView 单测（issue #1237 切片 4）。装配照 `AdminMacrosView.spec.ts` / `AdminUploadView.spec.ts`：
// 直接挂视图 + 真实 i18n 单例 + 每例一个新 pinia + 按 URL/方法分派的 fetch 桩。
// 红线：**不用 w.emitted()**，全部经 DOM 与请求体断言。
//
// 覆盖的硬口径：
//   ① 列表把后端字段照实渲染（启用/工具数/授权数/最近连通/历史占用的人类可读化）；
//   ② 新建提交的字段与表单逐字一致（protocol/timeout_ms 是字面量、credentials 是声明数组）；
//   ③ 凭据**只写不读**：弹窗输入框 type=password、提交体是 {value}、提交后输入框清空、
//      页面任何地方都不出现那个值，列表只显示 已设置/未设置；
//   ④ 启用 409 `mcp_not_ready` 不吞：`details.reasons` 逐条翻成人话显示在错误条里；
//   ⑤ 测试连通性 / 刷新工具各自 POST 一次并把结果（ok/latencyMs/toolCount/errorCode/count）显示出来；
//   ⑥ 授权矩阵 toggle 发 `PUT /api/admin/mcp/grants`，失败**回滚**并显示错误；
//   ⑦ 调用历史：筛选参数进 query、点行才拉 `logs/:id` 并展示 request/response 原文、清理走 confirm；
//   ⑧ 详情区的启用闸提示与工具清单按后端下发的 `tools` / `credentials.has_value` 渲染。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import AdminMcpView from './AdminMcpView.vue';
import { i18n, setLocale } from '../i18n';

interface Recorded { url: string; method: string; body: unknown; params: URLSearchParams }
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
    const rec: Recorded = {
      url, method, body: raw === null ? null : JSON.parse(raw),
      params: new URL(url, 'http://localhost').searchParams,
    };
    calls.push(rec);
    const res = handler(rec);
    if (!res) throw new Error(`fetch 桩没处理 ${method} ${url}`);
    return res;
  }));
  return calls;
}

const SERVERS = '/api/admin/mcp/servers';
const GRANTS = '/api/admin/mcp/grants';
const LOGS = '/api/admin/mcp/logs';

function srv(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'srv-1', mark: 'docs', name: '文档服务', description: '读文档', url: 'https://mcp.example.com/mcp',
    protocol: 'auto', timeout_ms: 60000, enabled: false, last_check_at: null, last_check_ok: false,
    last_error_code: null, tools_cache_at: null, tool_count: 0, granted_role_count: 0, history_bytes: 2048,
    ...over,
  };
}
function cred(over: Record<string, unknown> = {}): Record<string, unknown> {
  // issue #1248：主键改为后端生成的不透明 id（这里用 'token' 便于断言，形状合法）；DTO 不再有 name。
  return { id: 'token', target: 'Authorization', required: true, description: 'PAT', has_value: false, updated_at: null, ...over };
}
function logRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'log-1', server_id: 'srv-1', server_mark: 'docs', role_id: 'role-fde', role_name: 'fde',
    user_id: 'u-1', user_login: 'alice', kind: 'call', tool: 'search', outcome: 'ok', error_code: null,
    duration_ms: 42, bytes: 512, created_at: '2026-12-20T01:02:03.000Z', ...over,
  };
}

/** 默认桩：服务器列表/详情 + 其余端点按用例给出的可选覆盖。 */
function baseHandler(over: Partial<Record<string, (c: Recorded) => Response>> = {}): Handler {
  return (c) => {
    const key = `${c.method} ${c.url.split('?')[0]}`;
    const custom = over[key];
    if (custom) return custom(c);
    if (c.url === SERVERS && c.method === 'GET') return json(200, { items: [srv()] });
    if (c.url === `${SERVERS}/srv-1` && c.method === 'GET') {
      return json(200, {
        ...srv(),
        credentials: [cred()],
        tools: [{ name: 'search', description: '检索', inputSchema: { type: 'object' } }],
      });
    }
    return undefined;
  };
}

async function mountView(handler: Handler): Promise<{ wrapper: VueWrapper; calls: Recorded[] }> {
  const calls = stubFetch(handler);
  const wrapper = mount(AdminMcpView, { global: { plugins: [i18n] } });
  await flushPromises();
  return { wrapper, calls };
}

const textOf = (w: VueWrapper, testId: string): string => w.get(`[data-test="${testId}"]`).text();

beforeEach(() => {
  setLocale('zh-CN');
  setActivePinia(createPinia());
});
afterEach(() => vi.unstubAllGlobals());

describe('① 服务器列表', () => {
  it('把后端字段照实渲染：mark/名称/启用/工具数/授权数/最近连通/历史占用', async () => {
    const { wrapper } = await mountView((c) => {
      if (c.url === SERVERS && c.method === 'GET') {
        return json(200, {
          items: [
            srv(),
            srv({
              id: 'srv-2', mark: 'kb', name: '知识库', enabled: true, tool_count: 3, granted_role_count: 2,
              last_check_at: '2026-12-01T00:00:00.000Z', last_check_ok: true, last_check_fail_placeholder: undefined,
              history_bytes: 3 * 1024 * 1024,
            }),
          ],
        });
      }
      return undefined;
    });
    const rows = wrapper.findAll('[data-test="mcp-server-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].get('[data-test="row-mark"]').text()).toBe('docs');
    expect(rows[0].get('[data-test="row-enabled"]').text()).toBe('已停用');
    expect(rows[0].get('[data-test="row-tool-count"]').text()).toBe('0');
    expect(rows[0].get('[data-test="row-last-check"]').text()).toBe('从未测试');
    expect(rows[0].get('[data-test="row-history-bytes"]').text()).toBe('2 KB');
    expect(rows[1].get('[data-test="row-enabled"]').text()).toBe('已启用');
    expect(rows[1].get('[data-test="row-tool-count"]').text()).toBe('3');
    expect(rows[1].get('[data-test="row-granted"]').text()).toBe('2');
    expect(rows[1].get('[data-test="row-history-bytes"]').text()).toBe('3 MB');
    expect(rows[1].get('[data-test="row-last-check"]').text()).toContain('通过');
  });

  it('空列表给空态，不报错', async () => {
    const { wrapper } = await mountView((c) => {
      if (c.url === SERVERS && c.method === 'GET') return json(200, { items: [] });
      return undefined;
    });
    expect(wrapper.find('[data-test="mcp-servers-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="mcp-error"]').exists()).toBe(false);
  });
});

describe('② 新建服务器表单', () => {
  it('提交体与表单逐字一致（含 protocol / timeout_ms 数字 / credentials 声明数组）', async () => {
    const { wrapper, calls } = await mountView(baseHandler({
      [`POST ${SERVERS}`]: () => json(201, {
        ...srv({ id: 'srv-new', mark: 'kb', name: '知识库' }), credentials: [], tools: [],
      }),
    }));

    await wrapper.get('[data-test="mcp-create-open"]').trigger('click');
    await wrapper.get('[data-test="form-mark"]').setValue('kb');
    await wrapper.get('[data-test="form-name"]').setValue('知识库');
    await wrapper.get('[data-test="form-description"]').setValue('查知识库');
    await wrapper.get('[data-test="form-url"]').setValue('https://kb.example.com/mcp');
    await wrapper.get('[data-test="form-protocol"]').setValue('2025-11-25');
    await wrapper.get('[data-test="form-timeout"]').setValue('30000');
    await wrapper.get('[data-test="form-add-slot"]').trigger('click');
    // issue #1248：新建表单不再有槽名输入；只填 注入头/必填/说明/凭据值。
    expect(wrapper.find('[data-test="form-slot-name-0"]').exists()).toBe(false);
    await wrapper.get('[data-test="form-slot-target-0"]').setValue('Authorization');
    await wrapper.get('[data-test="form-slot-required-0"]').setValue(true);
    await wrapper.get('[data-test="form-slot-description-0"]').setValue('PAT');
    await wrapper.get('[data-test="form-slot-value-0"]').setValue('inline-secret');
    await wrapper.get('[data-test="mcp-form-submit"]').trigger('click');
    await flushPromises();

    const post = calls.find((c) => c.method === 'POST' && c.url === SERVERS)!;
    expect(post.body).toEqual({
      mark: 'kb',
      name: '知识库',
      description: '查知识库',
      url: 'https://kb.example.com/mcp',
      protocol: '2025-11-25',
      timeout_ms: 30000,
      // 新增槽：无 id（后端生成）、非空 value 直接带上。
      credentials: [{ target: 'Authorization', required: true, description: 'PAT', value: 'inline-secret' }],
    });
    // 保存成功 ⇒ 表单关掉
    expect(wrapper.find('[data-test="mcp-form"]').exists()).toBe(false);
  });

  it('新建失败（409 mark_taken）⇒ 表单里显示可读错误，不关窗、不丢输入', async () => {
    const { wrapper } = await mountView(baseHandler({
      [`POST ${SERVERS}`]: () => apiError(409, 'mark_taken', 'mark 已被占用'),
    }));
    await wrapper.get('[data-test="mcp-create-open"]').trigger('click');
    await wrapper.get('[data-test="form-mark"]').setValue('docs');
    await wrapper.get('[data-test="mcp-form-submit"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="mcp-form"]').exists()).toBe(true);
    expect(textOf(wrapper, 'mcp-form-error')).toContain('mark 已被占用');
    expect((wrapper.get('[data-test="form-mark"]').element as HTMLInputElement).value).toBe('docs');
  });

  it('编辑表单预填详情、已有槽用 id、留空不提交 value；提交 PUT', async () => {
    const { wrapper, calls } = await mountView(baseHandler({
      [`PUT ${SERVERS}/srv-1`]: () => json(200, { ...srv({ name: '文档服务 2' }), credentials: [cred()], tools: [] }),
    }));
    await wrapper.get('[data-test="edit-srv-1"]').trigger('click');
    await flushPromises();

    expect((wrapper.get('[data-test="form-mark"]').element as HTMLInputElement).value).toBe('docs');
    expect((wrapper.get('[data-test="form-name"]').element as HTMLInputElement).value).toBe('文档服务');
    // issue #1248：编辑没有槽名输入；已有槽是卡片（data-existing=true），带 password 值输入且提示「留空表示不修改」。
    expect(wrapper.find('[data-test="form-slot-name-0"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="form-slot-row"]').attributes('data-existing')).toBe('true');
    const valueInput = wrapper.get('[data-test="form-slot-value-0"]');
    expect(valueInput.attributes('type')).toBe('password');
    expect(valueInput.attributes('placeholder')).toBe('留空表示不修改');

    await wrapper.get('[data-test="form-name"]').setValue('文档服务 2');
    await wrapper.get('[data-test="mcp-form-submit"]').trigger('click');
    await flushPromises();

    const put = calls.find((c) => c.method === 'PUT' && c.url === `${SERVERS}/srv-1`)!;
    expect((put.body as { name: string }).name).toBe('文档服务 2');
    // 已有槽带 id、值留空 ⇒ 不提交 value（后端保持原值）。
    expect((put.body as { credentials: unknown[] }).credentials).toEqual([
      { target: 'Authorization', required: true, description: 'PAT', id: 'token' },
    ]);
  });

  it('编辑/新建服务器 modal 加宽（md:w-[52rem] + max-w-[95vw]）；详情凭据表不再显示不透明 id', async () => {
    const { wrapper } = await mountView(baseHandler());
    // 详情表：去掉了槽名列（旧 cred-slot-name 不存在），行靠 data-cred-id 但不渲染 id 文本。
    await wrapper.get('[data-test="select-srv-1"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="cred-slot-name"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="cred-row"]').attributes('data-cred-id')).toBe('token');
    // 打开新建表单 ⇒ dialog 宽度类已加宽，并带小屏不溢出的 max-w-[95vw]。
    await wrapper.get('[data-test="mcp-create-open"]').trigger('click');
    const dialog = wrapper.get('[role="dialog"]');
    expect(dialog.classes()).toContain('md:w-[52rem]');
    expect(dialog.classes()).toContain('max-w-[95vw]');
  });
});

describe('③ 凭据只写不读', () => {
  it('值只出现在 PUT 的 {value} 里；提交后输入框清空、页面任何地方都不显示它；列表只显示 已设置/未设置', async () => {
    let hasValue = false;
    const { wrapper, calls } = await mountView(baseHandler({
      [`GET ${SERVERS}/srv-1`]: () => json(200, {
        ...srv(),
        credentials: [cred({ has_value: hasValue })],
        tools: [],
      }),
      [`PUT ${SERVERS}/srv-1/credentials/token`]: (c) => {
        expect(c.body).toEqual({ value: 's3cret-value' });
        hasValue = true;
        return json(200, { slot: 'token', set: true });
      },
    }));

    await wrapper.get('[data-test="select-srv-1"]').trigger('click');
    await flushPromises();
    expect(textOf(wrapper, 'cred-state')).toBe('未设置');

    await wrapper.get('[data-test="cred-set-token"]').trigger('click');
    // issue #1248：弹窗标题用注入头 target，不露不透明 id/槽名。
    expect(textOf(wrapper, 'cred-modal-title')).toBe('设置凭据值：Authorization');
    const input = wrapper.get('[data-test="cred-value-input"]');
    expect(input.attributes('type')).toBe('password');
    await input.setValue('s3cret-value');
    await wrapper.get('[data-test="cred-value-submit"]').trigger('click');
    await flushPromises();

    const put = calls.find((c) => c.method === 'PUT' && c.url.endsWith('/credentials/token'))!;
    expect(put.body).toEqual({ value: 's3cret-value' });
    // 提交后：弹窗关闭、值没留在任何地方
    expect(wrapper.find('[data-test="cred-modal"]').exists()).toBe(false);
    expect(wrapper.html()).not.toContain('s3cret-value');
    // 重读详情 ⇒ 只显示「已设置」，没有值
    expect(textOf(wrapper, 'cred-state')).toBe('已设置');
    expect(wrapper.html()).not.toContain('s3cret-value');
  });

  it('空值不发请求（零 PUT），给提示', async () => {
    const { wrapper, calls } = await mountView(baseHandler());
    await wrapper.get('[data-test="select-srv-1"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="cred-set-token"]').trigger('click');
    await wrapper.get('[data-test="cred-value-submit"]').trigger('click');
    await flushPromises();
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    expect(textOf(wrapper, 'cred-modal-error')).toContain('不能为空');
  });

  it('清除凭据：先弹确认弹窗（标题用 target不露 id），取消不发 DELETE', async () => {
    const { wrapper, calls } = await mountView(baseHandler({
      [`DELETE ${SERVERS}/srv-1/credentials/token`]: () => json(200, { slot: 'token', set: false }),
    }));
    await wrapper.get('[data-test="select-srv-1"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="cred-clear-token"]').trigger('click');
    await flushPromises();
    // 出现确认弹窗；标题用注入头 target（Authorization），不露不透明 id（token）
    expect(wrapper.find('[data-test="cred-clear-modal"]').exists()).toBe(true);
    const title = wrapper.get('[data-test="cred-clear-modal-title"]').text();
    expect(title).toContain('Authorization');
    expect(title).not.toContain('token');
    // 取消前还没发 DELETE
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    // 取消 ⇒ 关窗且不发 DELETE
    await wrapper.get('[data-test="cred-clear-cancel"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="cred-clear-modal"]').exists()).toBe(false);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('清除凭据：确认后才发 DELETE 并关闭弹窗', async () => {
    const { wrapper, calls } = await mountView(baseHandler({
      [`DELETE ${SERVERS}/srv-1/credentials/token`]: () => json(200, { slot: 'token', set: false }),
    }));
    await wrapper.get('[data-test="select-srv-1"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="cred-clear-token"]').trigger('click');
    await flushPromises();
    // 点清除只弹窗，尚未 DELETE
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await wrapper.get('[data-test="cred-clear-confirm"]').trigger('click');
    await flushPromises();
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/credentials/token'))).toBe(true);
    expect(wrapper.find('[data-test="cred-clear-modal"]').exists()).toBe(false);
  });
});

describe('④ 启用闸 409 不吞', () => {
  it('mcp_not_ready ⇒ 错误条里逐条列出 reasons 的人话，且服务器仍是停用', async () => {
    const { wrapper } = await mountView(baseHandler({
      [`POST ${SERVERS}/srv-1/enabled`]: () => apiError(409, 'mcp_not_ready', '服务器尚未满足启用条件', {
        reasons: ['missing_credentials', 'not_tested', 'tools_not_refreshed'],
      }),
    }));
    await wrapper.get('[data-test="toggle-srv-1"]').trigger('click');
    await flushPromises();
    const err = textOf(wrapper, 'mcp-error');
    expect(err).toContain('还不能启用');
    expect(err).toContain('必填凭据槽还没有值');
    expect(err).toContain('还没做过连通性测试');
    expect(err).toContain('工具清单还是空的');
    expect(textOf(wrapper, 'row-enabled')).toBe('已停用');
  });

  it('停用/启用成功 ⇒ 行内状态跟着服务端返回更新', async () => {
    const { wrapper, calls } = await mountView(baseHandler({
      [`POST ${SERVERS}/srv-1/enabled`]: () => json(200, srv({ enabled: true })),
    }));
    await wrapper.get('[data-test="toggle-srv-1"]').trigger('click');
    await flushPromises();
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/enabled'))!;
    expect(post.body).toEqual({ enabled: true });
    expect(textOf(wrapper, 'row-enabled')).toBe('已启用');
  });
});

describe('⑤ 测试连通性 / 刷新工具', () => {
  it('测试：POST 一次并显示 ok/latencyMs/toolCount', async () => {
    const { wrapper, calls } = await mountView(baseHandler({
      [`POST ${SERVERS}/srv-1/test`]: () => json(200, { ok: true, latencyMs: 128, toolCount: 2 }),
      [`GET ${SERVERS}`]: () => json(200, { items: [srv({ last_check_ok: true, last_check_at: '2026-12-20T00:00:00.000Z', tool_count: 2 })] }),
      [`GET ${SERVERS}/srv-1`]: () => json(200, { ...srv({ last_check_ok: true, tool_count: 2 }), credentials: [], tools: [] }),
    }));
    await wrapper.get('[data-test="test-srv-1"]').trigger('click');
    await flushPromises();
    expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/test'))).toHaveLength(1);
    const result = textOf(wrapper, 'test-result-srv-1');
    expect(result).toContain('测试通过');
    expect(result).toContain('128');
    expect(result).toContain('2');
  });

  it('测试失败（ok:false + errorCode）⇒ 显示错误码而不是谎报通过', async () => {
    const { wrapper } = await mountView(baseHandler({
      [`POST ${SERVERS}/srv-1/test`]: () => json(200, { ok: false, latencyMs: 10000, toolCount: 0, errorCode: 'mcp_call_timeout' }),
    }));
    await wrapper.get('[data-test="test-srv-1"]').trigger('click');
    await flushPromises();
    const result = textOf(wrapper, 'test-result-srv-1');
    expect(result).toContain('测试失败');
    expect(result).toContain('mcp_call_timeout');
    expect(result).not.toContain('测试通过');
  });

  it('刷新工具：POST 一次并显示刷新后的工具数', async () => {
    const { wrapper, calls } = await mountView(baseHandler({
      [`POST ${SERVERS}/srv-1/refresh-tools`]: () => json(200, {
        ok: true, tools: [{ name: 'search', description: 's', inputSchema: {} }], count: 1,
      }),
    }));
    await wrapper.get('[data-test="refresh-srv-1"]').trigger('click');
    await flushPromises();
    expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/refresh-tools'))).toHaveLength(1);
    expect(textOf(wrapper, 'refresh-result-srv-1')).toContain('1');
  });
});

describe('⑥ 详情区', () => {
  it('启用闸提示按详情算出缺项；工具清单按后端下发的 tools 渲染（含 inputSchema）', async () => {
    const { wrapper } = await mountView(baseHandler({
      [`GET ${SERVERS}/srv-1`]: () => json(200, {
        ...srv(),
        credentials: [cred({ has_value: true })],
        tools: [{ name: 'search', description: '检索', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }],
      }),
      [`GET ${LOGS}`]: () => json(200, { items: [], limit: 10 }),
    }));
    await wrapper.get('[data-test="select-srv-1"]').trigger('click');
    await flushPromises();

    // 凭据齐了，但没测过、没工具 ⇒ 不列 missing_credentials
    expect(wrapper.find('[data-test="gate-reason-missing_credentials"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="gate-reason-not_tested"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="gate-reason-tools_not_refreshed"]').exists()).toBe(true);

    const item = wrapper.get('[data-test="tool-item"]');
    expect(item.get('[data-test="tool-name"]').text()).toBe('search');
    expect(item.get('[data-test="tool-schema"]').text()).toContain('"q"');
  });

  it('详情区「这台服务器的历史」拉的是 ?server=<id>&limit=10，清理会调 server logs/clear', async () => {
    const { wrapper, calls } = await mountView(baseHandler({
      [`GET ${LOGS}`]: () => json(200, { items: [logRow()], limit: 10 }),
      [`POST ${SERVERS}/srv-1/logs/clear`]: () => json(200, { deleted: 1 }),
    }));
    await wrapper.get('[data-test="select-srv-1"]').trigger('click');
    await flushPromises();

    const logsCall = calls.find((c) => c.url.startsWith(LOGS))!;
    expect(logsCall.params.get('server')).toBe('srv-1');
    expect(logsCall.params.get('limit')).toBe('10');
    expect(wrapper.findAll('[data-test="server-log-row"]')).toHaveLength(1);

    await wrapper.get('[data-test="clear-server-logs"]').trigger('click');
    await flushPromises();
    expect(calls.some((c) => c.method === 'POST' && c.url === `${SERVERS}/srv-1/logs/clear`)).toBe(true);
  });
});

describe('⑦ 授权矩阵', () => {
  const matrixBody = {
    roles: [
      { id: 'role-admin', name: 'admin', display_name: '管理员', is_admin: true },
      { id: 'role-fde', name: 'fde', display_name: 'FDE', is_admin: false },
    ],
    servers: [
      { id: 'srv-1', mark: 'docs', name: '文档服务', enabled: true },
      { id: 'srv-2', mark: 'kb', name: '知识库', enabled: false },
    ],
    grants: [{ role_id: 'role-admin', server_id: 'srv-1', tools: null }],
  };

  async function openGrants(handler: Handler) {
    const mounted = await mountView(handler);
    await mounted.wrapper.get('[data-test="mcp-tab-grants"]').trigger('click');
    await flushPromises();
    return mounted;
  }

  it('二维表格：行=角色（含管理员标记），列=服务器（停用列有标注），默认全灭但已授权的已勾', async () => {
    const { wrapper } = await openGrants(baseHandler({ [`GET ${GRANTS}`]: () => json(200, matrixBody) }));
    expect(textOf(wrapper, 'grants-hint')).toContain('全部工具');
    expect(wrapper.findAll('[data-test="grant-row"]')).toHaveLength(2);
    expect(wrapper.find('[data-test="grant-role-admin"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="grants-col-disabled-srv-2"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="grants-col-disabled-srv-1"]').exists()).toBe(false);

    const adminDocs = wrapper.get('[data-test="grant-role-admin-srv-1"]').element as HTMLInputElement;
    expect(adminDocs.checked).toBe(true);
    const fdeDocs = wrapper.get('[data-test="grant-role-fde-srv-1"]').element as HTMLInputElement;
    expect(fdeDocs.checked).toBe(false);
  });

  it('toggle 发 PUT grants {role_id, server_id, allowed}，成功后本地状态跟着变', async () => {
    const { wrapper, calls } = await openGrants(baseHandler({
      [`GET ${GRANTS}`]: () => json(200, matrixBody),
      [`PUT ${GRANTS}`]: () => json(200, { role_id: 'role-fde', server_id: 'srv-1', allowed: true }),
    }));
    const box = wrapper.get('[data-test="grant-role-fde-srv-1"]');
    await box.setValue(true);
    await flushPromises();
    const put = calls.find((c) => c.method === 'PUT' && c.url === GRANTS)!;
    expect(put.body).toEqual({ role_id: 'role-fde', server_id: 'srv-1', allowed: true });
    expect((wrapper.get('[data-test="grant-role-fde-srv-1"]').element as HTMLInputElement).checked).toBe(true);
    expect(wrapper.find('[data-test="grants-error"]').exists()).toBe(false);
  });

  it('toggle 失败 ⇒ 回滚到点击前的状态，并把错误写在表上方', async () => {
    const { wrapper } = await openGrants(baseHandler({
      [`GET ${GRANTS}`]: () => json(200, matrixBody),
      [`PUT ${GRANTS}`]: () => apiError(404, 'server_not_found', 'MCP 服务器不存在'),
    }));
    await wrapper.get('[data-test="grant-role-fde-srv-2"]').setValue(true);
    await flushPromises();
    expect((wrapper.get('[data-test="grant-role-fde-srv-2"]').element as HTMLInputElement).checked).toBe(false);
    expect(textOf(wrapper, 'grants-error')).toContain('MCP 服务器不存在');
  });
});

describe('⑧ 调用历史', () => {
  async function openHistory(handler: Handler) {
    const mounted = await mountView(handler);
    await mounted.wrapper.get('[data-test="mcp-tab-history"]').trigger('click');
    await flushPromises();
    return mounted;
  }

  it('列表渲染 + 筛选参数进 query（server / role / user / kind / outcome / limit）', async () => {
    const { wrapper, calls } = await openHistory(baseHandler({
      [`GET ${GRANTS}`]: () => json(200, { roles: [{ id: 'role-fde', name: 'fde', display_name: 'FDE', is_admin: false }], servers: [], grants: [] }),
      [`GET ${LOGS}`]: () => json(200, { items: [logRow()], limit: 50 }),
    }));
    // 首屏：只带 limit
    const first = calls.filter((c) => c.url.startsWith(LOGS))[0];
    expect(first.params.get('limit')).toBe('50');
    expect(first.params.has('server')).toBe(false);

    const row = wrapper.get('[data-test="log-row"]');
    expect(row.get('[data-test="log-server"]').text()).toBe('docs');
    expect(row.get('[data-test="log-role"]').text()).toBe('fde');
    expect(row.get('[data-test="log-user"]').text()).toBe('alice');
    expect(row.get('[data-test="log-tool"]').text()).toBe('search');
    expect(row.get('[data-test="log-outcome"]').text()).toContain('成功');

    // 带筛选再查
    await wrapper.get('[data-test="log-filter-server"]').setValue('srv-1');
    await wrapper.get('[data-test="log-filter-role"]').setValue('role-fde');
    await wrapper.get('[data-test="log-filter-user"]').setValue('u-1');
    await wrapper.get('[data-test="log-filter-kind"]').setValue('call');
    await wrapper.get('[data-test="log-filter-outcome"]').setValue('error');
    await wrapper.get('[data-test="log-filter-apply"]').trigger('click');
    await flushPromises();
    const last = calls.filter((c) => c.url.startsWith(LOGS)).at(-1)!;
    expect(last.params.get('server')).toBe('srv-1');
    expect(last.params.get('role')).toBe('role-fde');
    expect(last.params.get('user')).toBe('u-1');
    expect(last.params.get('kind')).toBe('call');
    expect(last.params.get('outcome')).toBe('error');
    expect(last.params.get('limit')).toBe('50');
  });

  it('点行才拉 logs/:id，弹窗里显示 request/response 原文', async () => {
    const { wrapper, calls } = await openHistory(baseHandler({
      [`GET ${LOGS}`]: () => json(200, { items: [logRow()], limit: 50 }),
      [`GET ${LOGS}/log-1`]: () => json(200, {
        ...logRow(),
        request: '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"search"}}',
        response: '{"jsonrpc":"2.0","result":{"content":[{"type":"text","text":"ok"}]}}',
      }),
    }));
    // 打开历史列表时**没有**去拉详情
    expect(calls.some((c) => c.url === `${LOGS}/log-1`)).toBe(false);
    await wrapper.get('[data-test="log-row"]').trigger('click');
    await flushPromises();
    expect(calls.some((c) => c.url === `${LOGS}/log-1`)).toBe(true);
    expect(textOf(wrapper, 'log-request-text')).toContain('tools/call');
    expect(textOf(wrapper, 'log-response-text')).toContain('"type":"text"');

    // 关闭弹窗后详情清空
    await wrapper.get('[data-test="log-detail-close"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="log-detail-modal"]').exists()).toBe(false);
  });

  it('大文本默认折叠（details 不带 open），小文本直接展开', async () => {
    const big = 'x'.repeat(4096);
    const { wrapper } = await openHistory(baseHandler({
      [`GET ${LOGS}`]: () => json(200, { items: [logRow()], limit: 50 }),
      [`GET ${LOGS}/log-1`]: () => json(200, { ...logRow(), request: big, response: '{"ok":true}' }),
    }));
    await wrapper.get('[data-test="log-row"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="log-request-details"]').attributes('open')).toBeUndefined();
    expect(wrapper.get('[data-test="log-response-details"]').attributes('open')).toBeDefined();
  });

  it('清理全局历史：先 confirm，确认后才 POST，并显示删除条数', async () => {
    const { wrapper, calls } = await openHistory(baseHandler({
      [`GET ${LOGS}`]: () => json(200, { items: [logRow()], limit: 50 }),
      [`POST ${LOGS}/clear`]: () => json(200, { deleted: 2 }),
    }));
    expect(calls.some((c) => c.url === `${LOGS}/clear`)).toBe(false);
    await wrapper.get('[data-test="logs-clear-all"]').trigger('click');
    expect(wrapper.find('[data-test="logs-clear-confirm"]').exists()).toBe(true);
    await wrapper.get('[data-test="logs-clear-confirm-yes"]').trigger('click');
    await flushPromises();
    expect(calls.filter((c) => c.method === 'POST' && c.url === `${LOGS}/clear`)).toHaveLength(1);
    expect(textOf(wrapper, 'logs-cleared-count')).toContain('2');
  });

  it('清理失败 ⇒ 错误条可见，不谎报清理成功', async () => {
    const { wrapper } = await openHistory(baseHandler({
      [`GET ${LOGS}`]: () => json(200, { items: [logRow()], limit: 50 }),
      [`POST ${LOGS}/clear`]: () => apiError(500, 'internal', '服务端挂了'),
    }));
    await wrapper.get('[data-test="logs-clear-all"]').trigger('click');
    await wrapper.get('[data-test="logs-clear-confirm-yes"]').trigger('click');
    await flushPromises();
    expect(textOf(wrapper, 'logs-error')).toContain('服务端挂了');
    expect(wrapper.find('[data-test="logs-cleared-count"]').exists()).toBe(false);
  });

  it('占用区把每台服务器的 history_bytes 列出来（人类可读）', async () => {
    const { wrapper } = await openHistory(baseHandler({
      [`GET ${SERVERS}`]: () => json(200, { items: [srv({ history_bytes: 5 * 1024 * 1024 })] }),
      [`GET ${LOGS}`]: () => json(200, { items: [], limit: 50 }),
    }));
    expect(textOf(wrapper, 'occupancy-srv-1')).toContain('5 MB');
    expect(textOf(wrapper, 'log-total-bytes')).toBe('5 MB');
    expect(wrapper.find('[data-test="clear-server-logs-srv-1"]').exists()).toBe(true);
  });
});
