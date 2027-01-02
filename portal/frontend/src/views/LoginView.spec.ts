// 登录组件交互单测 #1220 identifier-first：识别步（下一步触发 preflight / 错误展示）、
// 按 `required` 渲染必填项表单（无勾选框）、一次点击串联（口令+TOTP / 仅 TOTP 免口令 / 口令+邮箱码）、
// 缺项提示与聚焦、发送验证码先建 pending、口令错不调 resend、换账号清态、管理台入口提示与 guardEntryRole、
// 忘记口令面板不回归、i18n 成对。
// issue #101 P1：装配真实 i18n（不 mock t()），默认注入 zh-CN，中文断言不变；新增切 en 的用例。
import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory } from 'vue-router';
import LoginView from './LoginView.vue';
import LocaleSwitch from '../components/LocaleSwitch.vue';
import { createAppRouter } from '../router';
import { useAuthStore } from '../stores/auth';
import { i18n, setLocale } from '../i18n';
import { zhCN } from '../i18n/locales/zh-CN';
import { en } from '../i18n/locales/en';
import type { AuthUser } from '../stores/auth';
import { nextRouteLanding } from '../test-utils/navigation';

enableAutoUnmount(afterEach);
// #449 结构判据：同一份源码文本（vite `?raw` 构建期读盘，jsdom 下不依赖 node 内建）。
import loginViewSource from './LoginView.vue?raw';

const FDE_USER = {
  id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local',
} as AuthUser;
const ADMIN_USER = {
  id: 'u0', login: 'root', display_name: 'Root', role: 'admin', role_id: 'r-admin', role_name: 'admin', is_admin: true, fde_name: null, auth_source: 'local',
} as AuthUser;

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

async function mountLogin() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = createAppRouter(createMemoryHistory());
  router.push('/login');
  await router.isReady();
  const wrapper = mount(LoginView, {
    global: { plugins: [pinia, router, i18n] },
  });
  return { wrapper, router, auth: useAuthStore() };
}

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
  vi.unstubAllGlobals();
});
afterEach(() => vi.unstubAllGlobals());

const PREFLIGHT_PASSWORD_TOTP = { required: ['password', 'totp'] };
const PREFLIGHT_ONLY_TOTP = { required: ['totp'] };
const PREFLIGHT_PASSWORD_EMAIL = { required: ['password', 'email_code'], email_code_ttl_seconds: 600 };

const PENDING_TOTP = {
  status: 'pending', pending_token: 'ptok', expires_in: 300,
  required: ['password', 'totp'], verified: ['password'],
};
const PENDING_EMAIL = {
  status: 'pending', pending_token: 'ptok-mail', expires_in: 600,
  required: ['password', 'email_code'], verified: ['password'],
  email_hint: 'a***@e***.com', email_code_ttl_seconds: 600, email_deferred: true,
};

type Wrapper = Awaited<ReturnType<typeof mountLogin>>['wrapper'];

/**
 * 只关心登录链路的 fetch 桩：`/api/site` 404、`/api/me` 401（路由守卫的「未登录」探测）先挡掉，
 * 其余交给 `inner`——免得把探测请求记进调用序列里。
 */
function loginFetch(inner: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return fetchMock((url, init) => {
    if (url.includes('/api/site')) return jsonResponse(404, {});
    if (url.includes('/api/me')) return jsonResponse(401, { error: { code: 'unauthorized', message: 'no session' } });
    return inner(url, init);
  });
}

/** 识别步：填登录名 → 点「下一步」（preflight）→ 进入 methods 阶段。 */
async function goToMethods(wrapper: Wrapper, loginName = 'alice') {
  await wrapper.find('#loginName').setValue(loginName);
  await wrapper.find('form').trigger('submit.prevent');
  await flushPromises();
}

describe('#1220 identifier-first：识别步（identify）', () => {
  it('默认只显示登录名与「下一步」：口令/码输入框与任何勾选框都不在场', async () => {
    const { wrapper, auth } = await mountLogin();
    expect(auth.stage).toBe('identify');
    expect(wrapper.find('#loginName').exists()).toBe(true);
    expect(wrapper.find('[data-test="login-next"]').text()).toBe('下一步');
    expect(wrapper.find('#loginPass').exists()).toBe(false);
    expect(wrapper.find('#totpCode').exists()).toBe(false);
    expect(wrapper.find('#emailCode').exists()).toBe(false);
    for (const needle of ['method-password', 'method-email-code', 'method-totp', 'login-methods']) {
      expect(wrapper.find(`[data-test="${needle}"]`).exists(), needle).toBe(false);
    }
    expect(wrapper.find('[data-test="forgot-password-link"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="factor-switch"]').exists()).toBe(false);
    // 新两步形态下登录页**没有任何勾选框**（哪些因素要过全由服务端 `required` 决定）。
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(0);
    expect(wrapper.findAll('[role="checkbox"]')).toHaveLength(0);
  });

  it('「下一步」触发 POST /api/auth/login/preflight {login(trim)}；成功进 methods', async () => {
    const fetchFn = loginFetch((url, init) => {
      if (url.includes('/api/auth/login/preflight')) {
        expect(JSON.parse(String(init?.body))).toEqual({ login: 'alice' });
        return jsonResponse(200, PREFLIGHT_PASSWORD_TOTP);
      }
      return jsonResponse(404, {});
    });
    vi.stubGlobal('fetch', fetchFn);
    const { wrapper, auth } = await mountLogin();
    await wrapper.find('#loginName').setValue('  alice  ');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(auth.stage).toBe('methods');
    expect(auth.preflightLogin).toBe('alice');
    expect(wrapper.find('[data-test="login-preflight-login"]').text()).toBe('alice');
    expect(wrapper.find('[data-test="login-methods-title"]').text()).toBe(zhCN.login.methodsTitle);
    expect(wrapper.find('[data-test="login-change-account"]').text()).toBe('换账号');
    expect(wrapper.find('#loginName').exists()).toBe(false);
  });

  it('preflight 失败（400）：留在 identify，错误展示在 role="alert"', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => (
      url.includes('/api/auth/login/preflight')
        ? jsonResponse(400, { error: { code: 'validation_failed', message: '登录名不能为空' } })
        : jsonResponse(404, {})
    )));
    const { wrapper, auth, router } = await mountLogin();
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(auth.stage).toBe('identify');
    expect(wrapper.find('[role="alert"]').text()).toBe('登录名不能为空');
    expect(wrapper.find('#loginName').exists()).toBe(true);
    expect(wrapper.find('#loginPass').exists()).toBe(false);
    expect(router.currentRoute.value.path).toBe('/login');
  });
});

describe('#1220 三种 required 组合渲染不同表单（无勾选框）', () => {
  it('required 含 password ⇒ 只渲染口令框', async () => {
    vi.stubGlobal('fetch', loginFetch(() => jsonResponse(200, { required: ['password'] })));
    const { wrapper } = await mountLogin();
    await goToMethods(wrapper);
    expect(wrapper.find('#loginPass').exists()).toBe(true);
    expect(wrapper.find('#totpCode').exists()).toBe(false);
    expect(wrapper.find('#emailCode').exists()).toBe(false);
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(0);
  });

  it('required 只含 totp ⇒ 只渲染 TOTP 码框（无口令框），提示原样', async () => {
    vi.stubGlobal('fetch', loginFetch(() => jsonResponse(200, PREFLIGHT_ONLY_TOTP)));
    const { wrapper } = await mountLogin();
    await goToMethods(wrapper);
    expect(wrapper.find('#loginPass').exists()).toBe(false);
    expect(wrapper.find('#totpCode').exists()).toBe(true);
    expect(wrapper.find('#emailCode').exists()).toBe(false);
    expect(wrapper.find('[data-test="totp-block"]').text()).toContain(zhCN.login.totpHint);
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(0);
  });

  it('required 含 password + email_code ⇒ 口令框 + 邮箱码块（含 TTL 提示与发送按钮）', async () => {
    vi.stubGlobal('fetch', loginFetch(() => jsonResponse(200, PREFLIGHT_PASSWORD_EMAIL)));
    const { wrapper } = await mountLogin();
    await goToMethods(wrapper);
    expect(wrapper.find('#loginPass').exists()).toBe(true);
    expect(wrapper.find('#emailCode').exists()).toBe(true);
    expect(wrapper.find('#totpCode').exists()).toBe(false);
    expect(wrapper.find('#emailResend').text()).toBe('发送验证码');
    expect(wrapper.find('[data-test="emailCodeTtl"]').text()).toBe('验证码 10 分钟内有效。');
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(0);
  });
});

// ⚠ 超时口径（#830 既有裁定，见 `router.spec.ts:5-15`）：本 describe 里落地的用例会真导航落到工作台 `/`
// （懒加载路由块 + 整棵子树首次渲染，实测冷启动 ~3.1s），吃 vitest 默认 **5s** ⇒ 机器被抢 CPU 时
// `Test timed out in 5000ms` 假红（#1242 取证：36 忙等满载下这条实测 5981ms，断言当时并未失败）。
// ⇒ 只给这一类用例显式 `{ timeout: 20_000 }`；**不许**搬到轻用例上，也**不许**改 `vite.config.ts`
// 的全局 `testTimeout` 绕过（#830 明确否掉：那会把真卡死的诊断时间一并拉长）。
describe('#1220 一次点击串联与免口令', { timeout: 20_000 }, () => {
  it('口令 → TOTP：两发都过才落地', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', loginFetch((url, init) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_PASSWORD_TOTP);
      if (url.includes('/api/auth/login/totp')) {
        seen.push('totp');
        expect(JSON.parse(String(init?.body))).toEqual({ pending_token: 'ptok', code: '123456' });
        return jsonResponse(200, { password_change_required: false, user: FDE_USER });
      }
      seen.push('login');
      expect(JSON.parse(String(init?.body))).toEqual({ login: 'alice', password: 'secret' });
      return jsonResponse(200, PENDING_TOTP);
    }));
    const { wrapper, router, auth } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('#totpCode').setValue('123456');
    const landed = nextRouteLanding(router);
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(seen).toEqual(['login', 'totp']);
    expect(await landed).toBe('/shelf');
    expect(auth.user?.login).toBe('alice');
  });

  it('仅 TOTP（免口令）：required 不含 password ⇒ login 发空串', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', loginFetch((url, init) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_ONLY_TOTP);
      bodies.push(String(init?.body));
      if (url.includes('/api/auth/login/totp')) {
        return jsonResponse(200, { password_change_required: false, user: FDE_USER });
      }
      return jsonResponse(200, {
        status: 'pending', pending_token: 'ptok', expires_in: 300,
        required: ['totp'], verified: [],
      });
    }));
    const { wrapper, router, auth } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#totpCode').setValue('654321');
    const landed = nextRouteLanding(router);
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(bodies[0]).toBe(JSON.stringify({ login: 'alice', password: '' }));
    expect(bodies[1]).toBe(JSON.stringify({ pending_token: 'ptok', code: '654321' }));
    expect(await landed).toBe('/shelf');
    expect(auth.user?.login).toBe('alice');
  });

  it('口令 + 邮箱码：一次点击也串完（先 login 拿 pending，再提交码）', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', loginFetch((url, init) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_PASSWORD_EMAIL);
      if (url.includes('/api/auth/login/email-code')) {
        seen.push('email-code');
        expect(JSON.parse(String(init?.body))).toEqual({ pending_token: 'ptok-mail', code: '246810' });
        return jsonResponse(200, { password_change_required: false, user: FDE_USER });
      }
      seen.push('login');
      return jsonResponse(200, PENDING_EMAIL);
    }));
    const { wrapper, router, auth } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('#emailCode').setValue('246810');
    const landed = nextRouteLanding(router);
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(seen).toEqual(['login', 'email-code']);
    expect(await landed).toBe('/shelf');
    expect(auth.user?.login).toBe('alice');
  });

  it('直通（required 恰为 [password]）：跳到工作台 /', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, { required: ['password'] });
      return jsonResponse(200, { status: 'authenticated', password_change_required: false, user: FDE_USER });
    }));
    const { wrapper, router, auth } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('secret');
    const landed = nextRouteLanding(router);
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(await landed).toBe('/shelf');
    expect(auth.user?.login).toBe('alice');
  });

  it('口令错（401 invalid_credentials）：留在 methods、错误展示、口令框内容不清', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_PASSWORD_TOTP);
      return jsonResponse(401, { error: { code: 'invalid_credentials', message: '用户名或口令错误' } });
    }));
    const { wrapper, auth, router } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('wrong');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(auth.stage).toBe('methods');
    expect(wrapper.find('[role="alert"]').text()).toBe('用户名或口令错误');
    expect((wrapper.find('#loginPass').element as HTMLInputElement).value).toBe('wrong');
    expect(wrapper.find('#totpCode').exists()).toBe(true);
    expect(wrapper.find('[data-test="login-still-required"]').exists()).toBe(false);
    expect(router.currentRoute.value.path).toBe('/login');
  });
});

describe('#1220 缺项提示与聚焦 / 口令块锁住', () => {
  it('还没过齐 ⇒ 不切屏 + 「还需：…」+ 聚焦第一个缺的输入框 + 口令块锁住', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_PASSWORD_TOTP);
      return jsonResponse(200, PENDING_TOTP);
    }));
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus');
    const { wrapper, router } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('[data-test="login-preflight-login"]').text()).toBe('alice');
    expect(wrapper.find('[data-test="login-still-required"]').text()).toBe('还需：TOTP');
    expect(focusSpy.mock.instances.at(-1)).toBe(wrapper.find('#totpCode').element);
    expect(wrapper.find('#loginPass').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-test="password-locked"]').text()).toBe(zhCN.login.passwordVerified);
    expect(router.currentRoute.value.path).toBe('/login');
    focusSpy.mockRestore();
  });

  it('缺两个因素 ⇒ 提示按后端 required 顺序列出来', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) {
        return jsonResponse(200, { required: ['password', 'email_code', 'totp'], email_code_ttl_seconds: 600 });
      }
      return jsonResponse(200, {
        status: 'pending', pending_token: 'ptok', expires_in: 300,
        required: ['password', 'email_code', 'totp'], verified: ['password'],
        email_code_ttl_seconds: 600,
      });
    }));
    const { wrapper } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('[data-test="login-still-required"]').text()).toBe('还需：验证码 / TOTP');
    expect(wrapper.find('#emailCode').exists()).toBe(true);
    expect(wrapper.find('#totpCode').exists()).toBe(true);
  });

  it('码错（401 totp_invalid）：留在同一张卡、错误展示、pending 保留可重试', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_PASSWORD_TOTP);
      if (url.includes('/api/auth/login/totp')) {
        return jsonResponse(401, { error: { code: 'totp_invalid', message: 'TOTP 校验失败' } });
      }
      return jsonResponse(200, PENDING_TOTP);
    }));
    const { wrapper, auth } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('#totpCode').setValue('000000');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toBe('TOTP 校验失败');
    expect(auth.pendingToken).toBe('ptok');
    expect(wrapper.find('#loginPass').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-test="login-still-required"]').text()).toBe('还需：TOTP');
  });

  it('pending_expired：回 identify（重新只剩登录名输入）+ 提示，口令/码输入一并清掉', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_PASSWORD_TOTP);
      if (url.includes('/api/auth/login/totp')) {
        return jsonResponse(401, { error: { code: 'pending_expired', message: 'pending 已过期' } });
      }
      return jsonResponse(200, PENDING_TOTP);
    }));
    const { wrapper, auth } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('#totpCode').setValue('123456');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(auth.pendingToken).toBeNull();
    expect(auth.stage).toBe('identify');
    expect(wrapper.find('#loginName').exists()).toBe(true);
    expect(wrapper.find('#loginPass').exists()).toBe(false);
    expect(wrapper.find('[data-test="login-still-required"]').exists()).toBe(false);
    expect(wrapper.find('[role="alert"]').text()).toBe(zhCN.errors.pendingExpired);
  });

  // #1220 评审返修：`pending_expired` 回 identify 后，视图里的口令/验证码不能留在内存里——
  // 否则重新 preflight 进 methods 时旧验证码会原样回填（别人的凭证痕迹）。
  it('pending_expired 复位后重新进 methods：口令/验证码输入都是空的（不回填上一轮的码）', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) {
        return jsonResponse(200, { required: ['password', 'email_code', 'totp'], email_code_ttl_seconds: 600 });
      }
      if (url.includes('/api/auth/login/totp')) {
        return jsonResponse(401, { error: { code: 'pending_expired', message: 'pending 已过期' } });
      }
      if (url.includes('/api/auth/login/email-code')) {
        return jsonResponse(401, { error: { code: 'pending_expired', message: 'pending 已过期' } });
      }
      return jsonResponse(200, {
        status: 'pending', pending_token: 'ptok', expires_in: 300,
        required: ['password', 'email_code', 'totp'], verified: ['password'],
        email_code_ttl_seconds: 600,
      });
    }));
    const { wrapper, auth } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('#emailCode').setValue('246810');
    await wrapper.find('#totpCode').setValue('123456');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    // ① pending_expired ⇒ 回 identify（登录名留着：人不用重打）。
    expect(auth.stage).toBe('identify');
    expect((wrapper.find('#loginName').element as HTMLInputElement).value).toBe('alice');
    // ② 重新 preflight 进 methods：三个输入框里的值都是空的（不只断言输入框存在）。
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(auth.stage).toBe('methods');
    expect((wrapper.find('#loginPass').element as HTMLInputElement).value).toBe('');
    expect((wrapper.find('#emailCode').element as HTMLInputElement).value).toBe('');
    expect((wrapper.find('#totpCode').element as HTMLInputElement).value).toBe('');
  });
});

describe('#1220 换账号（resetAll）', () => {
  it('点「换账号」⇒ 回 identify、清掉 preflight 态与视图里的口令/码输入', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_PASSWORD_TOTP);
      return jsonResponse(200, PENDING_TOTP);
    }));
    const { wrapper, auth } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('#totpCode').setValue('123456');
    await wrapper.find('[data-test="login-change-account"]').trigger('click');
    await flushPromises();
    expect(auth.stage).toBe('identify');
    expect(auth.preflightLogin).toBe('');
    expect(auth.required).toEqual([]);
    expect(auth.pendingToken).toBeNull();
    expect(wrapper.find('#loginName').exists()).toBe(true);
    // 再走一次同账号：口令与码都是空的（没把上一个人的输入留在内存里）
    vi.stubGlobal('fetch', loginFetch(() => jsonResponse(200, PREFLIGHT_PASSWORD_TOTP)));
    await goToMethods(wrapper);
    expect((wrapper.find('#loginPass').element as HTMLInputElement).value).toBe('');
    expect((wrapper.find('#totpCode').element as HTMLInputElement).value).toBe('');
  });
});

describe('#1220 邮箱验证码块：「发送验证码」先建 pending 再发信', () => {
  afterEach(() => vi.useRealTimers());

  it('没有 pending：点「发送验证码」先跑第一步拿 pending，再发一封（resend 恰好一次）', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', loginFetch((url, init) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_PASSWORD_EMAIL);
      if (url.includes('/api/auth/login/email-code/resend')) {
        seen.push('resend');
        expect(JSON.parse(String(init?.body))).toEqual({ pending_token: 'ptok-mail' });
        return jsonResponse(200, { expires_in: 600, resend_after: 60, email_code_ttl_seconds: 600 });
      }
      if (url.includes('/api/auth/login')) {
        expect(JSON.parse(String(init?.body))).toEqual({ login: 'alice', password: 'secret' });
        seen.push('login');
        return jsonResponse(200, PENDING_EMAIL);
      }
      return jsonResponse(404, {});
    }));
    const { wrapper, auth } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('#emailResend').trigger('click');
    await flushPromises();
    expect(seen).toEqual(['login', 'resend']);
    expect(auth.emailSent).toBe(true);
    expect(auth.cooldownSeconds).toBe(60);
    expect(wrapper.find('[data-test="emailSentHint"]').text()).toContain('a***@e***.com');
  });

  it('第一步失败（口令错）⇒ 不调 resend（一个 resend 请求都没有），错误照常展示', async () => {
    const fetchFn = loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_PASSWORD_EMAIL);
      if (url.includes('/api/auth/login')) {
        return jsonResponse(401, { error: { code: 'invalid_credentials', message: '用户名或口令错误' } });
      }
      return jsonResponse(200, { resend_after: 60 });
    });
    vi.stubGlobal('fetch', fetchFn);
    const { wrapper, auth } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('wrong');
    await wrapper.find('#emailResend').trigger('click');
    await flushPromises();
    expect(fetchFn.mock.calls.filter(([u]) => String(u).includes('/resend'))).toHaveLength(0);
    expect(auth.emailSent).toBe(false);
    expect(wrapper.find('[role="alert"]').text()).toBe('用户名或口令错误');
  });

  it('已有 pending ⇒ 直接重发（不重复登录）', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_PASSWORD_EMAIL);
      if (url.includes('/api/auth/login/email-code/resend')) {
        seen.push('resend');
        return jsonResponse(200, { expires_in: 600, resend_after: 60 });
      }
      if (url.includes('/api/auth/login')) {
        seen.push('login');
        return jsonResponse(200, PENDING_EMAIL);
      }
      return jsonResponse(404, {});
    }));
    const { wrapper, auth } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('#emailResend').trigger('click');
    await flushPromises();
    expect(seen).toEqual(['login', 'resend']);
    auth.cooldownSeconds = 0;
    await flushPromises();
    await wrapper.find('#emailResend').trigger('click');
    await flushPromises();
    expect(seen).toEqual(['login', 'resend', 'resend']);
  });

  it('冷却倒计时（假定时器）：60 秒禁用 → 每秒递减 → 归零恢复', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_PASSWORD_EMAIL);
      if (url.includes('/api/auth/login/email-code/resend')) {
        return jsonResponse(200, { expires_in: 600, resend_after: 60, email_code_ttl_seconds: 600 });
      }
      if (url.includes('/api/auth/login')) return jsonResponse(200, PENDING_EMAIL);
      return jsonResponse(404, {});
    }));
    const { wrapper } = await mountLogin();
    await goToMethods(wrapper);
    await wrapper.find('#emailResend').trigger('click');
    await flushPromises();
    expect(wrapper.find('#emailResend').text()).toBe('60 秒后可重发');
    expect(wrapper.find('#emailResend').attributes('disabled')).toBeDefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(wrapper.find('#emailResend').text()).toBe('59 秒后可重发');
    await vi.advanceTimersByTimeAsync(59000);
    expect(wrapper.find('#emailResend').text()).toBe('重发验证码');
    expect(wrapper.find('#emailResend').attributes('disabled')).toBeUndefined();
  });

  it('邮箱码有效期：服务端没给 ⇒ 整句不渲染（不猜一个数字）', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) {
        return jsonResponse(200, { required: ['password', 'email_code'] });
      }
      return jsonResponse(200, { ...PENDING_EMAIL, email_code_ttl_seconds: undefined });
    }));
    const { wrapper } = await mountLogin();
    await goToMethods(wrapper);
    expect(wrapper.find('[data-test="emailCodeTtl"]').exists()).toBe(false);
  });
});

describe('#1220 管理台入口：提示与 guardEntryRole（安全判据在服务端，前端只作提示/守卫）', () => {
  const SITE = { adminBaseUrl: 'https://admin.fde.erix.vip:9443' };

  async function withAdminHost<T>(fn: () => Promise<T>): Promise<T> {
    const original = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...original, hostname: 'admin.fde.erix.vip', origin: `${original.protocol}//admin.fde.erix.vip` },
    });
    try {
      return await fn();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  }

  it('管理台入口显示入口提示（adminEntryNotice）', async () => {
    vi.stubGlobal('fetch', fetchMock((url) => (url.includes('/api/site') ? jsonResponse(200, SITE) : jsonResponse(404, {}))));
    const wrapper = await withAdminHost(async () => {
      const { wrapper } = await mountLogin();
      await flushPromises();
      return wrapper;
    });
    expect(wrapper.find('[data-test="login-entry-notice"]').text()).toBe(zhCN.login.adminEntryNotice);
  });

  it('管理台入口：服务端给的 required 含 password ⇒ login body 带口令（passwordless 账号的连续性）', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', fetchMock((url, init) => {
      if (url.includes('/api/site')) return jsonResponse(200, SITE);
      if (url.includes('/api/auth/login/preflight')) {
        return jsonResponse(200, { required: ['password', 'totp'] });
      }
      if (url.includes('/api/auth/login/totp')) {
        return jsonResponse(200, { password_change_required: false, user: ADMIN_USER });
      }
      if (url.includes('/api/auth/login')) {
        bodies.push(JSON.parse(String(init?.body)));
        return jsonResponse(200, PENDING_TOTP);
      }
      return jsonResponse(404, {});
    }));
    const wrapper = await withAdminHost(async () => {
      const { wrapper } = await mountLogin();
      await flushPromises();
      return wrapper;
    });
    await goToMethods(wrapper, 'root');
    await wrapper.find('#loginPass').setValue('pw');
    await wrapper.find('#totpCode').setValue('123456');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(bodies).toEqual([{ login: 'root', password: 'pw' }]);
  });

  it('guardEntryRole：管理台入口用非管理员账号登录成功 ⇒ 登出并提示 adminEntryFdeOnly', async () => {
    let logoutCalled = 0;
    vi.stubGlobal('fetch', fetchMock((url) => {
      if (url.includes('/api/site')) return jsonResponse(200, SITE);
      if (url.includes('/api/auth/preflight') || url.includes('/api/auth/login/preflight')) {
        return jsonResponse(200, { required: ['password'] });
      }
      if (url.includes('/api/auth/logout')) {
        logoutCalled += 1;
        return new Response(null, { status: 204 });
      }
      if (url.includes('/api/auth/login')) {
        return jsonResponse(200, { status: 'authenticated', password_change_required: false, user: FDE_USER });
      }
      return jsonResponse(404, {});
    }));
    const wrapper = await withAdminHost(async () => {
      const { wrapper } = await mountLogin();
      await flushPromises();
      return wrapper;
    });
    await goToMethods(wrapper, 'alice');
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(logoutCalled).toBe(1);
    expect(wrapper.find('[data-test="login-entry-role-error"]').text()).toBe(zhCN.login.adminEntryFdeOnly);
  });
});

describe('#1220 忘记口令面板不回归', () => {
  it('点「忘记口令？」⇒ 面板出现、登录 form 隐藏；返回后回登录表单', async () => {
    vi.stubGlobal('fetch', loginFetch(() => jsonResponse(404, {})));
    const { wrapper } = await mountLogin();
    await wrapper.find('[data-test="forgot-password-link"]').trigger('click');
    expect(wrapper.find('[data-test="forgot-password-panel"]').exists()).toBe(true);
    expect(wrapper.find('#loginName').exists()).toBe(false);
    expect(wrapper.find('[data-test="forgot-password-login"]').exists()).toBe(true);
    await wrapper.find('[data-test="forgot-password-back"]').trigger('click');
    expect(wrapper.find('[data-test="forgot-password-panel"]').exists()).toBe(false);
    expect(wrapper.find('#loginName').exists()).toBe(true);
  });
});

describe('#1220 i18n 成对与语言切换', () => {
  it('zh-CN / en 的 login.* 键集逐字成对，新键两边都非空', () => {
    const zhKeys = Object.keys(zhCN.login).sort();
    const enKeys = Object.keys(en.login).sort();
    expect(enKeys).toEqual(zhKeys);
    for (const key of ['next', 'changeAccount', 'methodsTitle'] as const) {
      expect(zhCN.login[key]).toBeTruthy();
      expect(en.login[key]).toBeTruthy();
      expect(en.login[key]).not.toMatch(/[\u4e00-\u9fff]/); // 不许拿中文交差
    }
    // 旧的勾选文案已删（两份 locale 都不再有）
    for (const key of ['methodPassword', 'methodEmailCode', 'methodTotp', 'methodsLabel']) {
      expect(zhCN.login).not.toHaveProperty(key);
      expect(en.login).not.toHaveProperty(key);
    }
  });

  it('语言切换到 English：识别步与 methods 步文案都变英文并持久化', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, { required: ['password'] });
      return jsonResponse(404, {});
    }));
    const { wrapper } = await mountLogin();
    expect(wrapper.find('h2').text()).toBe('FDE Station 登录');
    const sw = wrapper.findComponent(LocaleSwitch);
    await sw.find('button').trigger('click');
    const items = sw.findAll('[role="menuitem"]');
    expect(items.map((i) => i.text())).toEqual(['中文', 'English']);
    await items[1].trigger('click');

    expect(wrapper.find('h2').text()).toBe(en.login.title);
    expect(wrapper.find('label[for="loginName"]').text()).toBe(en.login.loginName);
    expect(wrapper.find('[data-test="login-next"]').text()).toBe(en.login.next);
    expect(localStorage.getItem('locale')).toBe('en');
    expect(document.documentElement.lang).toBe('en');

    await goToMethods(wrapper);
    expect(wrapper.find('[data-test="login-methods-title"]').text()).toBe(en.login.methodsTitle);
    expect(wrapper.find('[data-test="login-change-account"]').text()).toBe(en.login.changeAccount);
    expect(wrapper.find('label[for="loginPass"]').text()).toBe(en.login.password);
    expect(wrapper.find('[data-test="login-submit"]').text()).toBe(en.login.submit);
  });

  it('en：缺项提示里的因素名也是英文', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/preflight')) return jsonResponse(200, PREFLIGHT_PASSWORD_TOTP);
      return jsonResponse(200, PENDING_TOTP);
    }));
    const { wrapper } = await mountLogin();
    setLocale('en');
    await goToMethods(wrapper);
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    const text = wrapper.find('[data-test="login-still-required"]').text();
    expect(text).toBe(`Still needed: ${en.login.totpLabel}`);
    expect(text).not.toMatch(/[\u4e00-\u9fff]/);
  });
});

describe('#1220 源码级断言：勾选框 / 二选一 / 切屏的残留必须干净', () => {
  it('源码里不再出现 factor-switch / emailBack / switchFactor / choiceMethods / 三个勾选框 / methodsLabel', () => {
    for (const needle of [
      'data-test="factor-switch"',
      'id="emailBack"',
      'showFactorSwitch',
      'onPickFactor',
      'auth.choiceMethods',
      'auth.factor',
      'auth.switchFactor',
      'LoginSecondFactor',
      'second_factor_choice',
      'factor-option-',
      'data-test="method-password"',
      'data-test="method-email-code"',
      'data-test="method-totp"',
      'data-test="login-methods"',
      'login.methodPassword',
      'login.methodEmailCode',
      'login.methodTotp',
      'login.methodsLabel',
      'passwordChecked',
      'checkPassword',
      'checkEmailCode',
      'checkTotp',
    ]) {
      expect(loginViewSource.includes(needle), `LoginView.vue 仍含残留：${needle}`).toBe(false);
    }
    expect(loginViewSource.includes('type="checkbox"')).toBe(false);
  });
});
