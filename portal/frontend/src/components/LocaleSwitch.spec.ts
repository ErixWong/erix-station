// LocaleSwitch 单测（issue #101 P1）：菜单文案、切换生效 + 持久化、刷新后保持，
// 以及 i18n 基建的语言检测优先级（cookie → localStorage → 浏览器语言 → 兜底 zh-CN，#804）。
// 用真实 i18n 单例（与 main.ts 装配一致），不 mock t()。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import LocaleSwitch from './LocaleSwitch.vue';
import { LOCALE_STORAGE_KEY, LOCALE_USER_CHOSEN_KEY, createAppI18n, detectLocale, i18n, seedLocaleCookie, setLocale } from '../i18n';
import { clearLocaleCookie, readLocaleChosenCookie, readLocaleCookie, writeLocaleCookie } from '../lib/localeCookie';
import { useAuthStore } from '../stores/auth';

function mountSwitch(): VueWrapper {
  return mount(LocaleSwitch, { global: { plugins: [i18n] } });
}

function menuItems(wrapper: VueWrapper) {
  return wrapper.findAll('[role="menuitem"]');
}

/** 展开下拉并点选指定语言（'中文' / 'English'）。 */
async function pick(wrapper: VueWrapper, label: '中文' | 'English') {
  await wrapper.find('button').trigger('click');
  const target = menuItems(wrapper).find((i) => i.text() === label);
  if (!target) throw new Error(`菜单项 ${label} 不存在`);
  await target.trigger('click');
}

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
  // ⚠ #804：setLocale 现在**双写**，上面那句会顺手写下 cookie='zh-CN'；cookie 必须在它之后清，
  // 否则默认态就带着一份 cookie 偏好，会把「localStorage 优先于浏览器语言」这类用例挤到 cookie
  // 分支上去。jsdom 的 document.cookie 在同一文件里是共享的，不清就会跳用例污染。
  clearLocaleCookie();
  // #902 ①：登录态用例里 setLocale(fromUser) 会多写一份 `locale_chosen` 标记 cookie；基线前一并清，
  // 避免跳用例残留（本文件不直接断这个标记，但保持 jar 干净与 auth-locale.spec 同口径）。
  document.cookie = 'locale_chosen=; Path=/; Max-Age=0';
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('LocaleSwitch', () => {
  it('默认 zh-CN：按钮显示当前语言，展开后两项为「中文」/「English」', async () => {
    const wrapper = mountSwitch();
    expect(wrapper.find('button').text()).toContain('中文');
    expect(wrapper.find('button').attributes('aria-expanded')).toBe('false');
    expect(menuItems(wrapper)).toHaveLength(0); // 默认收起

    await wrapper.find('button').trigger('click');
    expect(menuItems(wrapper).map((i) => i.text())).toEqual(['中文', 'English']);
    expect(wrapper.find('button').attributes('aria-expanded')).toBe('true');
  });

  it('切到 English：按钮文案变英文、菜单收起、localStorage 与 <html lang> 同步', async () => {
    const wrapper = mountSwitch();
    await pick(wrapper, 'English');

    expect(wrapper.find('button').text()).toContain('English');
    expect(wrapper.find('button').attributes('aria-label')).toBe('Language'); // locale.* 文案随语言变
    expect(menuItems(wrapper)).toHaveLength(0); // 选完自动收起
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    // #804：cookie 那份必须同步写上，否则管理台（另一个 origin）依旧读不到。
    expect(readLocaleCookie()).toBe('en');
  });

  it('刷新后保持：localStorage 已存 en，重建 i18n 仍按 en 初始化', async () => {
    const wrapper = mountSwitch();
    await pick(wrapper, 'English');

    // 「刷新」= 重新走一遍 detectLocale + createI18n（index.ts 的初始化路径）
    expect(detectLocale()).toBe('en');
    expect(createAppI18n().global.locale.value).toBe('en');
  });
});

describe('locale 检测优先级（i18n 基建）', () => {
  function stubBrowserLanguage(language: string) {
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue(language);
  }

  it('localStorage 合法偏好优先于浏览器语言', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    stubBrowserLanguage('zh-CN');
    expect(detectLocale()).toBe('en');
  });

  it('localStorage 脏值忽略：浏览器语言 zh 开头 → zh-CN，否则 en', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'fr-FR'); // 非受支持值
    stubBrowserLanguage('zh-TW');
    expect(detectLocale()).toBe('zh-CN');

    stubBrowserLanguage('fr-FR');
    expect(detectLocale()).toBe('en');
  });

  it('无偏好且浏览器语言为空 → 兜底 zh-CN', () => {
    stubBrowserLanguage('');
    expect(detectLocale()).toBe('zh-CN');
  });

  // 以下三条是 #804 换载体后的新口径：cookie 是跨 origin 那一份，所以它赢，但只对**合法值**赢。
  it('cookie 与 localStorage 冲突 ⇒ cookie 优先（不共享的那份不能反过来覆盖共享的那份）', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN');
    writeLocaleCookie('en');
    expect(detectLocale()).toBe('en');
  });

  it('cookie 脏值（非受支持语言）忽略 ⇒ 落回 localStorage；localStorage 也没有 ⇒ 落回浏览器语言', () => {
    document.cookie = 'locale=fr; Path=/';

    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    stubBrowserLanguage('zh-CN');
    expect(detectLocale()).toBe('en'); // 脏 cookie 不得抢在合法 localStorage 之前

    localStorage.clear();
    expect(detectLocale()).toBe('zh-CN'); // 也不能把浏览器语言吞掉
  });

  it('禁用存储（localStorage 与 cookie 两种持久化都坏）：setLocale 本次会话仍生效，只是没持久化', () => {
    // 两种持久化都坏才算真兜底：光让 setItem 抛错只能证「localStorage 坏了本次仍生效」，
    // 但 setLocale 之后还会写 cookie，必须把 cookie 也变成写不进，才能证明「两种都坏仍生效」。
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    // cookie 也写不进（afterEach 的 vi.restoreAllMocks() 会复原这个 accessor spy，不污染后续用例）。
    vi.spyOn(document, 'cookie', 'set').mockImplementation(() => {
      throw new Error('cookie disabled');
    });
    setLocale('en');
    expect(i18n.global.locale.value).toBe('en');
    expect(document.documentElement.lang).toBe('en');
  });
});

describe('#1009 seedLocaleCookie：启动把界面语言回写 cookie（三条边界）', () => {
  it('localStorage 来的界面语言（cookie 空）会被回写成合法 cookie', () => {
    setLocale('en'); // 界面=en（老载体下同时落了 localStorage）
    clearLocaleCookie(); // 模拟老载体尚未回写 cookie
    expect(readLocaleCookie()).toBeNull();
    seedLocaleCookie();
    expect(readLocaleCookie()).toBe('en');
  });

  it('cookie 已有合法值⇒不重写（不被当前界面语言覆盖、不续期）', () => {
    setLocale('en'); // 界面=en
    writeLocaleCookie('zh-CN'); // cookie 已有合法值，且与界面语言不同
    seedLocaleCookie();
    expect(readLocaleCookie()).toBe('zh-CN');
  });

  it('cookie 是脏值⇒被覆盖成当前界面语言的合法值', () => {
    setLocale('en'); // 界面=en
    document.cookie = 'locale=fr; Path=/'; // 脏值：不是受支持的语言
    seedLocaleCookie();
    expect(readLocaleCookie()).toBe('en');
  });

  it('seedLocaleCookie 不写 locale_chosen 标记（那枚标记由 setLocale(fromUser) 独占）', () => {
    setLocale('en');
    clearLocaleCookie(); // 清空⇒seedLocaleCookie 会真的写 locale
    seedLocaleCookie();
    expect(readLocaleCookie()).toBe('en'); // 确实写了 locale
    expect(readLocaleChosenCookie()).toBe(false); // 但没碰 locale_chosen
  });

  // 评审（copilot cp-2612020016-787kn2 建议①）：「不碰标记」只测了「原本没有」，挡不住
  // 「顺手把已有标记清掉」这种变异——那会让「用户亲自选过语言」这条判据凭空失效
  // （账号默认语言重新开始抢界面）。这里补上「已有标记必须原样留着」。
  it('已有 locale_chosen 标记时，seedLocaleCookie 不把它清掉', () => {
    setLocale('en', { fromUser: true }); // 用户真的点过开关 ⇒ 标记立起来
    expect(readLocaleChosenCookie()).toBe(true);
    clearLocaleCookie(); // 只清偏好，标记留着（模拟「偏好载体丢了、标记还在」）
    seedLocaleCookie();
    expect(readLocaleCookie()).toBe('en');
    expect(readLocaleChosenCookie()).toBe(true); // 标记必须原样留着
  });
});

// #828 P2：已登录时切换器顺手回写 PATCH /api/me/locale（失败静默）；未登录不发。
describe('LocaleSwitch · #828 回写账号语言', () => {
  function mountWithAuth(loggedIn: boolean): VueWrapper {
    const pinia = createPinia();
    setActivePinia(pinia);
    const auth = useAuthStore();
    auth.user = loggedIn
      ? { id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local' }
      : null;
    return mount(LocaleSwitch, { global: { plugins: [pinia, i18n] } });
  }

  function stubFetch(responder: () => Response) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      return responder();
    }));
    return calls;
  }

  it('已登录点 English ⇒ 发一次 PATCH /api/me/locale，body {"locale":"en"}', async () => {
    const calls = stubFetch(() => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const w = mountWithAuth(true);
    await pick(w, 'English');
    await flushPromises();
    const patch = calls.filter((c) => c.url === '/api/me/locale');
    expect(patch).toHaveLength(1);
    expect(patch[0].init?.method).toBe('PATCH');
    expect(JSON.parse(String(patch[0].init?.body))).toEqual({ locale: 'en' });
  });

  it('回写返回 500 ⇒ 切换仍生效、不弹红条', async () => {
    stubFetch(() => new Response(JSON.stringify({ error: { code: 'x', message: 'boom' } }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }));
    const w = mountWithAuth(true);
    await pick(w, 'English');
    await flushPromises();
    expect(i18n.global.locale.value).toBe('en'); // 界面已切过去
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en');
    expect(w.find('button').text()).toContain('English');
    expect(w.find('[role="alert"]').exists()).toBe(false); // 不弹红条
  });

  it('未登录点 English ⇒ 一个请求都不发（只落本地，#902 ② 不再记 pending）', async () => {
    const calls = stubFetch(() => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const w = mountWithAuth(false);
    await pick(w, 'English');
    await flushPromises();
    expect(calls).toHaveLength(0);
    expect(i18n.global.locale.value).toBe('en'); // 本地切换照常生效
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en');
    // #902 ②：无会话点开关是**这台设备**的偏好，不是某个人的账号偏好 ⇒ **不记 pending**。
    // 旧代码会记一个 NO_SESSION_LOCALE_OWNER 哨兵、留给「下一个登录者」⇒ 共享设备上替别人写账号。
    expect(useAuthStore().pendingLocaleWrite).toBeNull();
  });

  it('#902 ② 无会话（未就绪）点 English ⇒ 不发也不记 pending；/api/me 回来后仍 0 PATCH（不替下一个人补发）', async () => {
    // 旧代码的「未就绪 ⇒ 记无主哨兵 ⇒ /api/me 回来后补发」这条链在 #902 ② 被拆掉：
    // 无会话（登录页 / 刚导航到另一 origin 后 pinia 的 /api/me 探测还没回）⇒ **不记 pending**。
    // 因而 ensureMe 把会话拉回来后，flushPendingLocale 无 pending 可发 ⇒ 全程零 PATCH。
    // 要把这个选择写进账号，得登录后再点一次（pending 是内存态、刷新即丢，故意不持久化）。
    const pinia = createPinia();
    setActivePinia(pinia);
    const auth = useAuthStore();
    auth.user = null; // 无会话（导航后 pinia 的 /api/me 探测还没回）
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      // /api/me 回来带一个与当前不同的账号值（zh-CN）；PATCH 一律 200（本例应一次 PATCH 都不发）。
      if (url === '/api/me') {
        return new Response(JSON.stringify({ user: { id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local', locale: 'zh-CN' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    const w = mount(LocaleSwitch, { global: { plugins: [pinia, i18n] } });

    await pick(w, 'English');
    await flushPromises();
    expect(calls.filter((c) => c.url === '/api/me/locale')).toHaveLength(0); // 无会话：一个回写都不发
    expect(auth.pendingLocaleWrite).toBeNull(); // #902 ②：选择只落本地，不再排队

    await auth.ensureMe(); // /api/me 回来 ⇒ 会话就绪（alice）
    await flushPromises();
    // 就绪后也没有 pending 可补发 ⇒ 仍零 PATCH（不把无会话那一下塑给这个账号）。
    expect(calls.filter((c) => c.url === '/api/me/locale')).toHaveLength(0);
    expect(auth.pendingLocaleWrite).toBeNull();
  });

  it('已登录点 English ⇒ PATCH body {"locale":"en"}，且写入 locale.userChosen 标记', async () => {
    const calls = stubFetch(() => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const w = mountWithAuth(true);
    await pick(w, 'English');
    await flushPromises();
    const patch = calls.filter((c) => c.url === '/api/me/locale');
    expect(patch).toHaveLength(1);
    expect(JSON.parse(String(patch[0].init?.body))).toEqual({ locale: 'en' });
    // #828：用户亲自点开关 ⇒ setLocale 传 fromUser ⇒ `locale.userChosen` 标记立起。
    expect(localStorage.getItem(LOCALE_USER_CHOSEN_KEY)).toBe('1');
  });

  it('localeSyncFailed=true ⇒ 提示那一行出现在 DOM（用 data-test 定位，不挑 class）', () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const auth = useAuthStore();
    auth.user = { id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local' };
    auth.localeSyncFailed = true; // 直接置位：本例只证「旗标 true ⇒ 提示行渲染」，**不覆盖置位来源**。
    // 失败到底怎么把旗标置 true（当场 PATCH / 延迟补发两条发送路径）分别另见本文件「回写失败」一例与 stores/auth-locale.spec.ts。
    const w = mount(LocaleSwitch, { global: { plugins: [pinia, i18n] } });
    expect(w.find('[data-test="locale-sync-failed"]').exists()).toBe(true);
  });

  it('回写失败 ⇒ 提示出现且 localeSyncFailed=true；再点一次成功 ⇒ 提示消失且复位 false', async () => {
    let fail = true;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      return fail
        ? new Response(JSON.stringify({ error: { code: 'x', message: 'boom' } }),
            { status: 500, headers: { 'Content-Type': 'application/json' } })
        : new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    const w = mountWithAuth(true);
    await pick(w, 'English');
    await flushPromises();
    expect(useAuthStore().localeSyncFailed).toBe(true); // 静默失败但旗标可见
    expect(w.find('[data-test="locale-sync-failed"]').exists()).toBe(true); // 提示行出现
    fail = false;
    await pick(w, '中文'); // 再点一次 ⇒ 下一次尝试开始置回 false，成功后保持 false
    await flushPromises();
    expect(useAuthStore().localeSyncFailed).toBe(false);
    expect(w.find('[data-test="locale-sync-failed"]').exists()).toBe(false); // 提示消失
    expect(calls.filter((c) => c.url === '/api/me/locale')).toHaveLength(2); // 两次尝试都发了
  });
});

describe('#1009 启动路径：模块初始化真的调了 seedLocaleCookie', () => {
  it('重建模块后启动即把 localStorage 的界面语言回写 cookie', async () => {
    vi.resetModules(); // 清掉模块注册表，重新评估 i18n 模块初始化
    localStorage.setItem('locale', 'en'); // 界面语言来自 localStorage（老载体）
    clearLocaleCookie();
    expect(readLocaleCookie()).toBeNull();
    await import('../i18n'); // 模块顶层跑 detectLocale()=en + seedLocaleCookie()
    expect(readLocaleCookie()).toBe('en'); // 启动就回写了，而不是只导出一个没人用的函数

    // 本例会重建 i18n 单例并改全局态，跑完清干净，不污染同文件其它用例。
    localStorage.removeItem('locale');
    clearLocaleCookie();
  });
});
