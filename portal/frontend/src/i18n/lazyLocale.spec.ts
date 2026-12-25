// issue #1270：i18n 语言表**按需加载**的行为钉死。
// 契约：首屏静态闭包里只有「当前语言」那一份语言表（现在默认/`fallbackLocale` 是 `zh-CN`）；
// 另一份（`en`）在切到它时才 `import()`。这份 spec 覆盖三件事：
//   (c) 首屏只带当前语言那一份（`en` 不在实例里、不来自静态 import）；
//   (b) 切换语言的**加载期间**不渲染裸键名（回落到静态在内存的 `zh-CN` 旧语言）；
//   (a) 另一份语言表**未加载**时也能正确切——`await setLocale('en')` 之后语言表就绪、文案变英文。
//
// 每个用例都 `vi.resetModules()` + 重新 `import('./index')`：拿到一个全新的全局 `i18n`
// （只有静态 `zh-CN`，`en` 尚未加载），从而每个用例都能从「另一份语言表未加载」这个起点出发。
// 值对照用测试里**静态** import 的两份语言表做真值来源（只有测试这么做，生产装配走动态 import）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from './locales/en';
import { zhCN } from './locales/zh-CN';

async function freshI18nModule() {
  vi.resetModules();
  localStorage.clear();
  // 清掉上残留的语言 cookie（key 见 src/lib/localeCookie.ts），让 detectLocale 回到默认 zh-CN。
  document.cookie = 'locale=; Max-Age=0; path=/';
  document.cookie = 'locale_chosen=; Max-Age=0; path=/';
  return import('./index');
}

describe('#1270 语言表按需加载', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('c：首屏只静态带当前语言（zh-CN），en 不在实例里（若改回静态 import 会红）', async () => {
    const mod = await freshI18nModule();
    // 全局实例里只有静态那一份（fallback + 默认 zh-CN），en 还没进 messages。
    expect(mod.i18n.global.availableLocales).toEqual(['zh-CN']);
    expect(mod.i18n.global.availableLocales).not.toContain('en');
    // createAppI18n 造的新实例同样只带 zh-CN —— 一旦把 `en` 改回静态 `messages`，这里会多出
    // 'en' 而红（这正是「靠删键/静态塞回」蒙混过关的反例闸）。
    expect(mod.createAppI18n().global.availableLocales).toEqual(['zh-CN']);
  });

  it('a+b：切到尚未加载的 en —— 加载期间是 fallback（中文）不裸键名，await 之后是英文', async () => {
    const mod = await freshI18nModule();
    const g = mod.i18n.global;
    const key = 'common.copy';
    // 起点：当前是 zh-CN，语言表就绪，取到中文值。
    expect(g.availableLocales).not.toContain('en');
    expect(g.t(key)).toBe(zhCN.common.copy);
    expect(g.t('locale.label')).toBe(zhCN.locale.label);

    // 触发切换但先不 await：locale 已指向 en，但 en 语言表此刻还没加载。
    const pending = mod.setLocale('en', { fromUser: true });
    expect(pending).toBeInstanceOf(Promise); // setLocale 现在返回「等加载完成」的 promise

    // 加载期间：每个键都回落到静态在内存的 zh-CN（旧语言），既不是裸键名、也不是英文。
    expect(g.t(key)).toBe(zhCN.common.copy); // 仍是旧语言（中文），不是键名
    expect(g.t(key)).not.toBe(key); // 明确：没有渲染裸键名
    expect(g.t('locale.label')).toBe(zhCN.locale.label); // 中文，不是 'Language'
    expect(g.t('locale.label')).not.toBe('locale.label'); // 不是裸键名

    // 等加载完成：语言表就绪后自动重渲染成英文。
    await pending;
    expect(g.availableLocales).toContain('en');
    expect(g.t(key)).toBe(en.common.copy); // 'Copy'
    expect(g.t(key)).not.toBe(zhCN.common.copy); // 已切到英文
    expect(g.t('locale.label')).toBe(en.locale.label); // 'Language'
  });

  it('a：切到 zh-CN（静态那份）时 promise 立即就绪，不触发动态加载', async () => {
    const mod = await freshI18nModule();
    const g = mod.i18n.global;
    // 先把 en 加载进来。
    await mod.setLocale('en', { fromUser: true });
    expect(g.t('common.copy')).toBe(en.common.copy);
    // 切回 zh-CN：静态那份一直在，setLocale 返回的 promise 立刻 resolve，且仍是中文。
    await mod.setLocale('zh-CN');
    expect(g.t('common.copy')).toBe(zhCN.common.copy);
  });

  it('d：语言表加载失败 ⇒ setLocale 返回 false 且保持旧语言（不静默失配、不写偏好）', async () => {
    vi.resetModules();
    localStorage.clear();
    document.cookie = 'locale=; Max-Age=0; path=/';
    document.cookie = 'locale_chosen=; Max-Age=0; path=/';
    // jsdom 的 navigator.language 是 en-US ⇒ 不钉一下 `detectLocale()` 会选 en（而 en 表此时还没加载）。
    document.cookie = 'locale=zh-CN; path=/';
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // 让动态 import('./locales/en') 直接失败（模拟 chunk 下载失败）。
    vi.doMock('./locales/en', () => {
      throw new Error('chunk load failed');
    });
    try {
      const mod = await import('./index');
      const g = mod.i18n.global;
      expect(g.locale.value).toBe('zh-CN');
      const ok = await mod.setLocale('en', { fromUser: true });
      expect(ok).toBe(false); // 失败可被调用方识别，不伪装成成功
      // 保持旧语言：locale / <html lang> / 实际文案三者一致，不出现「lang=en 但只渲染中文」。
      expect(g.locale.value).toBe('zh-CN');
      expect(document.documentElement.lang).toBe('zh-CN');
      expect(g.t('common.copy')).toBe(zhCN.common.copy);
      // 失败不得写入偏好（cookie / localStorage / userChosen 标记都不动）。
      expect(localStorage.getItem('locale')).toBeNull();
      expect(localStorage.getItem('locale.userChosen')).toBeNull();
      expect(errSpy).toHaveBeenCalled();
    } finally {
      vi.doUnmock('./locales/en');
      errSpy.mockRestore();
      vi.resetModules();
    }
  });
});
