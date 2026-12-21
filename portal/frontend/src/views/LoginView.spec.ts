// 登录组件交互单测：#1214 片 2a 的一张卡三种认证方式（勾选展开 / 一次点击串联 / 缺口提示与聚焦 /
// 发送验证码先建 pending / 管理台入口密码勾选框禁用）、入口提示、管理台入口角色闸、无工位拦截。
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
// feat-261110-01：switch 的两档文案直接引用 locale（不手抄中英文），两边都改了才不会假绿。
import { zhCN } from '../i18n/locales/zh-CN';
import { en } from '../i18n/locales/en';
import type { AuthUser } from '../stores/auth';
import { nextRouteLanding } from '../test-utils/navigation';

// #473 family B：本文件每条用例都 mount 一个 LoginView，但历史上 **0 次 unmount** ⇒ 上一例的
// 登录处理器还在跑，其在途的 await 会落进下一条用例的 active pinia。enableAutoUnmount 另注册一个
// afterEach，与下面已有的那个并存，顺序无关。
enableAutoUnmount(afterEach);
// #449 结构判据：同一份源码文本（vite `?raw` 构建期读盘，jsdom 下不依赖 node 内建）。
import loginViewSource from './LoginView.vue?raw';

const FDE_USER = {
  id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local',
} as AuthUser;
const ADMIN_USER = {
  id: 'u0', login: 'root', display_name: 'Root', role: 'admin', fde_name: null, auth_source: 'local',
} as AuthUser;

// #449：第三个参数（可选）用来造带 `Retry-After` 的 429/503 响应。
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

// 每个用例重置语言环境：清掉上个用例写入的 localStorage 偏好，并固定为默认 zh-CN。
beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
  vi.unstubAllGlobals();
});
afterEach(() => vi.unstubAllGlobals());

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

function checkbox(wrapper: Wrapper, dataTest: string): HTMLInputElement {
  return wrapper.find(`[data-test="${dataTest}"]`).element as HTMLInputElement;
}

describe('LoginView 一张卡三种认证方式（#1214 合取）', () => {
  it('默认只勾「密码认证」：另两块不展开；旧的二选一与切屏 UI 都不在场', async () => {
    const { wrapper } = await mountLogin();
    expect(checkbox(wrapper, 'method-password').checked).toBe(true);
    expect(checkbox(wrapper, 'method-email-code').checked).toBe(false);
    expect(checkbox(wrapper, 'method-totp').checked).toBe(false);
    expect(wrapper.find('#loginPass').exists()).toBe(true);
    expect(wrapper.find('#emailCode').exists()).toBe(false);
    expect(wrapper.find('#totpCode').exists()).toBe(false);
    expect(wrapper.find('[data-test="login-submit"]').text()).toBe('登录');
    expect(wrapper.find('[data-test="factor-switch"]').exists()).toBe(false);
    expect(wrapper.find('#emailBack').exists()).toBe(false);
  });

  it('勾上才展开对应输入块，取消勾选收回去', async () => {
    const { wrapper } = await mountLogin();
    await wrapper.find('[data-test="method-email-code"]').setValue(true);
    expect(wrapper.find('#emailCode').exists()).toBe(true);
    expect(wrapper.find('#totpCode').exists()).toBe(false);
    await wrapper.find('[data-test="method-totp"]').setValue(true);
    expect(wrapper.find('#totpCode').exists()).toBe(true);
    await wrapper.find('[data-test="method-email-code"]').setValue(false);
    expect(wrapper.find('#emailCode').exists()).toBe(false);
    expect(wrapper.find('#totpCode').exists()).toBe(true);
  });

  it('密码错误：展示服务端错误，停在原处', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => (jsonResponse(401, { error: { code: 'invalid_credentials', message: '用户名或口令错误' } }))));
    const { wrapper, router } = await mountLogin();
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('wrong');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toBe('用户名或口令错误');
    expect(wrapper.find('#loginName').exists()).toBe(true);
    expect(wrapper.find('[data-test="login-still-required"]').exists()).toBe(false);
    expect(router.currentRoute.value.path).toBe('/login');
  });

  it('直通（required 恰为 [password]）：跳到工作台 /', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => (jsonResponse(200, { status: 'authenticated', password_change_required: false, user: FDE_USER }))));
    const { wrapper, router, auth } = await mountLogin();
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('secret');
    const landed = nextRouteLanding(router);
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(await landed).toBe('/');
    expect(auth.user?.login).toBe('alice');
  });

  it('一次点击串联：口令 → TOTP，两发都过才落地', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', loginFetch((url, init) => {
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
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('[data-test="method-totp"]').setValue(true);
    await wrapper.find('#totpCode').setValue('123456');
    const landed = nextRouteLanding(router);
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(seen).toEqual(['login', 'totp']); // 顺序：先口令，再 TOTP
    expect(await landed).toBe('/');
    expect(auth.user?.login).toBe('alice');
  });

  it('仅 TOTP（取消勾密码）：password 发空串走免口令', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', loginFetch((url, init) => {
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
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('[data-test="method-password"]').setValue(false);
    expect(wrapper.find('#loginPass').exists()).toBe(false); // 勾掉就不展开口令块
    await wrapper.find('[data-test="method-totp"]').setValue(true);
    await wrapper.find('#totpCode').setValue('654321');
    const landed = nextRouteLanding(router);
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(bodies[0]).toBe(JSON.stringify({ login: 'alice', password: '' }));
    expect(bodies[1]).toBe(JSON.stringify({ pending_token: 'ptok', code: '654321' }));
    expect(await landed).toBe('/');
    expect(auth.user?.login).toBe('alice');
  });

  it('口令 + 邮箱码：一次点击也串完（先 login 拿 pending，再提交码）', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', loginFetch((url, init) => {
      if (url.includes('/api/auth/login/email-code')) {
        seen.push('email-code');
        expect(JSON.parse(String(init?.body))).toEqual({ pending_token: 'ptok-mail', code: '246810' });
        return jsonResponse(200, { password_change_required: false, user: FDE_USER });
      }
      seen.push('login');
      return jsonResponse(200, PENDING_EMAIL);
    }));
    const { wrapper, router, auth } = await mountLogin();
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('[data-test="method-email-code"]').setValue(true);
    await wrapper.find('#emailCode').setValue('246810');
    const landed = nextRouteLanding(router);
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(seen).toEqual(['login', 'email-code']);
    expect(await landed).toBe('/');
    expect(auth.user?.login).toBe('alice');
  });

  it('还没过齐 ⇒ 不切屏：缺的块自动展开 + 「还需：…」+ 聚焦 + 口令块锁住', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => (jsonResponse(200, PENDING_TOTP))));
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus');
    const { wrapper, router } = await mountLogin();
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    // 一次都没提交 TOTP（手上没码）：同一张卡上标出缺什么、把光标送过去
    expect(wrapper.find('#loginName').exists()).toBe(true); // 不切屏
    expect(wrapper.find('#totpCode').exists()).toBe(true); // 缺的块自己展开（用户没勾也得能填）
    expect(wrapper.find('[data-test="login-still-required"]').text()).toBe('还需：验证器（TOTP）');
    expect(focusSpy.mock.instances.at(-1)).toBe(wrapper.find('#totpCode').element);
    // 口令块锁住：只补码，不重输口令
    expect(wrapper.find('#loginPass').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-test="password-locked"]').text()).toBe(zhCN.login.passwordVerified);
    expect(router.currentRoute.value.path).toBe('/login');
    focusSpy.mockRestore();
  });

  it('缺两个因素 ⇒ 提示按后端 required 顺序列出来', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => (jsonResponse(200, {
        status: 'pending', pending_token: 'ptok', expires_in: 300,
        required: ['password', 'email_code', 'totp'], verified: ['password'],
      }))));
    const { wrapper } = await mountLogin();
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('[data-test="login-still-required"]').text())
      .toBe('还需：邮箱验证码 / 验证器（TOTP）');
    expect(wrapper.find('#emailCode').exists()).toBe(true);
    expect(wrapper.find('#totpCode').exists()).toBe(true);
  });

  it('码错（401 totp_invalid）：留在同一张卡、错误展示、pending 保留可重试', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/totp')) {
        return jsonResponse(401, { error: { code: 'totp_invalid', message: 'TOTP 校验失败' } });
      }
      return jsonResponse(200, PENDING_TOTP);
    }));
    const { wrapper, auth } = await mountLogin();
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('[data-test="method-totp"]').setValue(true);
    await wrapper.find('#totpCode').setValue('000000');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toBe('TOTP 校验失败');
    expect(auth.pendingToken).toBe('ptok');
    expect(wrapper.find('#loginPass').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-test="login-still-required"]').text()).toBe('还需：验证器（TOTP）');
  });

  it('pending_expired：清 pending 回第一步（口令块重新可输入）+ 提示', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/totp')) {
        return jsonResponse(401, { error: { code: 'pending_expired', message: 'pending 已过期' } });
      }
      return jsonResponse(200, PENDING_TOTP);
    }));
    const { wrapper, auth } = await mountLogin();
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('[data-test="method-totp"]').setValue(true);
    await wrapper.find('#totpCode').setValue('123456');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(auth.pendingToken).toBeNull();
    expect(wrapper.find('#loginPass').attributes('disabled')).toBeUndefined();
    expect(wrapper.find('[data-test="password-locked"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="login-still-required"]').exists()).toBe(false);
    expect(wrapper.find('[role="alert"]').text()).toBe(zhCN.errors.pendingExpired);
  });

  it('语言切换到 English：整卡文案（标题 / 三个方式名 / 按钮）都变英文并持久化', async () => {
    const { wrapper } = await mountLogin();
    expect(wrapper.find('h2').text()).toBe('FDE Station 登录');
    const sw = wrapper.findComponent(LocaleSwitch);
    await sw.find('button').trigger('click');
    const items = sw.findAll('[role="menuitem"]');
    expect(items.map((i) => i.text())).toEqual(['中文', 'English']);
    await items[1].trigger('click');

    expect(wrapper.find('h2').text()).toBe(en.login.title);
    expect(wrapper.find('label[for="loginName"]').text()).toBe(en.login.loginName);
    expect(wrapper.find('label[for="loginPass"]').text()).toBe(en.login.password);
    expect(wrapper.find('[data-test="login-submit"]').text()).toBe(en.login.submit);
    expect(wrapper.text()).toContain(en.login.methodPassword);
    expect(wrapper.text()).toContain(en.login.methodEmailCode);
    expect(wrapper.text()).toContain(en.login.methodTotp);
    expect(en.login.methodTotp).not.toMatch(/[\u4e00-\u9fff]/); // 不许拿中文交差
    expect(localStorage.getItem('locale')).toBe('en');
    expect(document.documentElement.lang).toBe('en');
  });

  it('en：pending 的「还需：…」也是英文', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => (jsonResponse(200, PENDING_TOTP))));
    const { wrapper } = await mountLogin();
    setLocale('en');
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    const text = wrapper.find('[data-test="login-still-required"]').text();
    expect(text).toBe('Still needed: Authenticator (TOTP)');
    expect(text).not.toMatch(/[\u4e00-\u9fff]/);
  });
});

describe('#1214 邮箱验证码块：「发送验证码」先建 pending 再发信', () => {
  afterEach(() => vi.useRealTimers());

  it('没有 pending：点「发送验证码」先跑第一步拿 pending，再发一封（resend 恰好一次）', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', loginFetch((url, init) => {
      if (url.includes('/api/auth/login/email-code/resend')) {
        seen.push('resend');
        expect(JSON.parse(String(init?.body))).toEqual({ pending_token: 'ptok-mail' });
        return jsonResponse(200, { expires_in: 600, resend_after: 60, email_code_ttl_seconds: 600 });
      }
      seen.push('login');
      return jsonResponse(200, PENDING_EMAIL);
    }));
    const { wrapper, auth } = await mountLogin();
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('[data-test="method-email-code"]').setValue(true);
    expect(wrapper.find('#emailResend').text()).toBe('发送验证码');
    await wrapper.find('#emailResend').trigger('click');
    await flushPromises();
    expect(seen).toEqual(['login', 'resend']); // 先建 pending，再发信
    expect(auth.emailSent).toBe(true);
    expect(auth.cooldownSeconds).toBe(60);
    expect(wrapper.find('[data-test="emailSentHint"]').text()).toContain('a***@e***.com');
  });

  it('第一步失败 ⇒ 不发信（一个 resend 请求都没有），错误照常展示', async () => {
    const fetchFn = loginFetch((url) => {
      if (url.includes('/api/auth/login')) {
        return jsonResponse(401, { error: { code: 'invalid_credentials', message: '用户名或口令错误' } });
      }
      return jsonResponse(200, { resend_after: 60 });
    });
    vi.stubGlobal('fetch', fetchFn);
    const { wrapper, auth } = await mountLogin();
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('wrong');
    await wrapper.find('[data-test="method-email-code"]').setValue(true);
    await wrapper.find('#emailResend').trigger('click');
    await flushPromises();
    expect(fetchFn.mock.calls.filter(([u]) => String(u).includes('/resend'))).toHaveLength(0);
    expect(auth.emailSent).toBe(false);
    expect(wrapper.find('[role="alert"]').text()).toBe('用户名或口令错误');
  });

  it('已有 pending ⇒ 直接重发（不重复登录）', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/email-code/resend')) {
        seen.push('resend');
        return jsonResponse(200, { expires_in: 600, resend_after: 60 });
      }
      seen.push('login');
      return jsonResponse(200, PENDING_EMAIL);
    }));
    const { wrapper, auth } = await mountLogin();
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('secret');
    await wrapper.find('[data-test="method-email-code"]').setValue(true);
    await wrapper.find('#emailResend').trigger('click');
    await flushPromises();
    expect(seen).toEqual(['login', 'resend']);
    // 第二次点（冷却已过）只重发，不再登录一次
    auth.cooldownSeconds = 0;
    await flushPromises();
    await wrapper.find('#emailResend').trigger('click');
    await flushPromises();
    expect(seen).toEqual(['login', 'resend', 'resend']);
  });

  it('冷却倒计时（假定时器）：60 秒禁用 → 每秒递减 → 归零恢复', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', loginFetch((url) => {
      if (url.includes('/api/auth/login/email-code/resend')) {
        return jsonResponse(200, { expires_in: 600, resend_after: 60, email_code_ttl_seconds: 600 });
      }
      return jsonResponse(200, PENDING_EMAIL);
    }));
    const { wrapper } = await mountLogin();
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('[data-test="method-email-code"]').setValue(true);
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

  it('邮箱码有效期：服务端给 600s ⇒ 「10 分钟内有效」；没给 ⇒ 整句不渲染', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => (jsonResponse(200, PENDING_EMAIL))));
    const { wrapper } = await mountLogin();
    await wrapper.find('[data-test="method-email-code"]').setValue(true);
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('[data-test="emailCodeTtl"]').text()).toBe('验证码 10 分钟内有效。');
  });

  it('邮箱码有效期：服务端没给 ⇒ 整句不渲染（不猜一个数字）', async () => {
    vi.stubGlobal('fetch', loginFetch((url) => (jsonResponse(200, { ...PENDING_EMAIL, email_code_ttl_seconds: undefined }))));
    const { wrapper } = await mountLogin();
    await wrapper.find('[data-test="method-email-code"]').setValue(true);
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('[data-test="emailCodeTtl"]').exists()).toBe(false);
  });
});

describe('#1214 管理台入口：密码认证固定勾上且禁用', () => {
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

  it('密码勾选框勾上且禁用（点它取消不了）；另两块照常可勾', async () => {
    vi.stubGlobal('fetch', fetchMock((url) => (url.includes('/api/site') ? jsonResponse(200, SITE) : jsonResponse(404, {}))));
    const wrapper = await withAdminHost(async () => {
      const { wrapper } = await mountLogin();
      await flushPromises();
      return wrapper;
    });
    expect(checkbox(wrapper, 'method-password').checked).toBe(true);
    expect(checkbox(wrapper, 'method-password').disabled).toBe(true);
    await wrapper.find('[data-test="method-password"]').trigger('click');
    expect(checkbox(wrapper, 'method-password').checked).toBe(true); // 点了也取消不了
    expect(wrapper.find('#loginPass').exists()).toBe(true); // 口令块始终在场 ⇒ 没有「免口令」那条路
    expect(checkbox(wrapper, 'method-email-code').disabled).toBe(false);
    expect(checkbox(wrapper, 'method-totp').disabled).toBe(false);
    await wrapper.find('[data-test="method-totp"]').setValue(true);
    expect(wrapper.find('#totpCode').exists()).toBe(true);
  });

  it('管理台入口提交：body 一定带 password（口令块不能勾掉）', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', fetchMock((url, init) => {
      if (url.includes('/api/site')) return jsonResponse(200, SITE);
      if (url.includes('/api/auth/login')) {
        bodies.push(JSON.parse(String(init?.body)));
        return jsonResponse(401, { error: { code: 'invalid_credentials', message: '登录名或口令不正确' } });
      }
      return jsonResponse(404, {});
    }));
    const wrapper = await withAdminHost(async () => {
      const { wrapper } = await mountLogin();
      await flushPromises();
      return wrapper;
    });
    await wrapper.find('#loginName').setValue('root');
    await wrapper.find('#loginPass').setValue('pw');
    await wrapper.find('[data-test="method-password"]').trigger('click'); // 想取消勾选：无效
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(bodies).toEqual([{ login: 'root', password: 'pw' }]);
  });
});

describe('#1214 源码级断言：二选一 / 切屏的残留必须干净', () => {
  it('源码里不再出现 factor-switch / emailBack / switchFactor / choiceMethods / LoginSecondFactor', () => {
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
    ]) {
      expect(loginViewSource.includes(needle), needle).toBe(false);
    }
  });

  it('三个勾选框与「勾上才展开」的块都在源码里', () => {
    for (const needle of [
      'data-test="method-password"',
      'data-test="method-email-code"',
      'data-test="method-totp"',
      'v-model="passwordChecked"',
      'v-if="emailBlockOpen"',
      'v-if="totpBlockOpen"',
      'data-test="login-still-required"',
      'v-if="stillRequiredText"',
    ]) {
      expect(loginViewSource.includes(needle), needle).toBe(true);
    }
    // 一张卡：不再有 v-if="!auth.pendingToken" 那种切屏
    expect(loginViewSource.includes('v-if="!auth.pendingToken"')).toBe(false);
  });

  it('旧 i18n 键确实删了（二选一开关 / 返回上一步）', () => {
    for (const key of ['factorSwitchLabel', 'factorTotp', 'factorEmail', 'emailBackToPassword', 'backToLogin', 'next']) {
      expect(Object.keys(zhCN.login), key).not.toContain(key);
    }
  });
});

describe('LoginView 入口提示（管理台 vs 工作台）', () => {
  // 按面下发：管理台面只回 adminBaseUrl（严格解析下双键/缺键都算不可用）
  const SITE = { adminBaseUrl: 'https://admin.fde.erix.vip:9443' };

  function stubSite() {
    vi.stubGlobal('fetch', fetchMock((url) => (
      url.includes('/api/site') ? jsonResponse(200, SITE) : jsonResponse(404, {})
    )));
  }

  async function withHostname<T>(hostname: string, fn: () => Promise<T>): Promise<T> {
    const original = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...original, hostname, origin: `${original.protocol}//${hostname}` },
    });
    try {
      return await fn();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  }

  it('管理台 host ⇒ 显示入口提示（不含任何跨面链接：两面严格隔离）', async () => {
    stubSite();
    const wrapper = await withHostname('admin.fde.erix.vip', async () => {
      const { wrapper } = await mountLogin();
      await flushPromises();
      return wrapper;
    });
    const notice = wrapper.find('[data-test="login-entry-notice"]');
    expect(notice.exists()).toBe(true);
    expect(notice.text()).toContain('管理台入口');
    expect(notice.text()).toContain('互不相通');
    expect(notice.find('a').exists()).toBe(false); // 提示里不再有「前往 FDE 工作台 →」链接
  });

  it('用户面 host ⇒ **不显示**入口提示（工作台登录页不该有这段话）', async () => {
    stubSite();
    const wrapper = await withHostname('station.fde.erix.vip', async () => {
      const { wrapper } = await mountLogin();
      await flushPromises();
      return wrapper;
    });
    expect(wrapper.find('[data-test="login-entry-notice"]').exists()).toBe(false);
  });

  it('/api/site 拿不到 ⇒ 不显示提示（fail-open，与 host 闸同口径）', async () => {
    vi.stubGlobal('fetch', fetchMock(() => jsonResponse(500, {})));
    const wrapper = await withHostname('admin.fde.erix.vip', async () => {
      const { wrapper } = await mountLogin();
      await flushPromises();
      return wrapper;
    });
    expect(wrapper.find('[data-test="login-entry-notice"]').exists()).toBe(false);
  });
});

// 2026-11-06（真机环）：管理台 host 上用 **FDE 账号** 登录 ⇒ 会话 cookie 种在管理台 host（host-only），
// 而 FDE 落地页 `/` 在用户面 ⇒ 跳过去 401 ⇒ 回登录页 ⇒ 来回重定向。修法：登录页直接拦住 + 说清楚。
describe('LoginView 管理台入口拒绝非管理员（真机环回归）', () => {
  // 按面下发：管理台面只回 adminBaseUrl
  const SITE = { adminBaseUrl: 'https://admin.fde.erix.vip:9443' };

  async function withHostname<T>(hostname: string, fn: () => Promise<T>): Promise<T> {
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, hostname, origin: `${original.protocol}//${hostname}` } });
    try { return await fn(); } finally { Object.defineProperty(window, 'location', { configurable: true, value: original }); }
  }

  it('管理台 host + FDE 账号登录成功 ⇒ 提示 + **不跳转**（会话被清掉，不再进入重定向环）', async () => {
    vi.stubGlobal('fetch', fetchMock((url) => {
      if (url.includes('/api/site')) return jsonResponse(200, SITE);
      if (url.includes('/api/auth/login')) return jsonResponse(200, { status: 'authenticated', user: FDE_USER });
      if (url.includes('/api/auth/logout')) return jsonResponse(204, {});
      return jsonResponse(404, {});
    }));
    const wrapper = await withHostname('admin.fde.erix.vip', async () => {
      const { wrapper } = await mountLogin();
      await flushPromises();
      return wrapper;
    });
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('pw');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('[data-test="login-entry-role-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="login-entry-role-error"]').text()).toContain('不是管理员');
    // 仍停在登录页（没有跳去 /）
    expect(wrapper.find('#loginName').exists()).toBe(true);
  });

  it('管理台 host + **管理员**登录 ⇒ 正常跳转（不误伤）', async () => {
    vi.stubGlobal('fetch', fetchMock((url) => {
      if (url.includes('/api/site')) return jsonResponse(200, SITE);
      if (url.includes('/api/auth/login')) return jsonResponse(200, { status: 'authenticated', user: ADMIN_USER });
      return jsonResponse(404, {});
    }));
    const wrapper = await withHostname('admin.fde.erix.vip', async () => {
      const { wrapper } = await mountLogin();
      await flushPromises();
      return wrapper;
    });
    await wrapper.find('#loginName').setValue('root');
    await wrapper.find('#loginPass').setValue('pw');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('[data-test="login-entry-role-error"]').exists()).toBe(false);
  });

  it('用户面 host + FDE 账号 ⇒ 不拦（这条只针对管理台入口）', async () => {
    vi.stubGlobal('fetch', fetchMock((url) => {
      if (url.includes('/api/site')) return jsonResponse(200, SITE);
      if (url.includes('/api/auth/login')) return jsonResponse(200, { status: 'authenticated', user: FDE_USER });
      return jsonResponse(404, {});
    }));
    const wrapper = await withHostname('station.fde.erix.vip', async () => {
      const { wrapper } = await mountLogin();
      await flushPromises();
      return wrapper;
    });
    await wrapper.find('#loginName').setValue('alice');
    await wrapper.find('#loginPass').setValue('pw');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('[data-test="login-entry-role-error"]').exists()).toBe(false);
  });
});

// 2026-11-06（真机蹦极）+ feat-261202-01：**无工位账号**（fde_name 空，admin 或 fde 都算）在用户面
// 登录 ⇒ 他在这里没有任何可用功能，而两面严格隔离（用户面拿不到管理台地址）⇒ 直接撤掉会话、
// 给一句不带管理台 URL 的提示，不跳转。
describe('LoginView 用户面拒绝无工位账号（真机蹦极回归）', () => {
  const SITE = { userBaseUrl: 'http://station.fde.erix.vip:8090' };
  const SEATLESS_ADMIN = { ...ADMIN_USER, fde_name: null };
  const SEATLESS_FDE = { ...FDE_USER, id: 'u4', login: 'carol', display_name: 'Carol', fde_name: '' };
  const ADMIN_WITH_SEAT = { ...ADMIN_USER, fde_name: 'ops' };

  async function withHostname<T>(hostname: string, fn: () => Promise<T>): Promise<T> {
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, hostname, origin: `${original.protocol}//${hostname}` } });
    try { return await fn(); } finally { Object.defineProperty(window, 'location', { configurable: true, value: original }); }
  }

  async function loginAs(user: AuthUser) {
    vi.stubGlobal('fetch', fetchMock((url) => {
      if (url.includes('/api/site')) return jsonResponse(200, SITE);
      if (url.includes('/api/auth/login')) return jsonResponse(200, { status: 'authenticated', user });
      if (url.includes('/api/auth/logout')) return jsonResponse(204, {});
      return jsonResponse(404, {});
    }));
    return withHostname('station.fde.erix.vip', async () => {
      const { wrapper } = await mountLogin();
      await flushPromises();
      await wrapper.find('#loginName').setValue(user.login);
      await wrapper.find('#loginPass').setValue('pw');
      await wrapper.find('form').trigger('submit.prevent');
      await flushPromises();
      return wrapper;
    });
  }

  it('用户面 + 无工位管理员 ⇒ 提示（含「没有工位」、不含任何管理台链接）+ 不跳转', async () => {
    const wrapper = await loginAs(SEATLESS_ADMIN);
    const err = wrapper.find('[data-test="login-entry-role-error"]');
    expect(err.exists()).toBe(true);
    expect(err.text()).toContain('没有工位');
    expect(err.find('a').exists()).toBe(false); // 两面严格隔离：提示里不得出现管理台链接
    expect(wrapper.find('#loginName').exists()).toBe(true); // 仍停在登录页
  });

  it('用户面 + 无工位 fde ⇒ 同样被拦（提示 + 不跳转）', async () => {
    const wrapper = await loginAs(SEATLESS_FDE);
    expect(wrapper.find('[data-test="login-entry-role-error"]').exists()).toBe(true);
    expect(wrapper.find('#loginName').exists()).toBe(true);
  });

  it('用户面 + **有工位**的管理员 ⇒ 不拦（他确实能用工位）', async () => {
    const wrapper = await loginAs(ADMIN_WITH_SEAT);
    expect(wrapper.find('[data-test="login-entry-role-error"]').exists()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// feat-261202-01 评审 blocker：判面只认**正面证据**（`userBaseUrl` 命中当前 host）。
// 面未知时（`/api/site` 不可用 / 回了对面的形状）**不许**把管理台的无工位管理员当用户面用户登出——
// 管理台最常见的账号就是「无工位 admin」，误拦等于管理台登不进去。
// ---------------------------------------------------------------------------
describe('LoginView 判不出面 ⇒ 放行（fail-open，不误伤管理台的无工位管理员）', () => {
  const SEATLESS_ADMIN = { ...ADMIN_USER, fde_name: null };

  async function withHostname<T>(hostname: string, fn: () => Promise<T>): Promise<T> {
    const original = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...original, hostname, origin: `${original.protocol}//${hostname}` },
    });
    try { return await fn(); } finally { Object.defineProperty(window, 'location', { configurable: true, value: original }); }
  }

  async function loginOnAdminHost(siteResponse: () => Response) {
    vi.stubGlobal('fetch', fetchMock((url) => {
      if (url.includes('/api/site')) return siteResponse();
      if (url.includes('/api/auth/login')) return jsonResponse(200, { status: 'authenticated', user: SEATLESS_ADMIN });
      if (url.includes('/api/auth/logout')) return jsonResponse(204, {});
      return jsonResponse(404, {});
    }));
    return withHostname('admin.fde.erix.vip', async () => {
      const { wrapper, router, auth } = await mountLogin();
      await flushPromises();
      await wrapper.find('#loginName').setValue('root');
      await wrapper.find('#loginPass').setValue('pw');
      await wrapper.find('form').trigger('submit.prevent');
      await flushPromises();
      return { wrapper, router, auth };
    });
  }

  it('/api/site 不可用（500）+ 无工位 admin ⇒ 正常登录（不登出、不报错）', async () => {
    const { wrapper, auth } = await loginOnAdminHost(() => jsonResponse(500, {}));
    expect(wrapper.find('[data-test="login-entry-role-error"]').exists()).toBe(false);
    expect(auth.user).not.toBeNull();
  });

  it('/api/site 回用户面形状（判不出管理台）+ 无工位 admin ⇒ 正常登录', async () => {
    const { wrapper, auth } = await loginOnAdminHost(
      () => jsonResponse(200, { userBaseUrl: 'http://station.fde.erix.vip:8090' }),
    );
    expect(wrapper.find('[data-test="login-entry-role-error"]').exists()).toBe(false);
    expect(auth.user).not.toBeNull();
  });

  it('正面证据那一格：adminBaseUrl 命中当前 host + 无工位 admin ⇒ 正常登录（管理台的本职）', async () => {
    const { wrapper, auth } = await loginOnAdminHost(
      () => jsonResponse(200, { adminBaseUrl: 'https://admin.fde.erix.vip:9443' }),
    );
    expect(wrapper.find('[data-test="login-entry-role-error"]').exists()).toBe(false);
    expect(auth.user).not.toBeNull();
  });
});
