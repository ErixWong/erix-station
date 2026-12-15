// issue #1182 缺陷 1(c)：从 `ticket.run.engine_prompts` 派生下发给引擎的提示词组时的「空白键剔除」。
//
// 为什么在这里再过一遍：portal 写侧已拒绝只含空白的文本，但读侧可能被手工 `UPDATE` 绕过；
// 而 erix-agent（`loop/orchestrator.js`、`src/assembly-validators.js`）与
// `runner/lib/compact-knobs.js` 的 `collectSummarizerPromptProblems` 都按 `value.trim() === ''` 拒，
// 一个空白串值会让后续每个 run 在启动期抛错。派生处当场把这种键剔掉，剔完为空 ⇒ 整组 undefined
// （与「旧 portal / 未配置 ⇒ 该键不出现」逐字节同形）。
//
// 纯函数、无副作用、不读事件/IO，便于直接单测。

/** 是「非空纯对象」（普通 / null 原型、非数组、至少一键）——沿用 worker 原 `nonEmptyPlainObj` 口径。 */
function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * 剔掉组里「非字符串或 trim 后为空」的键；剔完为空（或入参本就不是纯对象 / 空对象）⇒ `undefined`。
 * 保留下来的值逐字节照搬（不做 trim），只决定「进不进」。
 *
 * @param {unknown} group 形如 `{ system?, intro?, ... }` 的纯对象；非对象 / 数组 / 空对象 ⇒ `undefined`
 * @returns {Record<string,string>|undefined} 剔空后的非空纯对象，或 `undefined`
 */
export function pruneBlankPromptKeys(group) {
  if (!isPlainObject(group)) return undefined;
  const out = {};
  let kept = 0;
  for (const [key, value] of Object.entries(group)) {
    if (typeof value === 'string' && value.trim() !== '') {
      out[key] = value;
      kept += 1;
    }
  }
  return kept > 0 ? out : undefined;
}
