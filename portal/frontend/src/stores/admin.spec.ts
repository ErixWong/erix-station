// issue #449 管理台切片：`stores/admin.ts` 三个邮件 action 的单测（契约 `docs/api/portal.md` §4.12）。
//
// 只钉 store 的那一层（视图的渲染面在 `views/AdminMailView.spec.ts`）：
//   • `loadMailSettings`：成功归一化（DTO 白名单，口令永不进状态）／失败透传（本地化前缀 + 服务端 message 原文）；
//   • `saveMailSettings`：成功用响应 DTO 刷新 + 成功旗标／400 `details.field` 落到 `mailSaveField`；
//   • `sendTestMail`：成功拿 `{to, at}`／409・502・429 各自前缀（429 带 Retry-After 秒数）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useAdminStore, testMailErrorText } from './admin';
import { normalizeTlsStatus } from '../lib/tlsSettings';
import { setLocale } from '../i18n';

const SETTINGS = {
  transport: 'smtp',
  smtp: {
    host: 'relay.internal',
    port: 25,
    secure: false,
    user: 'svc',
    from: 'noreply@example.com',
    timeouts: { connectionMs: 10000, greetingMs: 10000, socketMs: 20000 },
  },
  hasPassword: true,
  updatedAt: '2026-11-05T08:12:31.004Z',
  updatedBy: '3f2c0000-0000-4000-8000-000000000000',
};

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
  headers: Record<string, string> = {},
): Response {
  return jsonResponse(status, { error: { code, message, retryable: false, ...(details ? { details } : {}) } }, headers);
}

interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
}

function stubFetch(handler: (call: RecordedCall) => Response): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const raw = typeof init?.body === 'string' ? init.body : null;
    const call: RecordedCall = { url, method, body: raw === null ? null : JSON.parse(raw) };
    calls.push(call);
    return handler(call);
  }));
  return calls;
}

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
  setActivePinia(createPinia());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loadMailSettings（GET §4.12-2）', () => {
  it('成功：归一化 DTO、置 loaded、清 loading，且状态里没有口令键', async () => {
    const calls = stubFetch(() => jsonResponse(200, SETTINGS));
    const admin = useAdminStore();

    const err = await admin.loadMailSettings();

    expect(err).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: '/api/admin/mail/settings', method: 'GET' });
    expect(admin.mailSettings).toMatchObject({
      transport: 'smtp',
      hasPassword: true,
      smtp: { host: 'relay.internal', port: 25, secure: false, from: 'noreply@example.com' },
    });
    expect(admin.mailSettingsLoaded).toBe(true);
    expect(admin.mailSettingsLoading).toBe(false);
    expect(admin.mailSettingsErr).toBeNull();
    expect(Object.hasOwn(admin.mailSettings as object, 'password')).toBe(false);
  });

  it('失败：错误串 = 本地化前缀 + 服务端 message 原文（不翻译、不吞），loaded 不置位', async () => {
    stubFetch(() => errorResponse(403, 'forbidden', '需要管理员权限'));
    const admin = useAdminStore();

    const err = await admin.loadMailSettings();

    expect(err).toBe('错误：需要管理员权限');
    expect(admin.mailSettingsErr).toBe('错误：需要管理员权限');
    expect(admin.mailSettingsLoaded).toBe(false);
    expect(admin.mailSettingsLoading).toBe(false);
  });
});

describe('saveMailSettings（PUT §4.12-3）', () => {
  it('成功：用响应 DTO 刷新状态、置 mailSaveOk、清掉旧的字段错误', async () => {
    stubFetch(() => jsonResponse(200, { ...SETTINGS, smtp: { ...SETTINGS.smtp, host: 'relay2.internal' } }));
    const admin = useAdminStore();
    admin.mailSaveField = 'host';
    admin.mailSaveErr = '旧错误';

    const err = await admin.saveMailSettings({
      transport: 'smtp',
      smtp: {
        host: 'relay2.internal', port: 25, secure: false, user: 'svc', from: 'noreply@example.com',
        timeouts: { connectionMs: 10000, greetingMs: 10000, socketMs: 20000 },
      },
    });

    expect(err).toBeNull();
    expect(admin.mailSaveOk).toBe(true);
    expect(admin.mailSaveErr).toBeNull();
    expect(admin.mailSaveField).toBeNull();
    expect(admin.mailSettings?.smtp.host).toBe('relay2.internal');
    expect(admin.mailSaving).toBe(false);
  });

  it('400 validation_failed + details.field=smtp.from ⇒ 落到 mailSaveField（视图据此标红那个框）', async () => {
    stubFetch(() => errorResponse(400, 'validation_failed', 'smtp.from 必须是有效邮箱地址', { field: 'smtp.from' }));
    const admin = useAdminStore();

    const err = await admin.saveMailSettings({
      transport: 'smtp',
      smtp: {
        host: 'relay.internal', port: 25, secure: false, user: '', from: 'nope',
        timeouts: { connectionMs: 10000, greetingMs: 10000, socketMs: 20000 },
      },
    });

    expect(err).toBe('错误：smtp.from 必须是有效邮箱地址');
    expect(admin.mailSaveField).toBe('from');
    expect(admin.mailSaveOk).toBe(false);
    expect(admin.mailSaving).toBe(false);
  });

  it('非 400 的失败不指字段（认不出是哪个框就不猜）⇒ mailSaveField=null', async () => {
    stubFetch(() => errorResponse(500, 'internal', '服务端出错'));
    const admin = useAdminStore();

    const err = await admin.saveMailSettings({ transport: 'disabled', smtp: {
      host: '', port: null, secure: true, user: '', from: '',
      timeouts: { connectionMs: null, greetingMs: null, socketMs: null },
    } });

    expect(err).toBe('错误：服务端出错');
    expect(admin.mailSaveField).toBeNull();
  });
});

describe('sendTestMail（POST §4.12-4）', () => {
  const send = () => useAdminStore().sendTestMail('ops@example.com');

  it('成功：拿 {ok,to,at}，错误面清空', async () => {
    const calls = stubFetch(() => jsonResponse(200, { ok: true, to: 'ops@example.com', at: '2026-11-05T08:20:11.220Z' }));
    const admin = useAdminStore();

    const err = await send();

    expect(err).toBeNull();
    expect(calls[0]).toMatchObject({ url: '/api/admin/mail/test', method: 'POST' });
    expect(calls[0].body).toEqual({ to: 'ops@example.com' });
    expect(admin.mailTestOk).toEqual({ to: 'ops@example.com', at: '2026-11-05T08:20:11.220Z' });
    expect(admin.mailTestErr).toBeNull();
    expect(admin.mailTestReason).toBeNull();
    expect(admin.mailTesting).toBe(false);
  });

  it('409 mail_not_configured ⇒ 本地化前缀 + 服务端 message', async () => {
    stubFetch(() => errorResponse(409, 'mail_not_configured', '邮件通道未启用：请先到管理台配置 SMTP'));
    const admin = useAdminStore();

    const err = await send();

    expect(err).toBe('邮件通道未启用（409 mail_not_configured）：邮件通道未启用：请先到管理台配置 SMTP');
    expect(admin.mailTestOk).toBeNull();
    expect(admin.mailTesting).toBe(false);
  });

  it('502 email_send_failed ⇒ 前缀 + message，并把 details.reason 单独收起来', async () => {
    stubFetch(() => errorResponse(502, 'email_send_failed', '测试信发送失败', { reason: 'ECONNREFUSED relay.internal:25' }));
    const admin = useAdminStore();

    const err = await send();

    expect(err).toContain('502 email_send_failed');
    expect(err).toContain('测试信发送失败');
    expect(admin.mailTestReason).toBe('ECONNREFUSED relay.internal:25');
  });

  it('429 rate_limited + Retry-After=120 ⇒ 文案里是 120 秒', async () => {
    stubFetch(() => errorResponse(429, 'rate_limited', '太频繁', undefined, { 'Retry-After': '120' }));

    const err = await send();

    expect(err).toContain('120 秒');
    expect(err).not.toContain('undefined');
  });

  it('details.reason 是非字符串（对象）也不渲染成 [object Object]', async () => {
    stubFetch(() => errorResponse(502, 'email_send_failed', '测试信发送失败', { reason: { code: 'ETIMEDOUT' } }));
    const admin = useAdminStore();

    await send();

    expect(admin.mailTestReason).toContain('ETIMEDOUT');
    expect(admin.mailTestReason).not.toContain('[object Object]');
  });
});

describe('testMailErrorText（按 code 分支，不匹配 message）', () => {
  it('认不出的 code ⇒ 通用前缀 + message（不吞错误）', () => {
    expect(testMailErrorText({ code: 'forbidden', message: '无权访问' })).toBe('错误：无权访问');
  });

  it('429 但 Retry-After 不可解 ⇒ 退到不带秒数的版本', () => {
    expect(testMailErrorText({ code: 'rate_limited', message: '太频繁', retryAfter: null }))
      .toContain('请稍后再试');
  });

  it('非 Error 的抛出值也不出现 [object Object]', () => {
    expect(testMailErrorText({ message: { nested: true } })).toContain('nested');
    expect(testMailErrorText({ message: { nested: true } })).not.toContain('[object Object]');
  });
});

// ---------------------------------------------------------------------------
// issue #456 M2：证书页的五个 action（§4.13 / §4.13-2a）。
// 只钉 store 的那一层（渲染面在 `views/AdminTlsView.spec.ts`）：
//   • `loadTls`：DTO 白名单（状态里没有任何 PEM 字段）／失败透传；
//   • `inspectTls`：请求体原样透传、结果归一化、**不动** tlsStatus（零副作用端点）；
//   • `saveTls`：成功刷新状态 + 清掉解析草稿／400 `details.field` 原文落到 `tlsSaveField`；
//   • `verifyTls` / `rollbackTls`：状态刷新与 404 `tls_no_previous` 文案。
// ---------------------------------------------------------------------------

const TLS_STATUS = {
  configured: true,
  active: {
    subjectCN: '*.fde.erix.vip',
    sans: ['*.fde.erix.vip', 'fde.erix.vip'],
    issuerCN: '*.fde.erix.vip',
    notBefore: '2026-11-05T00:00:00.000Z',
    notAfter: '2027-02-03T00:00:00.000Z',
    fingerprintSha256: 'AB:CD:EF',
  },
  coverage: { adminHost: 'admin.fde.erix.vip', covered: true },
  live: { status: 'unknown', checkedAt: null },
  previous: null,
};

describe('loadTls（GET /api/admin/tls §4.13-2）', () => {
  it('成功：归一化 DTO、SAN 是数组、状态里没有任何 PEM 字段', async () => {
    const calls = stubFetch(() => jsonResponse(200, TLS_STATUS));
    const admin = useAdminStore();

    const err = await admin.loadTls();

    expect(err).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: '/api/admin/tls', method: 'GET' });
    expect(admin.tlsStatus).toMatchObject({
      configured: true,
      active: { subjectCN: '*.fde.erix.vip', sans: ['*.fde.erix.vip', 'fde.erix.vip'] },
      coverage: { adminHost: 'admin.fde.erix.vip', covered: true },
      live: { status: 'unknown', checkedAt: null },
      previous: null,
    });
    expect(admin.tlsLoading).toBe(false);
    expect(admin.tlsError).toBeNull();
    // 红线：状态里的键没有一个像 PEM
    expect(Object.keys(admin.$state).filter((key) => /pem|privatekey/i.test(key))).toEqual([]);
  });

  it('失败：本地化前缀 + 服务端 message 原文（不吞、不翻译）', async () => {
    stubFetch(() => errorResponse(403, 'forbidden', '需要管理员权限'));
    const admin = useAdminStore();

    const err = await admin.loadTls();

    expect(err).toBe('错误：需要管理员权限');
    expect(admin.tlsError).toBe('错误：需要管理员权限');
    expect(admin.tlsStatus).toBeNull();
    expect(admin.tlsLoading).toBe(false);
  });
});

describe('inspectTls（POST /api/admin/tls/inspect §4.13-2a）', () => {
  it('成功：请求体原样透传、结果归一化，且**不动** tlsStatus（零副作用端点）', async () => {
    const calls = stubFetch(() => jsonResponse(200, {
      cert: TLS_STATUS.active,
      keyMatches: true,
      coverage: { adminHost: 'admin.fde.erix.vip', covered: true },
      warnings: [],
    }));
    const admin = useAdminStore();
    admin.tlsStatus = normalizeTlsStatus(TLS_STATUS);

    const err = await admin.inspectTls({ certPem: 'CERT', keyPem: 'KEY' });

    expect(err).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: '/api/admin/tls/inspect',
      method: 'POST',
      body: { certPem: 'CERT', keyPem: 'KEY' },
    });
    expect(admin.tlsInspect).toMatchObject({ keyMatches: true, warnings: [] });
    expect(admin.tlsInspect?.cert.sans).toEqual(['*.fde.erix.vip', 'fde.erix.vip']);
    expect(admin.tlsInspecting).toBe(false);
    // 盘上什么都没变 ⇒ 状态卡不该被 inspect 改写
    expect(admin.tlsStatus?.active?.fingerprintSha256).toBe('AB:CD:EF');
  });

  it('400 tls_cert_invalid ⇒ 文案带码 + 服务端 message；tlsInspect 保持 null', async () => {
    stubFetch(() => errorResponse(400, 'tls_cert_invalid', '证书 PEM 无法解析'));
    const admin = useAdminStore();

    const err = await admin.inspectTls({ certPem: 'garbage' });

    expect(err).toContain('tls_cert_invalid');
    expect(err).toContain('证书 PEM 无法解析');
    expect(admin.tlsInspect).toBeNull();
    expect(admin.tlsInspecting).toBe(false);
  });
});

describe('saveTls（PUT /api/admin/tls §4.13-3）', () => {
  it('成功：状态用响应 DTO 刷新、置 tlsSaveOk，并丢掉解析草稿', async () => {
    stubFetch(() => jsonResponse(200, { ...TLS_STATUS, live: { status: 'unknown', checkedAt: null } }));
    const admin = useAdminStore();
    admin.tlsInspect = {
      cert: normalizeTlsStatus(TLS_STATUS).active!,
      keyMatches: true,
      coverage: { adminHost: 'admin.fde.erix.vip', covered: true },
      warnings: [],
    };

    const err = await admin.saveTls({ certPem: 'CERT', keyPem: 'KEY', confirmDomains: ['admin.fde.erix.vip'] });

    expect(err).toBeNull();
    expect(admin.tlsSaveOk).toBe(true);
    expect(admin.tlsSaving).toBe(false);
    expect(admin.tlsStatus?.configured).toBe(true);
    expect(admin.tlsInspect, '装上了就不该留着那份草稿').toBeNull();
  });

  it('400 + details.field=confirmDomains ⇒ `tlsSaveField` 收原文（视图负责映射到输入框）', async () => {
    stubFetch(() => errorResponse(400, 'tls_cert_domain_mismatch', 'confirmDomains 里有证书覆盖不到的名字', {
      missing: ['nope.example'],
      field: 'confirmDomains',
    }));
    const admin = useAdminStore();

    const err = await admin.saveTls({ certPem: 'CERT', keyPem: 'KEY', confirmDomains: ['nope.example'] });

    expect(err).toContain('tls_cert_domain_mismatch');
    expect(err).toContain('nope.example');
    expect(admin.tlsSaveField).toBe('confirmDomains');
    expect(admin.tlsSaveOk).toBe(false);
    expect(admin.tlsSaving).toBe(false);
  });
});

describe('verifyTls / rollbackTls（§4.13-4 / §4.13-5）', () => {
  it('verify 成功：live 三态之一刷新进状态（unreachable 也是成功路径，不是错误）', async () => {
    stubFetch(() => jsonResponse(200, {
      ...TLS_STATUS,
      live: { status: 'unreachable', checkedAt: '2026-11-05T09:12:31.004Z', error: 'ECONNREFUSED' },
    }));
    const admin = useAdminStore();

    const err = await admin.verifyTls();

    expect(err).toBeNull();
    expect(admin.tlsStatus?.live).toMatchObject({ status: 'unreachable', error: 'ECONNREFUSED' });
    expect(admin.tlsVerifying).toBe(false);
    expect(admin.tlsVerifyErr).toBeNull();
  });

  it('rollback 成功 ⇒ 状态刷新 + tlsRollbackOk；404 tls_no_previous ⇒ 专属文案', async () => {
    stubFetch(() => jsonResponse(200, { ...TLS_STATUS, previous: null }));
    const admin = useAdminStore();
    expect(await admin.rollbackTls()).toBeNull();
    expect(admin.tlsRollbackOk).toBe(true);
    expect(admin.tlsRollingBack).toBe(false);

    stubFetch(() => errorResponse(404, 'tls_no_previous', '没有可回滚的上一代证书'));
    const err = await admin.rollbackTls();
    expect(err).toContain('tls_no_previous');
    expect(err).toContain('没有可回滚的上一代');
    expect(admin.tlsRollbackOk).toBe(false);
  });
});

describe('loadKeyUsage（GET /api/admin/llm/key-usage，issue #800）', () => {
  const ROWS = { rows: [
    { fde_name: 'alice', budget_usd: 5.04, budget_period: '1mo', max_budget: 5.04, budget_duration: '1mo', budget_reset_at: '2026-12-01T00:00:00Z', spend: 1.23, remaining: 3.81, spend_scope: 'period' },
    { fde_name: 'bob', budget_usd: null, budget_period: null, max_budget: null, budget_duration: null, budget_reset_at: null, spend: 5.09, remaining: null, spend_scope: 'lifetime' },
  ] };

  it('成功：把 rows 写进 keyUsage、置 loaded、清 loading/err', async () => {
    const calls = stubFetch(() => jsonResponse(200, ROWS));
    const admin = useAdminStore();

    const err = await admin.loadKeyUsage();

    expect(err).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: '/api/admin/llm/key-usage', method: 'GET' });
    expect(admin.keyUsage).toHaveLength(2);
    expect(admin.keyUsage[0]).toMatchObject({ fde_name: 'alice', spend_scope: 'period' });
    expect(admin.keyUsageLoaded).toBe(true);
    expect(admin.keyUsageLoading).toBe(false);
    expect(admin.keyUsageErr).toBeNull();
  });

  it('成功但 rows 缺位⇒空数组（网关说没人≠出错）', async () => {
    stubFetch(() => jsonResponse(200, {}));
    const admin = useAdminStore();
    const err = await admin.loadKeyUsage();
    expect(err).toBeNull();
    expect(admin.keyUsage).toEqual([]);
    expect(admin.keyUsageLoaded).toBe(true);
  });

  it('失败（网关不可达 ⇒ 5xx）：写 keyUsageErr（前缀+原文），keyUsageLoaded 保持 false', async () => {
    stubFetch(() => errorResponse(502, 'llm_gateway_error', '网关不可达'));
    const admin = useAdminStore();

    const err = await admin.loadKeyUsage();

    expect(err).toBe('错误：网关不可达');
    expect(admin.keyUsageErr).toBe('错误：网关不可达');
    expect(admin.keyUsageLoaded).toBe(false);
    expect(admin.keyUsageLoading).toBe(false);
    expect(admin.keyUsage).toEqual([]);
  });

  // 评审 BLOCKER：Pinia 状态跟路由一起活，重拉失败时不许继续举着上一轮的钱。
  it('先成功、再重拉失败 ⇒ 旧读数当场作废（清空 + loaded=false，不得回显旧金额）', async () => {
    let mode: 'ok' | 'fail' = 'ok';
    stubFetch(() => (mode === 'ok' ? jsonResponse(200, ROWS) : errorResponse(502, 'llm_gateway_error', '网关不可达')));
    const admin = useAdminStore();

    await admin.loadKeyUsage();
    expect(admin.keyUsage).toHaveLength(2);

    mode = 'fail';
    await admin.loadKeyUsage();
    expect(admin.keyUsage).toEqual([]);
    expect(admin.keyUsageLoaded).toBe(false);
    expect(admin.keyUsageErr).toContain('网关不可达');
  });
});

// ── issue #1213：用户列表页码式服务端分页 + key-usage 截断旗标 ───────────────────────────────
describe('loadUsers / refreshUsers（GET /api/admin/users?q=&page=&page_size=，issue #1213）', () => {
  const user = (login: string) => ({
    id: `u-${login}`, login, display_name: login, fde_name: `fde-${login}`,
    role: 'fde', status: 'active', totp_enabled: false,
  });
  /** 标准分页 DTO（缺省与后端 §1.3 同口径：page 回显、page_size 回显、total、total_pages）。 */
  const pageDto = (items: unknown[], p: { page?: number; page_size?: number; total?: number; total_pages?: number }) => ({
    items,
    pagination: { page: 1, page_size: 10, total: items.length, total_pages: 1, ...p },
  });

  it('不带参数：URL 带 page=1&page_size=10（不带 q / cursor），并把 pagination 四字段写进 store', async () => {
    const calls = stubFetch(() => jsonResponse(200, pageDto([user('alice')], {
      page: 1, page_size: 10, total: 137, total_pages: 14,
    })));
    const admin = useAdminStore();

    const err = await admin.loadUsers();

    expect(err).toBeNull();
    expect(calls).toHaveLength(1);
    const u = new URL(calls[0]!.url, 'http://x');
    expect(u.pathname).toBe('/api/admin/users');
    expect(u.searchParams.get('page')).toBe('1');
    expect(u.searchParams.get('page_size')).toBe('10');
    expect(u.searchParams.has('q')).toBe(false);
    expect(u.searchParams.has('cursor')).toBe(false);
    expect(u.searchParams.has('limit')).toBe(false);
    expect(admin.users.map((x) => x.login)).toEqual(['alice']);
    expect(admin.usersPage).toBe(1);
    expect(admin.usersPageSize).toBe(10);
    expect(admin.usersTotal).toBe(137);
    expect(admin.usersTotalPages).toBe(14);
    expect(admin.usersQuery).toBe('');
    expect(admin.usersLoaded).toBe(true);
  });

  it('q 进 URL（trim 后非空才带），空搜索词不拼空壳 q=', async () => {
    const calls = stubFetch(() => jsonResponse(200, pageDto([], { total: 0, total_pages: 0 })));
    const admin = useAdminStore();

    await admin.loadUsers({ q: '  Alice ' });
    expect(new URL(calls[0]!.url, 'http://x').searchParams.get('q')).toBe('Alice');

    await admin.loadUsers({ q: '   ' });
    expect(new URL(calls[1]!.url, 'http://x').searchParams.has('q')).toBe(false);
  });

  it('带 q 翻页：page / page_size 原样进 URL，响应回写的 page 覆盖请求页（服务端生效值）', async () => {
    const calls = stubFetch(({ url }) => {
      const u = new URL(url, 'http://x');
      const page = Number(u.searchParams.get('page'));
      return jsonResponse(200, pageDto([user(`p${page}`)], {
        page, page_size: Number(u.searchParams.get('page_size')), total: 137, total_pages: 14,
      }));
    });
    const admin = useAdminStore();

    await admin.loadUsers({ q: 'ali', page: 3, page_size: 20 });

    const u = new URL(calls[0]!.url, 'http://x');
    expect(u.searchParams.get('q')).toBe('ali');
    expect(u.searchParams.get('page')).toBe('3');
    expect(u.searchParams.get('page_size')).toBe('20');
    expect(admin.users.map((x) => x.login)).toEqual(['p3']);
    expect(admin.usersPage).toBe(3);
    expect(admin.usersPageSize).toBe(20);
    expect(admin.usersTotal).toBe(137);
    expect(admin.usersTotalPages).toBe(14);
  });

  it('不传 q 的重拉沿用当前搜索词；不传 page 就回第 1 页；不传 page_size 用当前 usersPageSize', async () => {
    const calls = stubFetch(({ url }) => {
      const u = new URL(url, 'http://x');
      return jsonResponse(200, pageDto([], {
        page: Number(u.searchParams.get('page')),
        page_size: Number(u.searchParams.get('page_size')),
        total: 0,
        total_pages: 0,
      }));
    });
    const admin = useAdminStore();

    await admin.loadUsers({ q: 'ali', page: 4, page_size: 50 });
    await admin.loadUsers();

    const second = new URL(calls[1]!.url, 'http://x');
    expect(second.searchParams.get('q')).toBe('ali');
    expect(second.searchParams.get('page')).toBe('1');
    expect(second.searchParams.get('page_size')).toBe('50');
  });

  it('切页长请求在飞时，后续不带 page_size 的请求也用新页长（乐观更新，不被旧值顶掉）', async () => {
    let releaseFirst: (() => void) | null = null;
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (calls.length === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      const u = new URL(url, 'http://x');
      return jsonResponse(200, pageDto([], {
        page: Number(u.searchParams.get('page')),
        page_size: Number(u.searchParams.get('page_size')),
        total: 0,
        total_pages: 0,
      }));
    }));
    const admin = useAdminStore();
    const first = admin.loadUsers({ page: 1, page_size: 20 });
    // 首请求还没回：此刻的搜索请求（不显式传 page_size）必须已看到新页长
    const second = admin.loadUsers({ q: 'ali', page: 1 });
    expect(new URL(calls[1]!, 'http://x').searchParams.get('page_size')).toBe('20');
    releaseFirst!();
    await Promise.all([first, second]);
    expect(admin.usersPageSize).toBe(20);
  });

  it('响应缺 pagination（旧后端 / 只回 {items} 的桩）⇒ 按 0 兜底、不崩，page/page_size 回显请求值', async () => {
    stubFetch(() => jsonResponse(200, { items: [user('alice')] }));
    const admin = useAdminStore();

    const err = await admin.loadUsers({ page: 2, page_size: 20 });

    expect(err).toBeNull();
    expect(admin.users.map((x) => x.login)).toEqual(['alice']);
    expect(admin.usersTotal).toBe(0);
    expect(admin.usersTotalPages).toBe(0);
    expect(admin.usersPage).toBe(2);
    expect(admin.usersPageSize).toBe(20);
  });

  it('refreshUsers：按当前 query/page/page_size 重拉当前页并原地替换，不改页码', async () => {
    const calls = stubFetch(({ url }) => {
      const u = new URL(url, 'http://x');
      return jsonResponse(200, pageDto([user(`fresh-${u.searchParams.get('page')}`)], {
        page: Number(u.searchParams.get('page')),
        page_size: Number(u.searchParams.get('page_size')), total: 137, total_pages: 14,
      }));
    });
    const admin = useAdminStore();
    admin.users = [user('old1'), user('old2')] as never;
    admin.usersQuery = 'x';
    admin.usersPage = 3;
    admin.usersPageSize = 20;
    admin.usersTotal = 137;
    admin.usersTotalPages = 14;

    await admin.refreshUsers();

    expect(calls).toHaveLength(1);
    const u = new URL(calls[0]!.url, 'http://x');
    expect(u.searchParams.get('q')).toBe('x');
    expect(u.searchParams.get('page')).toBe('3');
    expect(u.searchParams.get('page_size')).toBe('20');
    expect(u.searchParams.has('cursor')).toBe(false);
    // 原地替换 + **页码不动**（轮询把管理员翻到的第 3 页退回第 1 页 = 白翻）。
    expect(admin.users.map((x) => x.login)).toEqual(['fresh-3']);
    expect(admin.usersPage).toBe(3);
    expect(admin.usersPageSize).toBe(20);
    expect(admin.usersTotal).toBe(137);
    expect(admin.usersTotalPages).toBe(14);
  });

  it('refreshUsers：usersLoading 在飞时跳过（不抢刚发出的搜索/翻页）', async () => {
    const calls = stubFetch(() => jsonResponse(200, pageDto([], { total: 0, total_pages: 0 })));
    const admin = useAdminStore();
    admin.usersLoading = true;

    await admin.refreshUsers();

    expect(calls).toHaveLength(0);
  });

  it('refreshUsers 失败：保留已渲染列表、不写 fdeErr（轮询失败不该每 3s 往页面掸一次错）', async () => {
    stubFetch(() => errorResponse(500, 'internal', 'boom'));
    const admin = useAdminStore();
    admin.users = [user('alice')] as never;
    admin.usersPage = 2;
    admin.fdeErr = null;

    await admin.refreshUsers();

    expect(admin.users.map((x) => x.login)).toEqual(['alice']);
    expect(admin.usersPage).toBe(2);
    expect(admin.fdeErr).toBeNull();
  });

  it('乱序响应：旧搜索比新搜索晚回 ⇒ 丢弃旧响应（列表与分页元数据都是新搜索的）', async () => {
    let releaseOld!: (r: Response) => void;
    const oldResponse = new Promise<Response>((resolve) => { releaseOld = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const q = new URL(url, 'http://x').searchParams.get('q');
      if (q === 'old') return oldResponse;
      return jsonResponse(200, pageDto([user('newbie')], { total: 1, total_pages: 1 }));
    }));
    const admin = useAdminStore();

    const oldReq = admin.loadUsers({ q: 'old', page: 2 }); // 发起但挂住
    await admin.loadUsers({ q: 'new' }); // 新搜索后发、先回
    expect(admin.users.map((x) => x.login)).toEqual(['newbie']);
    expect(admin.usersQuery).toBe('new');
    expect(admin.usersPage).toBe(1);
    expect(admin.usersTotal).toBe(1);

    // 旧请求现在才回（带自己的条目与分页元数据）——已被代次淘汰，一个字也不许写。
    releaseOld(jsonResponse(200, pageDto([user('stale')], {
      page: 2, page_size: 10, total: 999, total_pages: 100,
    })));
    await oldReq;

    expect(admin.users.map((x) => x.login)).toEqual(['newbie']);
    expect(admin.usersQuery).toBe('new');
    expect(admin.usersPage).toBe(1);
    expect(admin.usersTotal).toBe(1);
    expect(admin.usersTotalPages).toBe(1);
    expect(admin.usersLoading).toBe(false);
    // 过期请求的错也不得拂页面：反向护栏——旧请求直接 500。
    admin.fdeErr = null;
    let releaseBad!: (r: Response) => void;
    const badResponse = new Promise<Response>((resolve) => { releaseBad = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const q = new URL(url, 'http://x').searchParams.get('q');
      if (q === 'boom') return badResponse;
      return jsonResponse(200, pageDto([user('latest')], { total: 1, total_pages: 1 }));
    }));
    const badReq = admin.loadUsers({ q: 'boom' });
    await admin.loadUsers({ q: 'latest' });
    releaseBad(errorResponse(500, 'internal', 'boom'));
    await badReq;
    expect(admin.fdeErr).toBeNull();
    expect(admin.users.map((x) => x.login)).toEqual(['latest']);
  });

  it('refreshUsers 的过期响应：期间起了新搜索 ⇒ 刷新结果丢弃、页码不动', async () => {
    let releaseRefresh!: (r: Response) => void;
    const refreshResponse = new Promise<Response>((resolve) => { releaseRefresh = resolve; });
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      n += 1;
      if (n === 1) return refreshResponse;
      return jsonResponse(200, pageDto([user('searched')], { total: 1, total_pages: 1 }));
    }));
    const admin = useAdminStore();
    admin.usersQuery = 'x';
    admin.usersPage = 3;
    admin.usersPageSize = 20;

    const refreshReq = admin.refreshUsers(); // 轮询请求挂住
    await admin.loadUsers({ q: 'searched', page: 1, page_size: 20 }); // 期间的新搜索先回
    expect(admin.usersPage).toBe(1);

    releaseRefresh(jsonResponse(200, pageDto([user('stale')], {
      page: 3, page_size: 20, total: 137, total_pages: 7,
    })));
    await refreshReq;

    expect(admin.users.map((x) => x.login)).toEqual(['searched']);
    expect(admin.usersPage).toBe(1);
    expect(admin.usersTotal).toBe(1);
    expect(admin.usersQuery).toBe('searched');
  });

  it('loadKeyUsage 把响应里的 truncated 存进 store（true/false/缺键三态都按 `=== true` 落地）', async () => {
    const admin = useAdminStore();

    stubFetch(() => jsonResponse(200, { rows: [], truncated: true }));
    await admin.loadKeyUsage();
    expect(admin.keyUsageTruncated).toBe(true);

    stubFetch(() => jsonResponse(200, { rows: [], truncated: false }));
    await admin.loadKeyUsage();
    expect(admin.keyUsageTruncated).toBe(false);

    stubFetch(() => jsonResponse(200, { rows: [] })); // 旧后端缺键 ⇒ 不举旗
    await admin.loadKeyUsage();
    expect(admin.keyUsageTruncated).toBe(false);

    // 反向护栏：上一轮是 true，这一轮失败 ⇒ 不得继续举着旧旗
    stubFetch(() => jsonResponse(200, { rows: [], truncated: true }));
    await admin.loadKeyUsage();
    expect(admin.keyUsageTruncated).toBe(true);
    stubFetch(() => errorResponse(502, 'llm_gateway_error', '网关不可达'));
    await admin.loadKeyUsage();
    expect(admin.keyUsageTruncated).toBe(false);
  });
});

describe('loadVersionInfo 请求代次（#1213 评审返修）', () => {
  const versionBody = (name: string, page: number, totalPages: number) => ({
    server: { station: '1.0.0', revision: 'a'.repeat(40), builtAt: null, source: 'build-info' },
    platformEngine: { version: '2.0.0' },
    items: [{ name, agentVersion: '1.0.0' }],
    fdesPresent: true,
    pagination: { page, page_size: 10, total: totalPages * 10, total_pages: totalPages },
  });

  it('乱序响应：旧页（第 1 页）晚到 ⇒ 只保留最新页（第 2 页）的数据与页码，loading 不被旧请求提前关', async () => {
    let releaseOld!: (r: Response) => void;
    const oldResponse = new Promise<Response>((resolve) => { releaseOld = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const page = Number(new URL(url, 'http://x').searchParams.get('page'));
      if (page === 1) return oldResponse;
      return jsonResponse(200, versionBody('second-page', 2, 3));
    }));
    const admin = useAdminStore();

    const oldReq = admin.loadVersionInfo({ page: 1, page_size: 10 });
    await admin.loadVersionInfo({ page: 2, page_size: 10 });
    expect(admin.versionInfo?.fdes.map((x) => x.name)).toEqual(['second-page']);
    expect(admin.versionInfo?.pagination.page).toBe(2);
    expect(admin.versionInfoLoading).toBe(false);

    // 旧请求现在才回（带自己的条目与页码）——已被代次淘汰，一个字也不许写。
    releaseOld(jsonResponse(200, versionBody('first-page', 1, 3)));
    await oldReq;

    expect(admin.versionInfo?.fdes.map((x) => x.name)).toEqual(['second-page']);
    expect(admin.versionInfo?.pagination.page).toBe(2);
    expect(admin.versionInfoLoading).toBe(false);
  });

  it('过期请求 reject：不写 versionInfoErr、不提前清 versionInfoLoading', async () => {
    let releaseStale!: (r: Response) => void;
    let releaseLatest!: (r: Response) => void;
    const staleResponse = new Promise<Response>((resolve) => { releaseStale = resolve; });
    const latestResponse = new Promise<Response>((resolve) => { releaseLatest = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const page = Number(new URL(url, 'http://x').searchParams.get('page'));
      return page === 1 ? staleResponse : latestResponse;
    }));
    const admin = useAdminStore();

    const staleReq = admin.loadVersionInfo({ page: 1, page_size: 10 });
    const latestReq = admin.loadVersionInfo({ page: 2, page_size: 10 });
    expect(admin.versionInfoLoading).toBe(true);

    // 过期请求先失败：错不得上岸，loading 也不得被它关掉（当代请求还在飞）。
    releaseStale(errorResponse(500, 'internal', 'boom'));
    await staleReq;
    expect(admin.versionInfoErr).toBeNull();
    expect(admin.versionInfoLoading).toBe(true);

    releaseLatest(jsonResponse(200, versionBody('fresh', 2, 3)));
    await latestReq;
    expect(admin.versionInfo?.fdes.map((x) => x.name)).toEqual(['fresh']);
    expect(admin.versionInfoErr).toBeNull();
    expect(admin.versionInfoLoading).toBe(false);
  });
});

describe('loadGitHostOptions / loadGitHosts 的 loading 与错误（#1213 评审返修）', () => {
  it('loadGitHostOptions：请求期间 gitHostOptionsLoading 为 true，失败后置错并关 loading，重试成功后清错', async () => {
    let release!: (r: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    vi.stubGlobal('fetch', vi.fn(async () => pending));
    const admin = useAdminStore();

    const p = admin.loadGitHostOptions();
    expect(admin.gitHostOptionsLoading).toBe(true);
    release(errorResponse(500, 'internal', 'boom'));
    const err = await p;
    expect(err).toBeTruthy();
    expect(admin.gitHostOptionsErr).toBe(err);
    expect(admin.gitHostOptionsLoading).toBe(false);
    expect(admin.gitHostOptionsLoaded).toBe(false);

    stubFetch(() => jsonResponse(200, { items: [{ id: 'h1', name: 'gitea', provider: 'gitea', enabled: true, mode: 'minted' }] }));
    expect(await admin.loadGitHostOptions()).toBeNull();
    expect(admin.gitHostOptionsErr).toBeNull();
    expect(admin.gitHostOptionsLoaded).toBe(true);
    expect(admin.gitHostOptions.map((h) => h.id)).toEqual(['h1']);
    expect(admin.gitHostOptionsLoading).toBe(false);
  });

  it('loadGitHosts：请求期间 gitHostsLoading 为 true，过期响应不得提前关 loading', async () => {
    let releaseFirst!: (r: Response) => void;
    let releaseSecond!: (r: Response) => void;
    const first = new Promise<Response>((resolve) => { releaseFirst = resolve; });
    const second = new Promise<Response>((resolve) => { releaseSecond = resolve; });
    vi.stubGlobal('fetch', vi.fn(async () => first));
    const admin = useAdminStore();

    const req1 = admin.loadGitHosts({ page: 1 });
    expect(admin.gitHostsLoading).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => second));
    const req2 = admin.loadGitHosts({ page: 2 });

    releaseFirst(jsonResponse(200, { items: [], pagination: { page: 1, page_size: 10, total: 0, total_pages: 0 } }));
    await req1;
    expect(admin.gitHostsLoading).toBe(true);

    releaseSecond(jsonResponse(200, { items: [], pagination: { page: 2, page_size: 10, total: 20, total_pages: 2 } }));
    await req2;
    expect(admin.gitHostsLoading).toBe(false);
    expect(admin.gitHostsPage).toBe(2);
    expect(admin.gitHostsTotal).toBe(20);
  });
});
