// issue #808：额度/用量的**判断源**（唯一）。管理台「周期 / 用量」列与用户面徽标共用同一套判断，
// 避免「已用标签」在两处各写一遍而漂移。这里只放**判断**，不放文案——文案各自面用自己的 i18n key
// （管理台措辞不搬到用户面）。金额格式化统一在 `lib/money.ts` 的 `fmtUsdCompact`，本模块不碰。
//
// `UsageRowLike` 是**结构化最小类型**：不 import stores 里的 `KeyUsageRow`/`MyQuota`，否则 lib 反向依赖 store。
// 两个来源（admin bulk 行、`/api/me/llm-quota` 的 quota）都结构兼容它。
export interface UsageRowLike {
  spend?: number | null;
  spend_scope?: string | null;
  budget_duration?: string | null;
  budget_period?: string | null;
  max_budget?: number | null;
  budget_usd?: number | null;
  budget_reset_at?: string | null;
}

export type UsageKind = 'unknown' | 'period' | 'lifetime';

/**
 * 一行额度数据 ⇒ 该格属于哪种语义。
 * row 为空 / `spend == null` / `spend_scope == null` ⇒ `'unknown'`（**不得当成 0**——无读数与 0 花费是两回事）。
 * `spend_scope === 'lifetime'` ⇒ `'lifetime'`（终身累计，措辞里绝不能出现「本周期/本月」）；其余非空 ⇒ `'period'`。
 */
export function usageKindOf(row: UsageRowLike | null | undefined): UsageKind {
  if (!row || row.spend == null || row.spend_scope == null) return 'unknown';
  if (row.spend_scope === 'lifetime') return 'lifetime';
  return 'period';
}

/**
 * 周期归一化：**网关 `budget_duration` 优先**（`spend` 就是按它归零的，跟钱走不跟配置走），
 * 没有才回落 DB `budget_period`。白名单（`'1d'` / `'1mo'`）外（`'7d'`/`'30d'`/`'1m'`/空串/其它）⇒ `null`，
 * **不许猜成日/月**——猜错就是把一周的钱当成一个月的钱。
 * 用 `??` 链（与既有 `usageCell` 逐字同口径）：`budget_duration` 为空串也算「网关说了」，不回落到 DB。
 */
export function usageCadenceOf(row: UsageRowLike | null | undefined): '1d' | '1mo' | null {
  const cadence = row?.budget_duration ?? row?.budget_period ?? null;
  return cadence === '1d' || cadence === '1mo' ? cadence : null;
}

/**
 * 进度百分比（0–100，超额也钳到 100）。`budget` 为空 / `<= 0` ⇒ `null`（调用方**不画进度条**，别画成 0%）。
 * `spend` 为空 ⇒ 同样 `null`（没有读数就没有进度，别拿 0 冒充）。
 */
export function usagePercentUsed(
  spend: number | null | undefined,
  budget: number | null | undefined,
): number | null {
  if (budget == null || !(budget > 0)) return null;
  if (spend == null || !Number.isFinite(spend)) return null;
  const pct = (spend / budget) * 100;
  if (pct < 0) return 0;
  if (pct > 100) return 100;
  return pct;
}

/**
 * 超额金额（`> 0` 表示超了）。没额度（budget 空/`<=0`）或没超 ⇒ `null`（调用方不显示超额句）。
 * `spend` 为空 ⇒ `null`（无读数不谈超额）。
 */
export function usageOverage(
  spend: number | null | undefined,
  budget: number | null | undefined,
): number | null {
  if (budget == null || !(budget > 0)) return null;
  if (spend == null || !Number.isFinite(spend)) return null;
  const over = spend - budget;
  return over > 0 ? over : null;
}

// issue #1195：顶栏用量徽标按「已用百分比」连续变色的判断源（纯函数，无副作用，可单测）。
//
// 为什么取 700 档而不是 500/600 档：徽标文字压在白底上，AA 要求正文对比度 ≥ 4.5:1。
// 实测各档在白底上的对比度——`orange-500 #f97316` 只有 2.80:1、`amber-600 #d97706` 3.19:1、
// `orange-600 #ea580c` 3.56:1，都不足 4.5:1，着色即不可读。700 档（62.5% 处 `#a16207` 一路
// 到 100% 处 `#b91c1c`）全程最低也有 4.92:1（最亮的 62.5% 那个橘/琥珀交界点），满足 AA。
//
// 锚点（百分比 → sRGB 三元组），锚点之间逐通道线性插值、`Math.round` 取整：
//   (50, [0,0,0]) (62.5, [161,98,7]) (75, [194,65,12]) (100, [185,28,28])
// `≤ 50`（含恰好 50）⇒ null：保持现状中性、不上任何 inline 样式（50% 处插值到 [0,0,0]，与现状
// 一致，着色只是徒增一个说不清的颜色）。`> 100` 一律按 100 算（超额不继续变红）。
export function usageTone(
  percent: number | null | undefined,
): { text: string; border: string; hoverBg: string } | null {
  if (percent == null || !Number.isFinite(percent) || percent <= 50) return null;
  const p = percent > 100 ? 100 : percent;
  const stops: Array<[number, [number, number, number]]> = [
    [50, [0, 0, 0]],
    [62.5, [161, 98, 7]],
    [75, [194, 65, 12]],
    [100, [185, 28, 28]],
  ];
  let from = stops[0];
  let to = stops[stops.length - 1];
  for (let i = 0; i < stops.length - 1; i++) {
    if (p >= stops[i][0] && p <= stops[i + 1][0]) {
      from = stops[i];
      to = stops[i + 1];
      break;
    }
  }
  const span = to[0] - from[0];
  const t = span > 0 ? (p - from[0]) / span : 0;
  const [r, g, b] = [0, 1, 2].map((i) => Math.round(from[1][i] + (to[1][i] - from[1][i]) * t));
  return {
    text: `rgb(${r} ${g} ${b})`,
    border: `rgb(${r} ${g} ${b} / 0.5)`,
    hoverBg: `rgb(${r} ${g} ${b} / 0.1)`,
  };
}
