// auth store 单测：mock fetch 覆盖 /api/me、login 两种成功形状（直通 / pending）、
// 合取多因素的 pending → submitTotp / submitEmailCode、错误分支与登出。
// #1214 片 2a：旧形状 `totp_required` / `email_code_required` / `second_factor_choice` 已删，
// 改成 `required` / `verified` 驱动（管理员勾了几项就得过几项）。
import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useAuthStore, afterLoginRoute } from './auth';
// issue #431：登出/会话过期必须触发「本轮用户结束」信号（收口三颗登出按钮）
import { setUserScopeResetListener } from '../lib/userScope';
// #449：断言文案时直接引用 locale（不手抄中文），并在每个用例前固定 zh-CN。
import { setLocale } from '../i18n';
import { zhCN } from '../i18n/locales/zh-CN';
// #449：换账号复位要跨到 workbench store（`resetForUserSwitch` 必须连带清 auth 的待决凭证）。
import { useWorkbenchStore } from './workbench';

const FDE_USER = {
  id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local',
};
const ADMIN_USER = {
  id: 'u0', login: 'root', display_name: 'Root', role: 'admin', role_id: 'r-admin', role_name: 'admin', is_admin: true, fde_name: null, auth_source: 'local',
};

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function fetchMock(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init);
  });
}

beforeEach(() => {
  setActivePinia(createPinia());
  // #449 的错误文案走 i18n（errors.*）⇒ 固定 zh-CN（jsdom 的 navigator.language 是 en-US，默认会被检测成 en）。
  setLocale('zh-CN');
});
afterEach(() => vi.unstubAllGlobals());

describe('ensureMe（boot 等价）', () => {
  it('已登录：200 user → 写入 user', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(200, { user: FDE_USER })));
    const auth = useAuthStore();
    await auth.ensureMe();
    expect(auth.user?.login).toBe('alice');
    expect(auth.ready).toBe(true);
  });

  it('未登录：401 → user 保持 null，ready 置位（守卫跳 /login）', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(401, { error: { code: 'unauthorized', message: 'unauthorized' } })));
    const auth = useAuthStore();
    await auth.ensureMe();
    expect(auth.user).toBeNull();
    expect(auth.ready).toBe(true);
  });

  it('403 同样视为未登录', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(403, { error: { code: 'forbidden', message: 'forbidden' } })));
    const auth = useAuthStore();
    await auth.ensureMe();
    expect(auth.user).toBeNull();
  });

  it('重复调用只打一次 /api/me', async () => {
    const fetchFn = fetchMock(() => jsonResponse(200, { user: FDE_USER }));
    vi.stubGlobal('fetch', fetchFn);
    const auth = useAuthStore();
    await auth.ensureMe();
    await auth.ensureMe();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe('login 第一步', () => {
  it('未注册 TOTP：直通 user（trim login），pendingToken 为空', async () => {
    const fetchFn = fetchMock((url, init) => {
      expect(url).toBe('/api/auth/login');
      expect(JSON.parse(String(init?.body))).toEqual({ login: 'alice', password: 'secret' });
      return jsonResponse(200, { status: 'authenticated', user: FDE_USER });
    });
    vi.stubGlobal('fetch', fetchFn);
    const auth = useAuthStore();
    auth.stage = 'methods';
    auth.preflightLogin = 'alice';
    auth.required = ['password'];
    await auth.login('  alice  ', 'secret');
    expect(auth.user?.login).toBe('alice');
    expect(auth.pendingToken).toBeNull();
    expect(auth.error).toBeNull();
  });

  it('还有因素没过 ⇒ 200 pending：pending_token 落进 pending 态（不算错误）', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(200, {
      status: 'pending', pending_token: 'ptok', expires_in: 120,
      required: ['password', 'totp'], verified: ['password'],
    })));
    const auth = useAuthStore();
    auth.required = ['password'];
    await auth.login('alice', 'secret');
    expect(auth.user).toBeNull();
    expect(auth.pendingToken).toBe('ptok');
    expect(auth.error).toBeNull();
  });

  it('401 invalid_credentials：展示服务端 message，且留在 methods、不清 preflight 给的 required', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(401, { error: { code: 'invalid_credentials', message: '用户名或口令错误' } })));
    const auth = useAuthStore();
    auth.stage = 'methods';
    auth.preflightLogin = 'alice';
    auth.required = ['password'];
    await auth.login('alice', 'wrong');
    expect(auth.user).toBeNull();
    expect(auth.error).toBe('用户名或口令错误');
    expect(auth.stage).toBe('methods');
    expect(auth.required).toEqual(['password']);
  });

  it('429 rate_limited：同样落 error', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(429, { error: { code: 'rate_limited', message: '尝试过于频繁，请稍后再试' } })));
    const auth = useAuthStore();
    auth.required = ['password'];
    await auth.login('alice', 'secret');
    expect(auth.error).toBe('尝试过于频繁，请稍后再试');
  });
});

describe('submitTotp 第二步', () => {
  it('成功：pending_token + code（trim）→ user，清 pendingToken', async () => {
    const fetchFn = fetchMock((url, init) => {
      expect(url).toBe('/api/auth/login/totp');
      expect(JSON.parse(String(init?.body))).toEqual({ pending_token: 'ptok', code: '123456' });
      return jsonResponse(200, { user: FDE_USER });
    });
    vi.stubGlobal('fetch', fetchFn);
    const auth = useAuthStore();
    auth.pendingToken = 'ptok';
    await auth.submitTotp(' 123456 ');
    expect(auth.user?.login).toBe('alice');
    expect(auth.pendingToken).toBeNull();
  });

  it('401 totp_invalid：错误落 error，pendingToken 保留（可重试，旧版语义）', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(401, { error: { code: 'totp_invalid', message: 'TOTP 校验失败' } })));
    const auth = useAuthStore();
    auth.pendingToken = 'ptok';
    await auth.submitTotp('000000');
    expect(auth.user).toBeNull();
    expect(auth.error).toBe('TOTP 校验失败');
    expect(auth.pendingToken).toBe('ptok');
  });

  it('401 pending_expired：清 pending 回第一步 + 本地化提示', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(401, { error: { code: 'pending_expired', message: 'pending_token 过期或已使用，请重新登录' } })));
    const auth = useAuthStore();
    auth.pendingToken = 'ptok';
    await auth.submitTotp('123456');
    expect(auth.pendingToken).toBeNull();
    expect(auth.error).toBe(zhCN.errors.pendingExpired);
  });
});

describe('backToLogin / logout', () => {
  it('backToLogin：清 pendingToken 与错误（第二步返回第一步）', async () => {
    const auth = useAuthStore();
    auth.pendingToken = 'ptok';
    auth.error = 'x';
    auth.backToLogin();
    expect(auth.pendingToken).toBeNull();
    expect(auth.error).toBeNull();
  });

  it('logout：POST /api/auth/logout 并清本地态', async () => {
    const fetchFn = fetchMock((url, init) => {
      expect(url).toBe('/api/auth/logout');
      expect(init?.method).toBe('POST');
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', fetchFn);
    const auth = useAuthStore();
    auth.user = FDE_USER;
    await auth.logout();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(auth.user).toBeNull();
  });

  it('logout 失败（会话已失效）也清本地态', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(401, { error: { code: 'unauthorized', message: 'unauthorized' } })));
    const auth = useAuthStore();
    auth.user = FDE_USER;
    await auth.logout();
    expect(auth.user).toBeNull();
  });
});

describe('afterLoginRoute（旧版语义）', () => {
  it('admin 且无 fde_name → /admin', () => {
    expect(afterLoginRoute(ADMIN_USER)).toBe('/admin');
  });
  it('普通 FDE → /', () => {
    expect(afterLoginRoute(FDE_USER)).toBe('/');
  });
  it('带 fde_name 的 admin（FDE 兼管理员）→ /', () => {
    expect(afterLoginRoute({ ...ADMIN_USER, fde_name: 'root' })).toBe('/');
  });
  // #648：判据只看「有没有工位」⇒ `role='fde'` 但 `fde_name` 为空的人登录后也不落工作台
  //（变异靶子：判据退回 `role === 'admin' && !fde_name` ⇒ 本格红，他一登录就吃 `/api/applications` 的 500）。
  it('#648 fde 且无 fde_name（第 ④ 类人）→ /admin（没工位就不该落工作台）', () => {
    expect(afterLoginRoute({ ...FDE_USER, fde_name: null })).toBe('/admin');
    expect(afterLoginRoute({ ...FDE_USER, fde_name: '' })).toBe('/admin');
  });
});

// ---- issue #431：登出收口——「本轮用户结束」只有 auth 知道，由它统一通知 ----
// 为什么不在三颗登出按钮里各自认领：`WorkbenchView` 只是其中一颗（另外两颗是管理台顶栏与强制改密
// 屏），漏一颗的代价是上一个账号的 EventSource 带着死会话无限重连（`useEventStream.ts:467` 的
// 「自动重连」在这里不是特性而是漏点）。
describe('#431 auth 触发用户 scope 复位', () => {
  afterEach(() => setUserScopeResetListener(null));

  it('logout：**在发请求之前**就通知（SSE 不能等服务端回包）', async () => {
    const order: string[] = [];
    setUserScopeResetListener(() => order.push('reset'));
    vi.stubGlobal('fetch', fetchMock(() => {
      order.push('fetch');
      return new Response(null, { status: 204 });
    }));
    const auth = useAuthStore();
    auth.user = FDE_USER;
    await auth.logout();
    expect(order).toEqual(['reset', 'fetch']);
  });

  it('logout 失败（会话已死）同样通知——收摊不依赖服务端是否撤销成功', async () => {
    let notified = 0;
    setUserScopeResetListener(() => { notified += 1; });
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(401, { error: { code: 'unauthorized', message: 'unauthorized' } })));
    const auth = useAuthStore();
    auth.user = FDE_USER;
    await auth.logout();
    expect(notified).toBe(1);
  });

  it('forgetExpiredSession（改密时撞 401 ⇒ 回登录页重登）也通知', () => {
    let notified = 0;
    setUserScopeResetListener(() => { notified += 1; });
    const auth = useAuthStore();
    auth.user = FDE_USER;
    auth.forgetExpiredSession();
    expect(notified).toBe(1);
    expect(auth.user).toBeNull();
  });

  it('没有接线时静默（没进过工作台就没有要收的摊）', async () => {
    setUserScopeResetListener(null);
    vi.stubGlobal('fetch', fetchMock(() => new Response(null, { status: 204 })));
    const auth = useAuthStore();
    auth.user = FDE_USER;
    await expect(auth.logout()).resolves.toBeUndefined();
  });
});

// ---- issue #449：登录第二步的另一条通道——邮箱验证码（portal.md §2.2/§2.3a/§2.3b）----
// 断言口径：只碰**对外可观察的状态**（factor / pendingToken / emailHint / sendFailed / cooldownSeconds /
// error 文案 / 发出去的请求体），不碰内部实现细节。
// ---------------------------------------------------------------------------
// #1214 片 2a（合取多因素）：pending / required / verified
// ---------------------------------------------------------------------------

const PENDING_ALL = {
  status: 'pending',
  pending_token: 'ptok',
  expires_in: 300,
  required: ['password', 'email_code', 'totp'],
  verified: ['password'],
  email_hint: 'a***@e***.com',
  email_code_ttl_seconds: 600,
  email_deferred: true,
};

describe('#1214 第一步：直通 / pending 两种成功形状', () => {
  it('pending：照抄 required / verified 与 email_* 字段，第一步一封邮件都不发', async () => {
    const fetchFn = fetchMock((url) => {
      expect(url).toBe('/api/auth/login');
      return jsonResponse(200, PENDING_ALL);
    });
    vi.stubGlobal('fetch', fetchFn);
    const auth = useAuthStore();
    await auth.login('alice', 'secret');
    expect(auth.user).toBeNull();
    expect(auth.pendingToken).toBe('ptok');
    expect(auth.required).toEqual(['password', 'email_code', 'totp']);
    expect(auth.verified).toEqual(['password']);
    expect(auth.emailHint).toBe('a***@e***.com');
    expect(auth.emailCodeTtlSeconds).toBe(600);
    expect(auth.emailSent).toBe(false); // 合取模型：第一步零发信
    expect(auth.missingFactors).toEqual(['email_code', 'totp']);
    expect(fetchFn).toHaveBeenCalledTimes(1); // 连一次 resend 都没打
  });

  it('直通（required 恰为 [password]）：authenticated + user，pending 态清空', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(200, { status: 'authenticated', password_change_required: false, user: FDE_USER })));
    const auth = useAuthStore();
    auth.pendingToken = 'old';
    auth.required = ['password', 'totp'];
    auth.verified = ['password'];
    await auth.login('alice', 'secret');
    expect(auth.user?.login).toBe('alice');
    expect(auth.pendingToken).toBeNull();
    expect(auth.required).toEqual([]);
    expect(auth.verified).toEqual([]);
    expect(auth.missingFactors).toEqual([]);
    // #1220：进了会话就回 identify，preflight 阶段收摊
    expect(auth.stage).toBe('identify');
    expect(auth.preflightLogin).toBe('');
  });

  it('免口令：口令为空串时**照发** password:""（判据全在服务端）', async () => {
    const fetchFn = fetchMock((url, init) => {
      expect(url).toBe('/api/auth/login');
      expect(JSON.parse(String(init?.body))).toEqual({ login: 'alice', password: '' });
      return jsonResponse(200, { status: 'authenticated', password_change_required: false, user: FDE_USER });
    });
    vi.stubGlobal('fetch', fetchFn);
    const auth = useAuthStore();
    auth.required = ['totp']; // 免口令：required 不含 password ⇒ 即便有口令也不发
    await auth.login('alice', '');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(auth.user?.login).toBe('alice');
  });

  it('免口令被拒（管理台 host / 未配 portalPublicBaseUrl / must_change_password）：401 invalid_credentials', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(401, { error: { code: 'invalid_credentials', message: '登录名或口令不正确' } })));
    const auth = useAuthStore();
    await auth.login('alice', '');
    expect(auth.user).toBeNull();
    expect(auth.pendingToken).toBeNull();
    expect(auth.error).toBe('登录名或口令不正确');
  });

  it('503 email_channel_unavailable：服务端 message 原样展示，停在第一步', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(503, { error: { code: 'email_channel_unavailable', message: '邮件通道当前不可用，请联系管理员' } })));
    const auth = useAuthStore();
    await auth.login('alice', 'secret');
    expect(auth.pendingToken).toBeNull();
    expect(auth.user).toBeNull();
    expect(auth.error).toBe('邮件通道当前不可用，请联系管理员');
  });

  it('#1214 合取：required 原样照抄（不排序、不裁未知值）', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(200, {
      status: 'pending', pending_token: 'p2', required: ['totp', 'password'], verified: [],
    })));
    const auth = useAuthStore();
    await auth.login('alice', 'secret');
    expect(auth.required).toEqual(['totp', 'password']);
    expect(auth.missingFactors).toEqual(['totp', 'password']);
  });

  it('重新提交口令清掉上一轮的 pending 残留（含 verified / 冷却），但保留 preflight 给的 required', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(401, { error: { code: 'invalid_credentials', message: '口令错' } })));
    const auth = useAuthStore();
    auth.stage = 'methods';
    auth.preflightLogin = 'alice';
    auth.required = ['password', 'totp'];
    auth.pendingToken = 'ptok';
    auth.verified = ['password'];
    auth.emailHint = 'a***@e***.com';
    auth.cooldownSeconds = 60;
    auth.sendFailed = true;
    await auth.login('alice', 'wrong');
    expect(auth.pendingToken).toBeNull();
    // #1220：required 是 preflight 给的，login 失败不把它清掉（留在 methods 还有表单要看）
    expect(auth.required).toEqual(['password', 'totp']);
    expect(auth.verified).toEqual([]);
    expect(auth.emailHint).toBeNull();
    expect(auth.cooldownSeconds).toBe(0);
    expect(auth.sendFailed).toBe(false);
  });
});

describe('#1214 第二步 submitEmailCode / submitTotp（还没过齐 ⇒ 200 pending）', () => {
  function pendingAuth(required: string[], verified: string[]) {
    const auth = useAuthStore();
    auth.pendingToken = 'ptok';
    auth.required = required;
    auth.verified = verified;
    return auth;
  }

  it('submitEmailCode 过齐：200 {user} → 建会话，pending 态全清', async () => {
    const fetchFn = fetchMock((url, init) => {
      expect(url).toBe('/api/auth/login/email-code');
      expect(JSON.parse(String(init?.body))).toEqual({ pending_token: 'ptok', code: '123456' });
      return jsonResponse(200, { password_change_required: false, user: FDE_USER });
    });
    vi.stubGlobal('fetch', fetchFn);
    const auth = pendingAuth(['password', 'email_code'], ['password']);
    await auth.submitEmailCode(' 123456 ');
    expect(auth.user?.login).toBe('alice');
    expect(auth.pendingToken).toBeNull();
    expect(auth.required).toEqual([]);
    expect(auth.verified).toEqual([]);
  });

  it('submitEmailCode 还没过齐（还有 TOTP）：200 pending，不建会话，verified 前进一项', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(200, {
      status: 'pending',
      pending_token: 'ptok',
      required: ['password', 'email_code', 'totp'],
      verified: ['password', 'email_code'],
    })));
    const auth = pendingAuth(['password', 'email_code', 'totp'], ['password']);
    await auth.submitEmailCode('123456');
    expect(auth.user).toBeNull();
    expect(auth.pendingToken).toBe('ptok');
    expect(auth.verified).toEqual(['password', 'email_code']);
    expect(auth.missingFactors).toEqual(['totp']);
    expect(auth.error).toBeNull(); // 还没过齐不是错误
  });

  it('submitTotp 还没过齐（还缺邮箱码）：200 pending 接着补下一项', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(200, {
      status: 'pending',
      pending_token: 'ptok',
      required: ['password', 'email_code', 'totp'],
      verified: ['password', 'totp'],
      email_hint: 'a***@e***.com',
      email_code_ttl_seconds: 600,
    })));
    const auth = pendingAuth(['password', 'email_code', 'totp'], ['password']);
    await auth.submitTotp('654321');
    expect(auth.user).toBeNull();
    expect(auth.verified).toEqual(['password', 'totp']);
    expect(auth.missingFactors).toEqual(['email_code']);
    expect(auth.emailHint).toBe('a***@e***.com');
  });

  it('submitTotp 401 totp_invalid：留在 pending 可重试，错误落 error', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(401, { error: { code: 'totp_invalid', message: 'TOTP 校验失败' } })));
    const auth = pendingAuth(['password', 'totp'], ['password']);
    await auth.submitTotp('000000');
    expect(auth.user).toBeNull();
    expect(auth.pendingToken).toBe('ptok');
    expect(auth.error).toBe('TOTP 校验失败');
  });

  it('submitEmailCode 401 email_code_invalid：留在 pending 可重发 + 本地化文案', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(401, { error: { code: 'email_code_invalid', message: 'email_code_invalid' } })));
    const auth = pendingAuth(['password', 'email_code'], ['password']);
    await auth.submitEmailCode('000000');
    expect(auth.pendingToken).toBe('ptok');
    expect(auth.error).toBe(zhCN.errors.emailCodeInvalid);
  });

  it('401 pending_expired（含策略变更）：清 pending 回第一步 + 提示', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(401, { error: { code: 'pending_expired', message: 'pending 已过期' } })));
    const auth = pendingAuth(['password', 'email_code'], ['password']);
    await auth.submitEmailCode('123456');
    expect(auth.pendingToken).toBeNull();
    expect(auth.required).toEqual([]);
    expect(auth.verified).toEqual([]);
    expect(auth.error).toBe(zhCN.errors.pendingExpired);
    expect(auth.stage).toBe('identify');
  });

  it('submitTotp 401 pending_expired：同样清 pending（回第一步）', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(401, { error: { code: 'pending_expired', message: 'pending 已过期' } })));
    const auth = pendingAuth(['password', 'totp'], ['password']);
    await auth.submitTotp('123456');
    expect(auth.pendingToken).toBeNull();
    expect(auth.required).toEqual([]);
    expect(auth.verified).toEqual([]);
    expect(auth.error).toBe(zhCN.errors.pendingExpired);
  });

  it('429 rate_limited：Retry-After 变成可显示的秒数（pending 保留）', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(429, {
      error: { code: 'rate_limited', message: '请稍后再试', retryable: true },
    }, { 'Retry-After': '42' })));
    const auth = pendingAuth(['password', 'email_code'], ['password']);
    await auth.submitEmailCode('123456');
    expect(auth.cooldownSeconds).toBe(42);
    expect(auth.pendingToken).toBe('ptok');
  });

  it('受限会话旗标：过齐发会话时落 password_change_required', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(200, { password_change_required: true, user: { ...FDE_USER, must_change_password: true } })));
    const auth = pendingAuth(['password', 'totp'], ['password']);
    await auth.submitTotp('123456');
    expect(auth.passwordChangeRequired).toBe(true);
  });
});

describe('#1214 resendEmailCode / requestEmailCode', () => {
  function pendingEmailAuth() {
    const auth = useAuthStore();
    auth.pendingToken = 'ptok-mail';
    auth.required = ['password', 'email_code'];
    auth.verified = ['password'];
    auth.emailHint = 'a***@e***.com';
    return auth;
  }

  it('成功：resend_after → 冷却秒数、emailSent=true，并清掉 sendFailed', async () => {
    const fetchFn = fetchMock((url, init) => {
      expect(url).toBe('/api/auth/login/email-code/resend');
      expect(JSON.parse(String(init?.body))).toEqual({ pending_token: 'ptok-mail' });
      return jsonResponse(200, { expires_in: 600, resend_after: 60, email_code_ttl_seconds: 600 });
    });
    vi.stubGlobal('fetch', fetchFn);
    const auth = pendingEmailAuth();
    auth.sendFailed = true;
    await auth.resendEmailCode();
    expect(auth.cooldownSeconds).toBe(60);
    expect(auth.sendFailed).toBe(false);
    expect(auth.emailSent).toBe(true);
    expect(auth.emailCodeTtlSeconds).toBe(600);
    expect(auth.error).toBeNull();
    expect(auth.pendingToken).toBe('ptok-mail');
  });

  it('429 冷却中：Retry-After → 冷却秒数（pending 保留）', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(429, {
      error: { code: 'rate_limited', message: '请稍后再试', retryable: true },
    }, { 'Retry-After': '37' })));
    const auth = pendingEmailAuth();
    await auth.resendEmailCode();
    expect(auth.cooldownSeconds).toBe(37);
    expect(auth.pendingToken).toBe('ptok-mail');
  });

  it('503 email_send_failed：标记 sendFailed 且不设冷却（按钮回「重新发送」）', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(503, {
      error: { code: 'email_send_failed', message: '验证码邮件发送失败，请稍后重试', retryable: true },
    }, { 'Retry-After': '5' })));
    const auth = pendingEmailAuth();
    await auth.resendEmailCode();
    expect(auth.sendFailed).toBe(true);
    expect(auth.cooldownSeconds).toBe(0);
    expect(auth.pendingToken).toBe('ptok-mail'); // 令牌不作废，可立刻再点
    expect(auth.error).toBe(zhCN.errors.emailSendFailed);
  });

  it('401 pending_expired：清 pending 回第一步', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(401, {
      error: { code: 'pending_expired', message: 'pending_token 过期或已使用，请重新登录' },
    })));
    const auth = pendingEmailAuth();
    await auth.resendEmailCode();
    expect(auth.pendingToken).toBeNull();
    expect(auth.required).toEqual([]);
    expect(auth.error).toBe(zhCN.errors.pendingExpired);
  });

  it('resend 需要 pending：没有 pendingToken 时 requestEmailCode 一个请求都不发', async () => {
    const fetchFn = fetchMock(() => jsonResponse(200, { resend_after: 60 }));
    vi.stubGlobal('fetch', fetchFn);
    const auth = useAuthStore();
    await auth.requestEmailCode();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(auth.emailSent).toBe(false);
  });

  it('有 pending 时 requestEmailCode 恰好发一封（带手上这枚 pending）', async () => {
    const fetchFn = fetchMock((url, init) => {
      expect(url).toBe('/api/auth/login/email-code/resend');
      expect(JSON.parse(String(init?.body))).toEqual({ pending_token: 'ptok-mail' });
      return jsonResponse(200, { resend_after: 60 });
    });
    vi.stubGlobal('fetch', fetchFn);
    const auth = pendingEmailAuth();
    await auth.requestEmailCode();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(auth.emailSent).toBe(true);
    expect(auth.cooldownSeconds).toBe(60);
  });

  it('已发过 ⇒ requestEmailCode 是空操作（不重复发信）', async () => {
    const fetchFn = fetchMock(() => jsonResponse(200, { resend_after: 60 }));
    vi.stubGlobal('fetch', fetchFn);
    const auth = pendingEmailAuth();
    auth.emailSent = true;
    await auth.requestEmailCode();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('tickCooldown：每秒递减，到 0 停住（不为负）', () => {
    const auth = useAuthStore();
    auth.cooldownSeconds = 2;
    auth.tickCooldown();
    expect(auth.cooldownSeconds).toBe(1);
    auth.tickCooldown();
    expect(auth.cooldownSeconds).toBe(0);
    auth.tickCooldown();
    expect(auth.cooldownSeconds).toBe(0);
  });
});

// #428/#431 的纪律：pending 是**上一个人**的凭证——留着就会被下一个人拿去撞第二步端点。
describe('#1214 换账号复位清第二步状态', () => {
  it('logout：pendingToken/required/verified/sendFailed/冷却/emailHint 一并清', async () => {
    vi.stubGlobal('fetch', fetchMock(() => new Response(null, { status: 204 })));
    const auth = useAuthStore();
    auth.user = FDE_USER;
    auth.pendingToken = 'ptok';
    auth.required = ['password', 'totp'];
    auth.verified = ['password'];
    auth.emailHint = 'a***@e***.com';
    auth.sendFailed = true;
    auth.cooldownSeconds = 60;
    await auth.logout();
    expect(auth.pendingToken).toBeNull();
    expect(auth.required).toEqual([]);
    expect(auth.verified).toEqual([]);
    expect(auth.emailHint).toBeNull();
    expect(auth.sendFailed).toBe(false);
    expect(auth.cooldownSeconds).toBe(0);
  });

  it('forgetExpiredSession（会话已死）同样清', () => {
    const auth = useAuthStore();
    auth.pendingToken = 'ptok';
    auth.required = ['password', 'email_code'];
    auth.verified = ['password'];
    auth.sendFailed = true;
    auth.cooldownSeconds = 60;
    auth.forgetExpiredSession();
    expect(auth.pendingToken).toBeNull();
    expect(auth.required).toEqual([]);
    expect(auth.verified).toEqual([]);
    expect(auth.sendFailed).toBe(false);
    expect(auth.cooldownSeconds).toBe(0);
  });

  it('工作台换账号复位（resetForUserSwitch）连带清掉 auth 的第二步状态', () => {
    const auth = useAuthStore();
    auth.pendingToken = 'ptok';
    auth.required = ['password', 'email_code'];
    auth.verified = ['password'];
    auth.emailHint = 'a***@e***.com';
    auth.sendFailed = true;
    auth.cooldownSeconds = 60;
    useWorkbenchStore().resetForUserSwitch();
    expect(auth.pendingToken).toBeNull();
    expect(auth.required).toEqual([]);
    expect(auth.verified).toEqual([]);
    expect(auth.emailHint).toBeNull();
    expect(auth.sendFailed).toBe(false);
    expect(auth.cooldownSeconds).toBe(0);
  });
});

// ---- #1220 片 2：identifier-first 前端状态机 ----
describe('#1220 identifier-first：preflight 与 required 驱动', () => {
  it('preflight 成功：POST {login(trim)} → stage=methods、required 照抄、TTL 收下、pending 残留清空', async () => {
    const fetchFn = fetchMock((url, init) => {
      expect(url).toBe('/api/auth/login/preflight');
      expect(JSON.parse(String(init?.body))).toEqual({ login: 'alice' });
      return jsonResponse(200, { required: ['password', 'email_code'], email_code_ttl_seconds: 600 });
    });
    vi.stubGlobal('fetch', fetchFn);
    const auth = useAuthStore();
    auth.pendingToken = 'old';
    auth.verified = ['password'];
    auth.emailSent = true;
    auth.sendFailed = true;
    auth.cooldownSeconds = 30;
    auth.error = '旧错误';
    await auth.preflight('  alice  ');
    expect(auth.stage).toBe('methods');
    expect(auth.preflightLogin).toBe('alice');
    expect(auth.required).toEqual(['password', 'email_code']);
    expect(auth.emailCodeTtlSeconds).toBe(600);
    expect(auth.pendingToken).toBeNull();
    expect(auth.verified).toEqual([]);
    expect(auth.emailSent).toBe(false);
    expect(auth.sendFailed).toBe(false);
    expect(auth.cooldownSeconds).toBe(0);
    expect(auth.error).toBeNull();
  });

  it('preflight 400 validation_failed：留在 identify、错误走 loginErrorText', async () => {
    vi.stubGlobal('fetch', fetchMock(() =>
      jsonResponse(400, { error: { code: 'validation_failed', message: '登录名不能为空' } })));
    const auth = useAuthStore();
    await auth.preflight('   ');
    expect(auth.stage).toBe('identify');
    expect(auth.required).toEqual([]);
    expect(auth.error).toBe('登录名不能为空');
  });

  it('preflight 429 rate_limited：留在 identify，Retry-After 落成冷却秒数（不新造状态）', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(429, {
      error: { code: 'rate_limited', message: '尝试过于频繁', retryable: true },
    }, { 'Retry-After': '25' })));
    const auth = useAuthStore();
    await auth.preflight('alice');
    expect(auth.stage).toBe('identify');
    expect(auth.cooldownSeconds).toBe(25);
    expect(auth.error).toBe('尝试过于频繁');
  });

  it('pending 响应的 required 覆盖 preflight 给的 required', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(200, {
      status: 'pending', pending_token: 'ptok', required: ['password', 'totp'], verified: ['password'],
    })));
    const auth = useAuthStore();
    auth.stage = 'methods';
    auth.preflightLogin = 'alice';
    auth.required = ['password'];
    await auth.login('alice', 'secret');
    expect(auth.required).toEqual(['password', 'totp']);
  });

  it('missingFactors 不要求 pendingToken：methods 未建 pending 时缺全部', () => {
    const auth = useAuthStore();
    auth.stage = 'methods';
    auth.required = ['password', 'email_code'];
    expect(auth.pendingToken).toBeNull();
    expect(auth.missingFactors).toEqual(['password', 'email_code']);
  });

  it('password 只在 required 含 password 时提交（不含 ⇒ 即便填了口令也发空串）', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', fetchMock((url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return jsonResponse(200, { status: 'pending', pending_token: 'ptok', required: ['totp'], verified: [] });
    }));
    const auth = useAuthStore();
    auth.stage = 'methods';
    auth.required = ['totp'];
    await auth.login('alice', 'should-not-be-sent');
    expect(bodies).toEqual([{ login: 'alice', password: '' }]);
  });

  it('resetAll：回 identify 并清掉 preflightLogin / required / pending / 错误 / TTL', () => {
    const auth = useAuthStore();
    auth.stage = 'methods';
    auth.preflightLogin = 'alice';
    auth.required = ['password', 'email_code'];
    auth.pendingToken = 'ptok';
    auth.verified = ['password'];
    auth.emailHint = 'a***@e***.com';
    auth.emailCodeTtlSeconds = 600;
    auth.emailSent = true;
    auth.emailSending = true;
    auth.sendFailed = true;
    auth.cooldownSeconds = 60;
    auth.error = 'x';
    auth.resetAll();
    expect(auth.stage).toBe('identify');
    expect(auth.preflightLogin).toBe('');
    expect(auth.required).toEqual([]);
    expect(auth.verified).toEqual([]);
    expect(auth.pendingToken).toBeNull();
    expect(auth.emailHint).toBeNull();
    expect(auth.emailCodeTtlSeconds).toBeNull();
    expect(auth.emailSent).toBe(false);
    expect(auth.emailSending).toBe(false);
    expect(auth.sendFailed).toBe(false);
    expect(auth.cooldownSeconds).toBe(0);
    expect(auth.error).toBeNull();
  });
});
