// issue #808：判断源四函数的边界。红线：null 不猜 0、白名单外不猜日/月、budget_duration 压过 budget_period、
// 超额钳 100、budget<=0 ⇒ percent null、overage 只在真超额时给值。
import { describe, expect, it } from 'vitest';
import { usageCadenceOf, usageKindOf, usageOverage, usagePercentUsed, usageTone } from './usageLabel';

describe('usageKindOf：spend_scope 是唯一判据，缺读数 ⇒ unknown（不得当 0）', () => {
  it('row 为空 / spend==null / spend_scope==null ⇒ unknown', () => {
    expect(usageKindOf(null)).toBe('unknown');
    expect(usageKindOf(undefined)).toBe('unknown');
    expect(usageKindOf({})).toBe('unknown');
    expect(usageKindOf({ spend: null, spend_scope: 'period' })).toBe('unknown');
    expect(usageKindOf({ spend: 1, spend_scope: null })).toBe('unknown');
    expect(usageKindOf({ spend: null, spend_scope: null })).toBe('unknown');
  });

  it('spend==0 且有 scope ⇒ 是真 0，不是 unknown', () => {
    expect(usageKindOf({ spend: 0, spend_scope: 'period' })).toBe('period');
  });

  it('lifetime vs period', () => {
    expect(usageKindOf({ spend: 5.09, spend_scope: 'lifetime' })).toBe('lifetime');
    expect(usageKindOf({ spend: 2.05, spend_scope: 'period' })).toBe('period');
  });
});

describe('usageCadenceOf：网关 budget_duration 优先、白名单外不猜', () => {
  it('budget_duration 压过 budget_period（跟钱走不跟配置走）', () => {
    expect(usageCadenceOf({ budget_duration: '1d', budget_period: '1mo' })).toBe('1d');
    expect(usageCadenceOf({ budget_duration: '1mo', budget_period: '1d' })).toBe('1mo');
  });

  it('无 budget_duration 才回落 budget_period', () => {
    expect(usageCadenceOf({ budget_period: '1mo' })).toBe('1mo');
    expect(usageCadenceOf({ budget_period: '1d' })).toBe('1d');
  });

  it('白名单外 ⇒ null（不许猜成日/月）', () => {
    for (const bad of ['7d', '30d', '1m', '2mo', '']) {
      expect(usageCadenceOf({ budget_duration: bad, budget_period: '1mo' })).toBeNull();
    }
  });

  it('全空 / row 为空 ⇒ null', () => {
    expect(usageCadenceOf({})).toBeNull();
    expect(usageCadenceOf(null)).toBeNull();
    expect(usageCadenceOf(undefined)).toBeNull();
  });

  // `??` 链的边界：budget_duration 为空串也算「网关说了」，不回落到 DB（与既有 usageCell 逐字同口径）。
  it('budget_duration 空串不回落到 DB 的 1mo（仍白名单外 ⇒ null）', () => {
    expect(usageCadenceOf({ budget_duration: '', budget_period: '1mo' })).toBeNull();
  });
});

describe('usagePercentUsed：0–100、超额钳 100、无可用额度 ⇒ null（别画 0%）', () => {
  it('常规比例', () => {
    expect(usagePercentUsed(2.05, 10)).toBeCloseTo(20.5);
    expect(usagePercentUsed(0, 10)).toBe(0);
  });

  it('超额钳到 100（不溢出）', () => {
    expect(usagePercentUsed(10.09, 10)).toBe(100);
    expect(usagePercentUsed(999, 10)).toBe(100);
  });

  it('budget 空 / <=0 ⇒ null（调用方不画进度条）', () => {
    expect(usagePercentUsed(2, null)).toBeNull();
    expect(usagePercentUsed(2, 0)).toBeNull();
    expect(usagePercentUsed(2, -5)).toBeNull();
    expect(usagePercentUsed(2, undefined)).toBeNull();
  });

  it('spend 空 ⇒ null（没有读数就没有进度）', () => {
    expect(usagePercentUsed(null, 10)).toBeNull();
    expect(usagePercentUsed(undefined, 10)).toBeNull();
  });

  it('负 spend 钳到 0', () => {
    expect(usagePercentUsed(-1, 10)).toBe(0);
  });
});

describe('usageOverage：只有真超额才给正数，其余 null', () => {
  it('超额 ⇒ 正的超额度', () => {
    expect(usageOverage(10.09, 10)).toBeCloseTo(0.09);
  });

  it('未超 / 恰好等于 ⇒ null', () => {
    expect(usageOverage(2.05, 10)).toBeNull();
    expect(usageOverage(10, 10)).toBeNull();
  });

  it('没额度（空/<=0）⇒ null（终身累计不谈超额）', () => {
    expect(usageOverage(5.09, null)).toBeNull();
    expect(usageOverage(5.09, 0)).toBeNull();
  });

  it('spend 空 ⇒ null', () => {
    expect(usageOverage(null, 10)).toBeNull();
  });
});

describe('usageTone：≤50 不变色、锚点间线性插值、>100 钳到 100（#1195）', () => {
  it('null / undefined / NaN / 0 / 49.9 / 50 ⇒ null（保持现状中性）', () => {
    for (const p of [null, undefined, NaN, 0, 49.9, 50]) {
      expect(usageTone(p as number | null | undefined)).toBeNull();
    }
  });

  it('62.5 ⇒ 锚点 rgb(161 98 7)，三通道透明变体齐全', () => {
    expect(usageTone(62.5)).toEqual({
      text: 'rgb(161 98 7)',
      border: 'rgb(161 98 7 / 0.5)',
      hoverBg: 'rgb(161 98 7 / 0.1)',
    });
  });

  it('75 ⇒ rgb(194 65 12)', () => {
    expect(usageTone(75)?.text).toBe('rgb(194 65 12)');
  });

  // 锚点之间的插值色也要钉死（否则改成「分段跳色」也能过上面那几条）。
  it('锚点之间是线性插值：56.25 ⇒ rgb(81 49 4)、68.75 ⇒ rgb(178 82 10)、87.5 ⇒ rgb(190 47 20)', () => {
    expect(usageTone(56.25)?.text).toBe('rgb(81 49 4)');
    expect(usageTone(68.75)?.text).toBe('rgb(178 82 10)');
    expect(usageTone(87.5)?.text).toBe('rgb(190 47 20)');
  });

  it('100 ⇒ rgb(185 28 28)', () => {
    expect(usageTone(100)?.text).toBe('rgb(185 28 28)');
  });

  it('120 ⇒ 与 100 相同（钳到 100，超额不继续变）', () => {
    expect(usageTone(120)).toEqual(usageTone(100));
  });

  // 对比度扫描：从 50 到 100 每 0.5 步长取插值色，按 WCAG 相对亮度算白底对比度，全程 ≥ 4.5（AA）。
  // 用测试内的小工具算，不引额外依赖。最暗点在 62.5%（最亮的橘/琥珀交界），实测约 4.92:1。
  it('对比度扫描：50→100 每 0.5，白底对比全程 ≥ 4.5', () => {
    const chan = (c: number) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const contrastWhite = (rgbText: string) => {
      const [r, g, b] = rgbText.slice(4, -1).trim().split(/\s+/).map(Number);
      const L = 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
      return (1 + 0.05) / (L + 0.05);
    };
    let checked = 0;
    for (let p = 50; p <= 100.0001; p += 0.5) {
      const tone = usageTone(p);
      if (tone === null) continue; // 恰 50 ⇒ null（黑色，对比极高，无需着色）
      expect(contrastWhite(tone.text)).toBeGreaterThanOrEqual(4.5);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(50); // 确实扫到了大半个区间，不是空跑
  });
});
