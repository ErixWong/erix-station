// #1270 测试夹具（不是产品代码）：语言表改成按需加载后，`en` 不再随首屏静态进内存。
// 绝大多数既有单测沿用「切到 en 之后同步断言英文」的写法，隐含依赖「两份语言表同步可用」。
// 这里在**浏览器环境**（jsdom）的每个测试文件里，把 `en` 语言表预先灌进全局 i18n 实例，让它们回到
// 改前的可用性——只改装配/预热方式，不动任何断言。
//
// 为什么条件动态 import：node 环境的 spec（如 src/lib/*.spec.ts）没有 `document`，而 `../i18n` 模块
// 顶层有浏览器副作用（`document.documentElement.lang = …`）。若在 node 环境静态 import 它会在收集期
// 抛 `document is not defined`。所以这里 `typeof document !== 'undefined'` 命中才动态 `import('../i18n')`：
// node 环境直接跳过（它们本就不需要 i18n），jsdom 环境才预热。
//
// 为什么不能只靠 `setLocale('en'); await flushPromises()`：vitest 里动态 `import('./locales/en')` 需要
// 跨多个宏任务才 resolve，单次 flushPromises 冲不动。#1270 的懒加载语义另由 `src/i18n/lazyLocale.spec.ts`
// 用 `vi.resetModules` 拿全新 i18n 实例专测（那个实例没被本预热的共享单例污染）。
import { beforeAll } from 'vitest';

if (typeof document !== 'undefined') {
  beforeAll(async () => {
    const { ensureLocale } = await import('../i18n');
    // `ensureLocale` 的 promise 永不 reject；`zh-CN` 是静态那份、已同步可用，这里只补 `en`。
    await ensureLocale('en');
  });
}
