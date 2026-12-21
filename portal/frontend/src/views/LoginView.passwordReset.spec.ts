// 工单 feat-261211-05（issue #1034）：登录页「忘记口令？」两步重设的交互单测。
// 单独成文件（不塞进 1153 行的 LoginView.spec.ts）：那条链有它自己的判据，混进去只会让两边都被
// 对方的 setup 绊倒。装配口径与 LoginView.spec.ts 一致：真实 i18n（不 mock t）、默认 zh-CN、
// 真 router（memory history）、fetch 用 vi.stubGlobal 桩。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory } from 'vue-router';
import LoginView from './LoginView.vue';
import { createAppRouter } from '../router';
import { useAuthStore } from '../stores/auth';
import { i18n, setLocale } from '../i18n';
import { zhCN } from '../i18n/locales/zh-CN';
import { en } from '../i18n/locales/en';
import { PASSWORD_RESET_REQUEST_PATH, PASSWORD_RESET_VERIFY_PATH, usePasswordResetStore } from '../stores/passwordReset';

enableAutoUnmount(afterEach);

const CJK = /[\u4e00-\u9fff]/;

/** 防枚举文案（工单红线，逐字钉住）：改这个字面量必须同时改两份 locale，否则这条断言就红。 */
const CODE_SENT_TEXT = '如果该账号存在并绑定了邮箱，验证码已发出';

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/**
 * 「这台浏览器没登录」的默认应答（`GET /api/me` ⇒ 401）。
 * ⚠ 不能让兜底分支回 200：auth store 的 `ensureMe()` 写的是 `this.user = me.user`，一个「200 但 body
 * 里没有 user」的形状会把 `user` 写成 `undefined`，于是「重设之后仍然没有会话」这条判据就失真了。
 */
function loggedOut(): Response {
  return jsonResponse(401, { error: { code: 'unauthorized', message: 'no session' } });
}

interface ResetHandlers {
  /** `POST /api/auth/password-reset/request` 的应答（缺省 200 `{status:'code_sent'}`）。允许返回 Promise（延迟应答，竞态用例要用）。 */
  request?: () => Response | Promise<Response>;
  /** `POST /api/auth/password-reset/verify` 的应答（缺省 200 `{status:'ok'}`）。 */
  verify?: () => Response | Promise<Response>;
  /** 其余端点（`/api/me`、`/api/site`、`/api/auth/login`…）的应答，缺省按未登录处理。 */
  other?: (url: string) => Response;
}

/** 造 fetch 桩并记下每一次调用（重设链路只该打那两个端点，别的都算旁路）。 */
function stubResetFetch(h: ResetHandlers = {}) {
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes(PASSWORD_RESET_VERIFY_PATH)) return h.verify ? h.verify() : jsonResponse(200, { status: 'ok' });
    if (url.includes(PASSWORD_RESET_REQUEST_PATH)) {
      return h.request ? h.request() : jsonResponse(200, { status: 'code_sent' });
    }
    return h.other ? h.other(url) : loggedOut();
  });
  vi.stubGlobal('fetch', fetchFn);
  return fetchFn;
}

function callsTo(fetchFn: ReturnType<typeof stubResetFetch>, fragment: string) {
  return fetchFn.mock.calls.filter(([u]) => String(u).includes(fragment));
}

async function mountLogin() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = createAppRouter(createMemoryHistory());
  router.push('/login');
  await router.isReady();
  const wrapper = mount(LoginView, { global: { plugins: [pinia, router, i18n] } });
  return { wrapper, router, auth: useAuthStore() };
}

type Wrapper = Awaited<ReturnType<typeof mountLogin>>['wrapper'];

/** 打开面板并走完第一步（返回时界面在第二步：验证码 + 新口令 + 确认）。 */
async function openPanelAndRequest(wrapper: Wrapper) {
  await wrapper.find('[data-test="forgot-password-link"]').trigger('click');
  await wrapper.find('[data-test="forgot-password-login"]').setValue('alice');
  await wrapper.find('[data-test="forgot-password-panel"] form').trigger('submit.prevent');
  await flushPromises();
}

/** 第二步填表并提交（口令是否一致由入参决定）。 */
async function fillVerifyForm(wrapper: Wrapper, values: { code: string; fresh: string; confirm: string }) {
  await wrapper.find('[data-test="forgot-password-code"]').setValue(values.code);
  await wrapper.find('[data-test="forgot-password-new"]').setValue(values.fresh);
  await wrapper.find('[data-test="forgot-password-confirm"]').setValue(values.confirm);
  await wrapper.find('[data-test="forgot-password-panel"] form').trigger('submit.prevent');
  await flushPromises();
}

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
  vi.unstubAllGlobals();
});
afterEach(() => vi.unstubAllGlobals());

describe('LoginView 忘记口令（issue #1034 两步重设）', () => {
  it('点「忘记口令？」⇒ 重设面板出现、登录表单隐藏（卡片内切面板，不是新路由）', async () => {
    stubResetFetch();
    const { wrapper, router } = await mountLogin();
    expect(wrapper.find('[data-test="forgot-password-panel"]').exists()).toBe(false);
    await wrapper.find('[data-test="forgot-password-link"]').trigger('click');
    expect(wrapper.find('[data-test="forgot-password-panel"]').exists()).toBe(true);
    // 登录面整块隐掉（第一步与二因素第二步的输入框都不在屏上）。
    expect(wrapper.find('#loginName').exists()).toBe(false);
    expect(wrapper.find('#loginPass').exists()).toBe(false);
    expect(wrapper.find('[data-test="forgot-password-login"]').exists()).toBe(true);
    // 不开新路由：仍在 /login。
    expect(router.currentRoute.value.path).toBe('/login');
  });

  it('#1220/#1214 一张卡：识别 → methods → pending 建起来，同一张卡上始终有「忘记口令？」', async () => {
    stubResetFetch({
      other: (url) => {
        if (url.includes('/api/auth/login/preflight')) {
          return jsonResponse(200, { required: ['password', 'totp'] });
        }
        if (url.includes('/api/auth/login')) {
          return jsonResponse(200, {
            status: 'pending', pending_token: 'ptok', expires_in: 120,
            required: ['password', 'totp'], verified: ['password'],
          });
        }
        return loggedOut();
      },
    });
    const { wrapper } = await mountLogin();
    // ① 识别步（identify）：只有登录名，没有口令框；「忘记口令？」就在这张卡上。
    await wrapper.find('#loginName').setValue('alice');
    expect(wrapper.find('#loginPass').exists()).toBe(false);
    expect(wrapper.find('[data-test="forgot-password-link"]').exists()).toBe(true);
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    // ② methods 步（尚未建 pending）：口令块按 required 渲染；「忘记口令？」仍在这张卡上（不切屏）。
    await wrapper.find('#loginPass').setValue('secret');
    expect(wrapper.find('[data-test="forgot-password-link"]').exists()).toBe(true);
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    // ③ pending 建立 ⇒ 口令块锁住（不重输口令），缺的 TOTP 块自己展开；「忘记口令？」依旧还在。
    expect(wrapper.find('#loginPass').attributes('disabled')).toBeDefined();
    expect(wrapper.find('#totpCode').exists()).toBe(true);
    expect(wrapper.find('[data-test="forgot-password-link"]').exists()).toBe(true);
  });

  it('第一步提交 ⇒ POST /api/auth/password-reset/request，body 只有 {login}', async () => {
    const fetchFn = stubResetFetch();
    const { wrapper } = await mountLogin();
    await openPanelAndRequest(wrapper);
    // 只数重设那一发：LoginView 自己会拉 `GET /api/site`（入口提示），不能拿 fetch 总次数当判据。
    const calls = callsTo(fetchFn, PASSWORD_RESET_REQUEST_PATH);
    expect(calls).toHaveLength(1);
    const [url, init] = calls[0];
    expect(String(url)).toBe(PASSWORD_RESET_REQUEST_PATH);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ login: 'alice' });
  });

  it('防枚举：第一步成功文案**逐字**是「如果该账号存在并绑定了邮箱，验证码已发出」', async () => {
    // 响应体里塞一个邮箱地址：前端若把响应的任何内容当文案（「已发送到 alice@…」），这条就红。
    stubResetFetch({ request: () => jsonResponse(200, { status: 'code_sent', email: 'alice@example.com' }) });
    const { wrapper } = await mountLogin();
    await openPanelAndRequest(wrapper);
    const notice = wrapper.find('[data-test="forgot-password-code-sent"]');
    expect(notice.exists(), '第二步要看得见那句防枚举提示').toBe(true);
    expect(notice.text()).toBe(CODE_SENT_TEXT);
    expect(wrapper.text()).toContain(CODE_SENT_TEXT);
    // 反向：不许出现「已发送到你的邮箱」那种存在性泄露，也不许把响应里的邮箱渲染出来。
    expect(wrapper.text()).not.toContain('已发送到你的邮箱');
    expect(wrapper.text()).not.toContain('alice@example.com');
    // 两份 locale 的字面值：中文侧就是这一句，英文侧不许夹汉字。
    expect(zhCN.passwordReset.codeSent).toBe(CODE_SENT_TEXT);
    expect(en.passwordReset.codeSent).not.toMatch(CJK);
  });

  it('第二步口令不一致 ⇒ 就地拦：不发请求、显示不一致提示', async () => {
    const fetchFn = stubResetFetch();
    const { wrapper } = await mountLogin();
    await openPanelAndRequest(wrapper);
    await fillVerifyForm(wrapper, { code: '123456', fresh: 'newPass123', confirm: 'otherPass123' });
    const mismatch = wrapper.find('[data-test="forgot-password-mismatch"]');
    expect(mismatch.exists()).toBe(true);
    expect(mismatch.text()).toBe(zhCN.passwordReset.mismatch);
    expect(callsTo(fetchFn, PASSWORD_RESET_VERIFY_PATH), '口令不一致时一发都不该发').toHaveLength(0);
    // 还停在第二步（没被当成成功跳回登录表单）。
    expect(wrapper.find('[data-test="forgot-password-panel"]').exists()).toBe(true);
  });

  it('第二步成功 ⇒ 回登录表单 + 「口令已重设，请用新口令登录」，且**不自动登录**', async () => {
    const fetchFn = stubResetFetch();
    const { wrapper, router, auth } = await mountLogin();
    await openPanelAndRequest(wrapper);
    await fillVerifyForm(wrapper, { code: '123456', fresh: 'newPass123', confirm: 'newPass123' });
    expect(wrapper.find('[data-test="forgot-password-panel"]').exists()).toBe(false);
    expect(wrapper.find('#loginName').exists(), '必须回到能输口令的登录表单').toBe(true);
    expect(wrapper.find('[data-test="password-reset-done"]').text()).toBe('口令已重设，请用新口令登录');
    // 重设已经把该账号的**全部旧会话**吊销 ⇒ 前端绝不自己建会话：没有会话、没发登录请求、没跳走。
    expect(auth.user).toBe(null);
    expect(callsTo(fetchFn, '/api/auth/login')).toHaveLength(0);
    expect(router.currentRoute.value.path).toBe('/login');
    expect(callsTo(fetchFn, PASSWORD_RESET_VERIFY_PATH)).toHaveLength(1);
  });

  it('第二步请求体是 {login, code, new_password}（契约的 snake_case 键名）', async () => {
    const fetchFn = stubResetFetch();
    const { wrapper } = await mountLogin();
    await openPanelAndRequest(wrapper);
    await fillVerifyForm(wrapper, { code: '246810', fresh: 'newPass123', confirm: 'newPass123' });
    const calls = callsTo(fetchFn, PASSWORD_RESET_VERIFY_PATH);
    expect(calls, 'verify 必须发出去').toHaveLength(1);
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ login: 'alice', code: '246810', new_password: 'newPass123' });
  });

  it('401 password_reset_code_invalid ⇒ 显示 errors.* 的本地化文案（不是服务端那句英文）', async () => {
    stubResetFetch({
      verify: () => jsonResponse(401, {
        error: { code: 'password_reset_code_invalid', message: 'Invalid or expired reset code' },
      }),
    });
    const { wrapper } = await mountLogin();
    await openPanelAndRequest(wrapper);
    await fillVerifyForm(wrapper, { code: '000000', fresh: 'newPass123', confirm: 'newPass123' });
    const box = wrapper.find('[data-test="forgot-password-error"]');
    expect(box.exists()).toBe(true);
    expect(box.text()).toBe(zhCN.errors.passwordResetCodeInvalid);
    expect(box.text()).not.toContain('Invalid or expired reset code');
    // 失败留在第二步（重填验证码就能再来），不回第一步、也不回登录表单。
    expect(wrapper.find('[data-test="forgot-password-code"]').exists()).toBe(true);
  });

  it('未收录的错误码退回服务端 message（toDisplayText 收口，前端不编文案）', async () => {
    stubResetFetch({
      verify: () => jsonResponse(400, {
        error: { code: 'validation_failed', message: 'Password too short', details: { field: 'new_password' } },
      }),
    });
    const { wrapper } = await mountLogin();
    await openPanelAndRequest(wrapper);
    await fillVerifyForm(wrapper, { code: '123456', fresh: 'a', confirm: 'a' });
    expect(wrapper.find('[data-test="forgot-password-error"]').text()).toBe('Password too short');
  });

  it('429 带 Retry-After: 30 ⇒ 冷却文案里出现 30（数字来自响应头）', async () => {
    stubResetFetch({
      verify: () => jsonResponse(429,
        { error: { code: 'rate_limited', message: 'Too many requests' } },
        { 'Retry-After': '30' }),
    });
    const { wrapper } = await mountLogin();
    await openPanelAndRequest(wrapper);
    await fillVerifyForm(wrapper, { code: '123456', fresh: 'newPass123', confirm: 'newPass123' });
    const cooldown = wrapper.find('[data-test="forgot-password-cooldown"]');
    expect(cooldown.exists(), '限流要说清等多久').toBe(true);
    expect(cooldown.text()).toContain('30');
    expect(wrapper.text()).toContain('30');
  });

  it('返回登录：两步都有关闭入口，关掉后回到登录表单且面板态归零', async () => {
    stubResetFetch();
    const { wrapper } = await mountLogin();
    // 第一步直接返回。
    await wrapper.find('[data-test="forgot-password-link"]').trigger('click');
    await wrapper.find('[data-test="forgot-password-back"]').trigger('click');
    expect(wrapper.find('[data-test="forgot-password-panel"]').exists()).toBe(false);
    expect(wrapper.find('#loginName').exists()).toBe(true);
    // 进第二步后返回 ⇒ 重新打开必须回到第一步（不留上一次的验证码与新口令）。
    await openPanelAndRequest(wrapper);
    await wrapper.find('[data-test="forgot-password-code"]').setValue('123456');
    await wrapper.find('[data-test="forgot-password-back"]').trigger('click');
    await wrapper.find('[data-test="forgot-password-link"]').trigger('click');
    expect(wrapper.find('[data-test="forgot-password-login"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="forgot-password-code"]').exists()).toBe(false);
  });

  it('英文界面：面板、防枚举提示与错误文案都走 en（换语言不露汉字）', async () => {
    stubResetFetch({
      verify: () => jsonResponse(401, {
        error: { code: 'password_reset_code_invalid', message: 'Invalid or expired reset code' },
      }),
    });
    const { wrapper } = await mountLogin();
    setLocale('en');
    await openPanelAndRequest(wrapper);
    expect(wrapper.find('[data-test="forgot-password-code-sent"]').text()).toBe(en.passwordReset.codeSent);
    await fillVerifyForm(wrapper, { code: '111111', fresh: 'newPass123', confirm: 'newPass123' });
    expect(wrapper.find('[data-test="forgot-password-error"]').text()).toBe(en.errors.passwordResetCodeInvalid);
    expect(wrapper.find('[data-test="forgot-password-panel"]').text()).not.toMatch(CJK);
  });
});

// ---------------------------------------------------------------------------
// 评审返修（PR #1049）：竞态与残留
// ---------------------------------------------------------------------------

describe('#1034 评审返修：竞态与残留', () => {
  // 复审要求补的那条（原用例只「关面板」、没有「新请求也在飞」⇒ 验不到旧请求的 finally
  //   会不会把新请求的 resetting 清掉，也就验不到「会不会永久卡在处理中」）。
  //   本用例用两个可控延迟请求把这条路径真正走一遍。
  it('① 两个请求交叠：旧请求回来既不许推进新面板，也不许清掉新请求的 resetting', async () => {
    const pending: Array<(r: Response) => void> = [];
    stubResetFetch({
      request: () => new Promise<Response>((res) => { pending.push(res); }),
      verify: () => jsonResponse(200, { status: 'ok' }),
    });
    const { wrapper } = await mountLogin();

    // 旧请求 A 起飞（alice）
    await wrapper.find('[data-test="forgot-password-link"]').trigger('click');
    await wrapper.find('[data-test="forgot-password-login"]').setValue('alice');
    await wrapper.find('[data-test="forgot-password-panel"] form').trigger('submit.prevent');
    await flushPromises();
    const store = usePasswordResetStore();
    expect(store.resetting).toBe(true);
    // 在途时「返回」必须禁用（第一道闸）
    expect(wrapper.find('[data-test="forgot-password-back"]').attributes('disabled')).toBeDefined();

    // 绕过 UI 关面板（A 仍在飞）→ 换登录名重开 → 新请求 B 起飞。
    //   走视图的 closeResetPanel（面板开关是视图态，`store.closeReset()` 只动 store 不动它）；
    //   `<script setup>` 未 defineExpose，setup 绑定只在 dev 的 `$.setupState` 上拿得到。
    const setupState = (wrapper.vm as unknown as { $: { setupState: Record<string, unknown> } }).$.setupState;
    (setupState.closeResetPanel as () => void)();
    await flushPromises();
    expect(store.resetting).toBe(false);
    await wrapper.find('[data-test="forgot-password-link"]').trigger('click');
    await wrapper.find('[data-test="forgot-password-login"]').setValue('bob');
    await wrapper.find('[data-test="forgot-password-panel"] form').trigger('submit.prevent');
    await flushPromises();
    expect(store.resetting).toBe(true);

    // A 这时才回来 ⇒ 代际已变：不许推进步骤、**不许清掉 B 的 resetting**
    pending[0]?.(jsonResponse(200, { status: 'code_sent' }));
    await flushPromises();
    expect(store.resetStep).toBe('request');
    expect(store.resetting).toBe(true);

    // B 回来 ⇒ 正常推进并复位
    pending[1]?.(jsonResponse(200, { status: 'code_sent' }));
    await flushPromises();
    expect(store.resetStep).toBe('verify');
    expect(store.resetting).toBe(false);
  });

  // ⚠ 判据边界（实测过变异，别把它读成更强的结论）：本用例证明的是
  //   「**跨面板会话不留残值**」——关闭再重开时三个输入框是空的。
  //   它**不能**归因到「close 路径清了」：`openResetPanel` 也会清，删掉 close 那次清理本用例仍绿
  //   （实测：只删 close ⇒ 14/14 绿；两条都删 ⇒ 本用例红）。要钉 close 路径本身，得把敏感输入
  //   搬进 store 再对 store 断言——那是设计改动，不在本单。所以这里如实只钉不变量。
  it('② 跨面板会话不留残值：关闭再重开，验证码与新口令都是空的', async () => {
    stubResetFetch({ request: () => jsonResponse(200, { status: 'code_sent' }) });
    const { wrapper } = await mountLogin();
    await openPanelAndRequest(wrapper);

    await wrapper.find('[data-test="forgot-password-code"]').setValue('123456');
    await wrapper.find('[data-test="forgot-password-new"]').setValue('brand-new-password');
    await wrapper.find('[data-test="forgot-password-confirm"]').setValue('brand-new-password');

    await wrapper.find('[data-test="forgot-password-back"]').trigger('click');
    await flushPromises();

    // 重开：三项必须是空的（不是「隐藏着但还留着」）
    await openPanelAndRequest(wrapper);
    expect((wrapper.find('[data-test="forgot-password-code"]').element as HTMLInputElement).value).toBe('');
    expect((wrapper.find('[data-test="forgot-password-new"]').element as HTMLInputElement).value).toBe('');
    expect((wrapper.find('[data-test="forgot-password-confirm"]').element as HTMLInputElement).value).toBe('');
  });
});

describe('#1034 复审返修：request 步的错误放行按 code 白名单', () => {
  // 复审应修：原来按 `status === 400` 放行服务端原文 ⇒ 若后端将来在该端点加一条带账号状态的 400
  // （例如 `email_not_registered`），界面就会替它广播「这个账号没有邮箱」，防枚举被状态码宽度抹掉。
  // 现在只放行 `code === 'validation_failed'`（形状错：说的是哪个字段）。
  it('400 但 code 不是 validation_failed ⇒ 显示通用文案，不显示服务端原文', async () => {
    stubResetFetch({
      request: () => jsonResponse(400, {
        error: { code: 'email_not_registered', message: '该账号没有绑定邮箱', retryable: false },
      }),
    });
    const { wrapper } = await mountLogin();
    await wrapper.find('[data-test="forgot-password-link"]').trigger('click');
    await wrapper.find('[data-test="forgot-password-login"]').setValue('alice');
    await wrapper.find('[data-test="forgot-password-panel"] form').trigger('submit.prevent');
    await flushPromises();

    const text = wrapper.text();
    expect(text).not.toContain('该账号没有绑定邮箱'); // 服务端原文一个字都不许露
    expect(text).toContain(zhCN.passwordReset.genericFailure);
  });

  it('400 且 code=validation_failed（形状错）⇒ 仍显示服务端原文', async () => {
    stubResetFetch({
      request: () => jsonResponse(400, {
        error: { code: 'validation_failed', message: 'login 为必填字段', retryable: false },
      }),
    });
    const { wrapper } = await mountLogin();
    await wrapper.find('[data-test="forgot-password-link"]').trigger('click');
    await wrapper.find('[data-test="forgot-password-login"]').setValue('alice');
    await wrapper.find('[data-test="forgot-password-panel"] form').trigger('submit.prevent');
    await flushPromises();

    expect(wrapper.text()).toContain('login 为必填字段');
  });
});
