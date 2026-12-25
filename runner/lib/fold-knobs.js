// 工具结果折叠（TTL 层）的两个旋钮——**单一真相**（worker 主 run 与 delegation 子 run 都从这里取）。
//
// 为什么单独一个模块：261214-27 把两个值写死在 `worker.js` 的 `#440:ttl-knobs` 区间里，而子 run
// （`lib/delegation.js`）**根本没传** ⇒ 落到引擎默认（ttl=2 / minTokens=4000，因为 cacheCapable=false）
// ⇒ 8 轮的子 run 里第 2 轮读的文件第 4 轮就只剩空白占位符。同一裁定两处各写一份必然漂，收到这里。
//
// 261214-29（决策者 2026-12-14）：**尺寸阈值按上下文窗口的比例算，不是写死的常数**。
//   同一台部署里模型窗口差三倍（实测 262144 / 512000），写死 30000 对 262k 的模型是 11%、
//   对 512k 的是 6%——同一条规则在不同模型上不是同一件事。改成 1/16 窗口（≈6.25%）：
//     262144 → 16384 ｜ 512000 → 32000 ｜ 128000 → 8000
//   拿不到窗口（老 portal / 没配 context_window）⇒ 退回 8000（原写死值同量级），不猜。
//
// ⚠ `toolResultTtl` 是**轮数**不是尺寸 ⇒ 仍是常数（12）：它是「工具结果活几轮」的时间轴，与窗口无关。
//   子 run 自 #1280 起不再设轮数上限（唯一硬闸是时间），TTL=12 与主 run 同源；超过 12 轮旧工具结果会折叠。

/** 尺寸阈值占上下文窗口的比例（1/16 ≈ 6.25%）。 */
export const FOLD_MIN_TOKENS_RATIO = 1 / 16;

/** 尺寸阈值的下限（小窗口模型别被比例算到几百 token ⇒ 每个结果都被折）。 */
export const FOLD_MIN_TOKENS_FLOOR = 2000;

/**
 * 拿不到 `context_window` 时的回退值。
 * 评审（copilot 261214-19，MINOR④）：原先写 8000 会把「旧 portal / 无效元数据」的 run 悄悄收紧到
 * 8000（上一条 PR #1154 的即时基线是 30000）⇒ 回退值取 30000（= #1154 那个值），比例算出来的
 * 数字只在**拿到窗口**时生效。
 */
export const FOLD_MIN_TOKENS_FALLBACK = 30000;

/** 工具结果存活轮数（与上下文窗口无关，见文件头）。 */
export const TOOL_RESULT_TTL_ROUNDS = 12;

/**
 * 按上下文窗口算「多大的工具结果才值得折」。
 * @param {unknown} contextWindowTokens 模型上下文窗口（token）；缺失 / 非正数 / 非数字 ⇒ 回退值
 * @returns {number} 正整数 token 数
 */
export function foldMinTokensFor(contextWindowTokens) {
  // 评审（copilot 261214-19，MINOR②）：只认 number 或十进制数字串——`Number(true)` 会把布尔当 1
  // （落到下限 2000 而不是回退）；极大的有限值会让 Math.round 产出非安全整数（引擎那边是安全整数闸）。
  const n = typeof contextWindowTokens === 'number'
    ? contextWindowTokens
    : (typeof contextWindowTokens === 'string' && /^[0-9]+$/.test(contextWindowTokens.trim())
      ? Number(contextWindowTokens.trim())
      : NaN);
  if (!Number.isFinite(n) || n <= 0) return FOLD_MIN_TOKENS_FALLBACK;
  const scaled = Math.round(n * FOLD_MIN_TOKENS_RATIO);
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(FOLD_MIN_TOKENS_FLOOR, scaled));
}
