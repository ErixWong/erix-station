// issue #1031 收尾卫生：「按字符串键查对象字面量」这一条纪律的唯一落点（全仓只在这里解释一次）。
//
// 调用点只留一句「见 `dict.js#ownValue`」——解释写两遍以上，下一个人就会只看到其中一遍。

/**
 * 按字符串键从**对象字面量**取值，键不存在时返回兜底。
 *
 * 为什么不能直接写 `map[key] ?? fallback`：对象字面量继承 `Object.prototype`，`'constructor'` /
 * `'toString'` / `'__proto__'` / `'valueOf'` 这类名字会命中继承来的**函数**（真值）⇒ `??` 的兜底
 * 永不触发，调用方拿到一个函数当文案/配置用。`Object.hasOwn` 只认自有属性，这正是我们要的语义。
 *
 * @template T
 * @param {Record<string, T>} map 对象字面量（**不要**传 `Object.create(null)` 之外的非普通对象）
 * @param {string} key 来自外部的字符串键（错误码 / 语言标签 / 枚举值 / 用户输入都算）
 * @param {T} fallback 键不存在时的兜底
 * @returns {T}
 */
export function ownValue(map, key, fallback) {
  return Object.hasOwn(map, key) ? map[key] : fallback;
}
