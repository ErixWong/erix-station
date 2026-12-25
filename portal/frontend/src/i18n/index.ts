// i18n 基建（issue #101 P1）：createI18n（Composition API 模式）+ 语言检测 + 持久化。
//
// 语言优先级（#101 定的方案，#804 换了载体）：cookie('locale') 合法值 → localStorage('locale') 合法值
// → 浏览器语言（zh 开头 → zh-CN，否则 en）→ 兜底 zh-CN。偏好存 cookie + localStorage 两个本地载体；
// #828 起账号也存一份 `users.locale`（服务端字段，登录后由前端经 setLocale 灌进上面两个载体）。优先级：
// 本地已切过的优先（cookie → localStorage）；账号值只是「这台浏览器初次见面的种子」——用户**亲自点过
// 语言开关**（`locale.userChosen` 标记，见 `hasUserChosenLocale`）之后本地值说话、账号默认语言不再来抢
// （要不要跟随的判据在 stores/auth 的 applyAccountLocale）。「不上传服务端/用户表」这句在 #828 后已不成立。
// 为什么 cookie 排在 localStorage 之前（#804）：管理台 `admin.<伞域>:<端口>` 与用户面 `station.<伞域>`
// 是两个 **origin**，而 localStorage 按 origin 隔离、两边各存一份互不相通 ⇒ 用户面切了英文，管理台
// 还是读不到。同站 cookie（Domain = 父域）两边都看得见，所以「两边都有」时以 cookie 为准；
// localStorage 继续保留是兜底：禁用 cookie / 隐私模式下它同一会话内仍然能用（那条路不能断）。
// key 类型：locales/zh-CN.ts 的 MessageSchema 经 vue-i18n 泛型 + DefineLocaleMessage 注入（见 types.d.ts）。

import { createI18n } from 'vue-i18n';
import { readLocaleCookie, writeLocaleCookie, readLocaleChosenCookie, writeLocaleChosenCookie } from '../lib/localeCookie';
import { zhCN, type MessageSchema } from './locales/zh-CN';
// #1270：`en` 不再静态 import——改由 `ensureLocale` 里的动态 `import('./locales/en')` 按需加载，
// 让它退出首屏静态闭包。`zh-CN` 是 `fallbackLocale` + 默认语言，`detectLocale`/`seedLocaleCookie`
// 等同步链路必须能同步渲染出当前语言文案，故继续静态、永远打进首屏。

/** 支持的 locale 列表（新增语言时同步补 locales/<locale>.ts 与 messages）。 */
export const LOCALES = ['zh-CN', 'en'] as const;
export type AppLocale = (typeof LOCALES)[number];

/** 兜底语言：无持久化偏好且浏览器语言未知时使用。 */
export const DEFAULT_LOCALE: AppLocale = 'zh-CN';

/** localStorage 中语言偏好的键名。 */
export const LOCALE_STORAGE_KEY = 'locale';

/**
 * localStorage 中「这台浏览器上用户**亲自点过**语言开关」标记的键名（#828 复核查）。
 *
 * 为什么另起一个键而不是复用载体（cookie/localStorage 里的 locale 值）：`setLocale` 会双写载体，
 * 而账号种子初次登录时也会走 `setLocale` ⇒ 载体里很快就有了值，「载体里有没有值」从此恒真，
 * 没法区分「用户选的」和「账号灌进来的」。这个标记**只在用户亲自点开关时**立（见 `setLocale` 的
 * `fromUser`），账号种子不立它 ⇒ 「要不要跟随账号默认语言」的判据才不会被种子自己污染。
 *
 * ⚠ #902 ①：这里只是 localStorage 那一份标记；`setLocale` 的 `fromUser` 还会**同时**写一个跨子域
 * 的 `locale_chosen` cookie（见 `lib/localeCookie`）。判据 `hasUserChosenLocale` 读两者的「或」。
 */
export const LOCALE_USER_CHOSEN_KEY = 'locale.userChosen';

/** 运行时判定字符串是否为受支持的 locale（localStorage 里可能是任意脏值）。 */
export function isAppLocale(value: unknown): value is AppLocale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/** 读取 localStorage 偏好；隐私模式/禁用存储时静默降级为「无偏好」。 */
function readStoredLocale(): string | null {
  try {
    return localStorage.getItem(LOCALE_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * 本地（这个浏览器）是否已经对语言**表过态**：同站 cookie 或 localStorage 任一持有受支持的
 * 合法值即算「表过态」。#828：这是「要不要应用账号上存的语言值」的唯一判据（见 `stores/auth`
 * 的 `applyAccountLocale`）。
 *
 * 语义：**账号值是「这台浏览器/设备第一次见面时的种子」，不是「压过本地选择的主人」**。
 * 换设备 / 清了站点数据时两个载体都空 ⇒ 账号值生效；同一浏览器里用户点过语言开关之后
 * （`setLocale` 会双写 cookie + localStorage）⇒ 本地值说话，账号值不得反过来盖掉刚选的那个。
 *
 * 两个载体都要看的原因：cookie 是**唯一跨 origin** 的那一份（管理台与用户面是两个 host，
 * localStorage 各存各的，#804），localStorage 是禁 cookie/隐私模式时的兜底——任一有有效值
 * 都说明「这个浏览器已经有人做过选择」，不能只查 cookie 而漏掉只在 localStorage 表过态的情形。
 */
export function hasLocalLocalePreference(): boolean {
  if (isAppLocale(readLocaleCookie())) return true;
  return isAppLocale(readStoredLocale());
}

/**
 * 这台浏览器上用户是否**亲自点过**语言开关（载体里有值不算，只认 `locale.userChosen` 标记）。
 *
 * 这是「要不要跟随账号默认语言」的唯一判据（见 `stores/auth` 的 `applyAccountLocale`）：
 * - **没点过** ⇒ 账号默认语言变了会跟随（含初次登录灌种子、以及用户后来在别处改了账号默认语言）；
 * - **点过** ⇒ 本地说话，账号值不再抢（这台浏览器是用户自己定的语言，账号值只是初次见面的种子）；
 * - **清了站点数据** ⇒ 标记随载体一起没了 ⇒ 回到「新设备」= 账号值重新生效。
 *
 * #902 ①：判据取 **cookie 或 localStorage 任一为真**，因为「点过开关」这个事实必须与 `locale` 偏好
 * **同作用域**：`locale` cookie 是 `Domain=父域`、两个子域共享的那一份，而 localStorage 按 origin
 * 各存一份。若标记只落 localStorage，在管理台点了 English、到用户面 origin 读不到标记 ⇒ 账号值
 * 盖掉那份**共享** cookie ⇒ 回到管理台又变回账号语言。所以 `setLocale(fromUser)` 除了写这份
 * localStorage 标记，还会写一个同样 `Domain=父域` 的 `locale_chosen` cookie（见 `lib/localeCookie`），
 * 两边任一有都算「点过」。
 *
 * 隐私模式/禁用存储 ⇒ 两边都立不起来 ⇒ 静默返回 false（退化成「每次都像新设备」，账号种子仍可用）。
 * 「清站点数据 ⇒ 回到新设备」这条仍成立：cookie 与 localStorage 一起被清 ⇒ 两个判据同时落空。
 */
export function hasUserChosenLocale(): boolean {
  // cookie 那份跨子域可见（#902 ① 的主体）；两个来源各自静默，任一为真即算「点过」。
  if (readLocaleChosenCookie()) return true;
  try {
    return localStorage.getItem(LOCALE_USER_CHOSEN_KEY) === '1';
  } catch {
    return false;
  }
}

/** 按优先级检测初始语言：cookie → localStorage → navigator.language → zh-CN（#804）。 */
export function detectLocale(): AppLocale {
  // cookie 先：它是唯一跨 origin 可见的那一份（管理台与用户面是两个 host，localStorage 各存各的）。
  // 值在这里就要过 isAppLocale：cookie 是用户可以自己改的输入，脏值不能直接当 locale 用。
  const fromCookie = readLocaleCookie();
  if (isAppLocale(fromCookie)) return fromCookie;

  const stored = readStoredLocale();
  if (isAppLocale(stored)) return stored;

  // 非浏览器环境（无 navigator）走兜底；浏览器语言为 zh 开头取 zh-CN，其余一律 en。
  const nav = typeof navigator !== 'undefined' ? navigator.language : '';
  if (!nav) return DEFAULT_LOCALE;
  return nav.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

/**
 * #1009：把**启动时检测到的语言**回写到 `locale` cookie。
 *
 * 为什么必须有这一步：cookie 是服务端决定下发文案语言的唯一客户端信号（`portal/src/locale.js`
 * 的 `resolveRequestLocale` 只认 `Cookie: locale=` → `Accept-Language`），而 `setLocale()` 只在
 * 「用户亲手点开关」与「账号语言种子」两条路上写它。若界面语言来自 `localStorage`（#804 之前
 * 只存 localStorage 的老载体），cookie 恒空 ⇒ 中文浏览器下服务端按 `Accept-Language` 回落中文，
 * 界面英文而报错中文（登录失败提示是用户最先撞到的那个）。
 *
 * 三条边界：
 * - **已有合法 cookie ⇒ 什么都不做**：不重写（避免每次加载都给 Max-Age 续期）、也不碰 `locale_chosen`。
 * - **不写 `locale_chosen` 标记**：那枚标记的语义是「用户亲自点过开关」，由 `setLocale(fromUser)`
 *   独占；这里只是把已经生效的界面语言同步给服务端，不构成用户选择。
 * - 写失败（隐私模式 / 禁 cookie）静默：`writeLocaleCookie` 自带 try/catch，本次会话仍按内存里的
 *   locale 走，与 `setLocale` 的降级口径一致。
 */
export function seedLocaleCookie(): void {
  if (isAppLocale(readLocaleCookie())) return; // 已有合法值：不动（脏值才会被覆盖成当前界面语言）
  writeLocaleCookie(i18n.global.locale.value);
}

/**
 * #1270：非当前语言的语言表**按需加载**。
 *
 * 只有 `zh-CN` 静态打进首屏（它是 `fallbackLocale` + 默认语言，启动/切换等同步链路要能同步出文案）。
 * 其余语言（现在只有 `en`）从首屏静态闭包里摘出去、放进一个动态 chunk，切到该语言时才 `import()`。
 * 模块图静态扫描只认 `import(...)` 这个**动态**调用点，故 `en` 不进 `WorkbenchView` 的静态 imports
 * （口径见 `scripts/frontend-firstload-budget.mjs`：只沿 `imports` 递归、排除 `dynamicImports`）。
 */
const localeLoaders: Partial<Record<AppLocale, () => Promise<MessageSchema>>> = {
  // 动态 import 出来的 `en` 仍受 `satisfies MessageSchema` 约束，取值天然满足 `MessageSchema`。
  en: () => import('./locales/en').then((m) => m.en),
};

/** 正在加载 / 已加载的 promise 缓存：同一语言并发调用只 `import()` 一次。 */
const localeLoading = new Map<AppLocale, Promise<boolean>>();

/**
 * 确保某语言的语言表已就绪：已在实例里则同步 resolve(true)；否则动态 `import()` 并 `setLocaleMessage`。
 * 返回的 promise **永不 reject**，但**不会把失败伪装成成功**：加载失败返回 `false`、清缓存（下次可重试）、
 * 打一条 `console.error`；若失败的语言正是当前 `locale`（启动时 `detectLocale()` 选中了它），把它回退到
 * 静态的 `DEFAULT_LOCALE` 并同步 `<html lang>`——保证「活动 locale 永远有一份真表」，不会长期挂着 `lang=en`
 * 却只渲染中文回退。
 */
export function ensureLocale(locale: AppLocale): Promise<boolean> {
  if (i18n.global.availableLocales.includes(locale)) return Promise.resolve(true);
  const inflight = localeLoading.get(locale);
  if (inflight) return inflight;
  const loader = localeLoaders[locale];
  // 既无静态表又无 loader：不能算就绪（否则调用方会当成成功切过去）。
  if (!loader) return Promise.resolve(locale === DEFAULT_LOCALE);
  const pending = loader()
    .then((table) => {
      i18n.global.setLocaleMessage(locale, table);
      return true;
    })
    .catch((err) => {
      localeLoading.delete(locale); // 加载失败：清缓存允许重试
      console.error(`[i18n] 语言表加载失败：${locale}`, err);
      if (i18n.global.locale.value === locale) {
        // 活动 locale 没有表 ⇒ 回退到静态那一份，保持 locale / <html lang> / 实际文案三者一致。
        i18n.global.locale.value = DEFAULT_LOCALE;
        document.documentElement.lang = DEFAULT_LOCALE;
      }
      return false;
    });
  localeLoading.set(locale, pending);
  return pending;
}

/** 构造 i18n 实例（单测用它模拟「刷新后按持久化偏好初始化」）。 */
export function createAppI18n() {
  return createI18n<[MessageSchema], AppLocale, false>({
    legacy: false,
    locale: detectLocale(),
    fallbackLocale: DEFAULT_LOCALE,
    // #1270：只静态带 `zh-CN`（`fallbackLocale` + 默认语言）；`en` 由 `ensureLocale` 动态加载后注入。
    // 只给一份 messages 是有意为之（`en` 不进首屏），故对 `messages` 做一次窄化断言绕过「缺 en 键」。
    messages: { 'zh-CN': zhCN } as unknown as Record<AppLocale, MessageSchema>,
  });
}

/** 全局 i18n 实例（main.ts `app.use(i18n)`；非组件上下文可用 i18n.global.t）。 */
export const i18n = createAppI18n();

/**
 * 切换语言：改 i18n 当前 locale（响应式生效）+ 同步 <html lang> + 双写偏好（cookie + localStorage）。
 * 只接受受支持的 locale（调用方传字面量即可，类型已约束）。
 *
 * `opts.fromUser === true` 表示**用户亲自点了语言开关**：额外立 `locale.userChosen` 标记（#828）。
 * 账号语言种子（`applyAccountLocale`）调用时**不传** `fromUser` ⇒ 不立标记，这样「跟随账号默认语言」
 * 的判据（`hasUserChosenLocale`）不会被种子自己污染。
 */
export function setLocale(locale: AppLocale, opts?: { fromUser?: boolean }): Promise<boolean> {
  // #1270：语言表已就绪（静态的 zh-CN，或之前已加载/已预热的语言）⇒ 同步路径逐字不变，立即生效。
  if (i18n.global.availableLocales.includes(locale)) {
    applyLocale(locale, opts);
    return Promise.resolve(true);
  }
  // 表还没加载：先把它 import 进来，**成功了才**改 locale / <html lang> / 持久化。
  // 加载失败 ⇒ 什么都不改（保持旧语言、旧 cookie、旧 <html lang>），返回 false 给调用方看；
  // 这样就不会出现「locale=en + lang=en 但一直渲染中文回退」的静默失配，也不会在切换窗口里
  // 出现语言属性与文案不一致。
  return ensureLocale(locale).then((ok) => {
    if (!ok) return false;
    applyLocale(locale, opts);
    return true;
  });
}

/** `setLocale` 的同步主体：改 locale / `<html lang>` / 双写偏好 / `fromUser` 标记（逐字同 #1270 之前）。 */
function applyLocale(locale: AppLocale, opts?: { fromUser?: boolean }): void {
  i18n.global.locale.value = locale;
  document.documentElement.lang = locale;
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    /* 隐私模式/禁用存储：本次会话仍生效，仅不持久化 */
  }
  // cookie 是**跨 origin** 那一份（#804）：两边都写，读取时 cookie 优先。
  // 必须独立 try/catch（不能塞进上面那个）：任一边写不进都只影响持久化，不影响本次切换生效。
  try {
    writeLocaleCookie(locale);
  } catch {
    /* 禁用 cookie：退化成只有 localStorage（同一会话内仍生效） */
  }
  // #828：只有用户亲自点开关才立「这台浏览器用户表过态」的标记；账号种子不立（否则种子会把自己
  // 当成用户的选择，导致此后账号默认语言变化永不生效）。
  // #902 ①：标记必须与 `locale` 偏好**同作用域**——除了 localStorage 那份，还写一个同样 Domain=父域
  // 的 `locale_chosen` cookie（两个 origin 都看得见）。否则「点过开关 ⇒ 账号不再抢」只在点开关那个
  // host 成立，切到另一个 origin 就丢标记、被账号值盖掉共享 cookie。两边写入各自独立 try/catch：
  // 任一写不进只影响持久化，不影响本次切换生效；都写不进就退化成「像新设备」（判据不变）。
  if (opts?.fromUser === true) {
    try {
      localStorage.setItem(LOCALE_USER_CHOSEN_KEY, '1');
    } catch {
      /* 隐私模式/禁用存储：localStorage 那份标记立不起来 */
    }
    try {
      writeLocaleChosenCookie();
    } catch {
      /* 禁用 cookie：退化成只有 localStorage 那份标记（同一 origin 内仍生效） */
    }
  }
  // #1270：切到「尚未加载」的语言时先 `ensureLocale` 再 `applyLocale`（见函数头）；这里同步部分不变。
}

// 初始加载同步 <html lang>（index.html 静态值为 zh-CN，需按检测结果纠正）。
document.documentElement.lang = i18n.global.locale.value;

// #1009：启动即把检测到的语言同步给服务端（详见 seedLocaleCookie 的头注）。
seedLocaleCookie();
