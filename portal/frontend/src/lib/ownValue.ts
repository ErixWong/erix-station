// issue #1031 收尾卫生（前端份）：「按字符串键查对象字面量」这条纪律的唯一落点（全仓前端只在这里解释一次）。
//
// 与后端 `portal/src/dict.js#ownValue` 是**逐字对齐的孪生体**：前端是 TS + 独立构建（不能 import 后端那份，
// 后端也不能 import 前端），所以语义与注释口径必须保持两边一致，**改一边要同步另一边**。
//
// 调用点只留一句「见 `lib/ownValue.ts#ownValue`」——解释写两遍以上，下一个人就会只看到其中一遍。

/**
 * 按字符串键从**对象字面量**取值，键不存在时返回兜底。
 *
 * 为什么不能直接写 `map[key] ?? fallback`：对象字面量继承 `Object.prototype`，`'constructor'` /
 * `'toString'` / `'__proto__'` / `'valueOf'` 这类名字会命中继承来的**函数**（真值）⇒ `??` 的兜底
 * 永不触发，调用方拿到一个函数当文案/配置用。`Object.hasOwn` 只认自有属性，这正是我们要的语义。
 *
 * 前端命中面（#1031 本轮收敛的 5 处）：键全来自**外部字符串**——事件的 `termination.reason` /
 * `killed_by`、服务端 `error.code` / `error.details.field`。它们不受前端字面量的键集合约束。
 *
 * @template T
 * @param map 普通对象字面量，或 `Object.create(null)` 造的字典——两者都行。
 *   **不要**传数组 / Map / 类实例等其他非字典值（它们的「自有属性」语义不是查表语义）
 * @param key 来自外部的字符串键（错误码 / 语言标签 / 枚举值 / 用户输入都算）
 * @param fallback 键不存在时的兜底
 * @returns 命中 ⇒ `map[key]`；未命中 ⇒ `fallback`
 */
export function ownValue<T>(map: Record<string, T>, key: string, fallback: T): T {
  return Object.hasOwn(map, key) ? map[key] : fallback;
}

/**
 * 键的**成员判定**：值不重要，只问「这个键是不是自有属性」。
 *
 * 与 `ownValue` 的分工：要**取值**用 `ownValue`；只做「合不合法 / 认不认得」的判定用本函数。
 * ⚠ **两者不可互换**——`ownValue(MAP, key, fallback)` 返回的是 `MAP[key]`（**值**），
 * 拿它当「成员判定」用是 bug：白名单校验里 `ownValue(ALLOWED, input, DEFAULT) ? input : DEFAULT`
 * 看起来对，实际判据是「表里的值真不真」，值为假值（`0` / `''` / `false`）时合法输入会被误判成非法；
 * 反过来 `ownValue(MAP, key, fallback) ?? fallback` 当 key 用，拿到的是值而不是键
 * （后端 #1097 评审应修时正是这么写错的，被新加的 range 回归用例当场抓住）。
 *
 * 典型用法：白名单式校验 —— `hasOwnKey(ALLOWED, input) ? input : DEFAULT`（返回 **input** 而不是表里的值）。
 */
export function hasOwnKey(map: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(map, key);
}
