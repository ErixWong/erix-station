// `macroView.ts` 的水位线判据单测（issue #615，`09` §1.1）。
//
// 病根：老代码对 `lastEvaluatedAt === null` 直接判 stale，于是**每个新订阅**都会闪一次
// 顶部 ⚠「macros may not be firing」，用户学会无视它 ⇒ 真正的水位线陈旧被藏起来。
// 修后：首次订阅 ≠ 陈旧；只有过了宽限窗（`createdAt + 3 × 间隔`）仍没推进过才算陈旧。
import { describe, expect, it } from 'vitest';
import {
  WATERMARK_STALE_MS,
  kindMessageKey,
  kindSuffixOf,
  runReasonMessageKey,
  skipMessageKey,
  verdictMessageKey,
  watermarkState,
  type MacroAssignment,
} from './macroView';

const NOW = Date.parse('2026-11-16T06:40:00.000Z');
const MIN = 60_000;

function assignment(over: Partial<MacroAssignment> = {}): MacroAssignment {
  return {
    id: 'a-1', templateId: 't-1', sessionId: 's-1', until: null,
    enabled: true, expired: false, effectiveEnabled: true,
    lastEvaluatedAt: null, createdAt: null,
    ...over,
  };
}

describe('#615 水位线：首次订阅 vs 水位线陈旧（两件事分开）', () => {
  it('判据①：lastEvaluatedAt=null 且 createdAt=now ⇒ stale=false、neverEvaluated=true', () => {
    const s = watermarkState([assignment({ lastEvaluatedAt: null, createdAt: new Date(NOW).toISOString() })], NOW);
    expect(s.stale).toBe(false);
    expect(s.neverEvaluated).toBe(true);
  });

  it('判据②：lastEvaluatedAt=null 且 createdAt=now-10min ⇒ stale=true（宽限窗过了仍要报）', () => {
    const s = watermarkState([assignment({ lastEvaluatedAt: null, createdAt: new Date(NOW - 10 * MIN).toISOString() })], NOW);
    expect(s.stale).toBe(true);
    expect(s.neverEvaluated).toBe(true);
  });

  it('判据③：lastEvaluatedAt=now-10min ⇒ stale=true（既有行为不变，与 createdAt 无关）', () => {
    const s = watermarkState([assignment({ lastEvaluatedAt: new Date(NOW - 10 * MIN).toISOString(), createdAt: new Date(NOW).toISOString() })], NOW);
    expect(s.stale).toBe(true);
    expect(s.neverEvaluated).toBe(false);
    expect(s.last).toBe(new Date(NOW - 10 * MIN).toISOString());
  });

  it('刚建订阅虽 null 但在宽限窗边缘之内 ⇒ 不报（间隔 3× 内）', () => {
    const justInside = new Date(NOW - (WATERMARK_STALE_MS - 1000)).toISOString();
    const s = watermarkState([assignment({ lastEvaluatedAt: null, createdAt: justInside })], NOW);
    expect(s.stale).toBe(false);
  });

  it('createdAt=null 的 null 订阅：无法度量宽限窗 ⇒ 不误报（宁旧勿错），但仍标尚未评估', () => {
    const s = watermarkState([assignment({ lastEvaluatedAt: null, createdAt: null })], NOW);
    expect(s.stale).toBe(false);
    expect(s.neverEvaluated).toBe(true);
  });

  it('多条订阅：只要有一条过了宽限窗仍 null ⇒ 整体报陈旧（不因取 max 藏坏掉的那条）', () => {
    const healthy = assignment({
      id: 'a-ok', lastEvaluatedAt: new Date(NOW - 5_000).toISOString(), createdAt: new Date(NOW - 1 * MIN).toISOString(),
    });
    const deadNew = assignment({
      id: 'a-dead', lastEvaluatedAt: null, createdAt: new Date(NOW - 10 * MIN).toISOString(),
    });
    const s = watermarkState([healthy, deadNew], NOW);
    expect(s.stale).toBe(true);
    expect(s.last).toBe(new Date(NOW - 5_000).toISOString());
  });

  it('没有生效订阅 ⇒ 三态全阴', () => {
    expect(watermarkState([], NOW)).toEqual({ last: null, stale: false, neverEvaluated: false });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PR #1113 评审应修 E：`verdict` / `kind` / 分派失败机器码三处查表走的是原型链。
// 键全是服务端原文，`VERDICT_KEY['constructor']` 拿到的是 `Object.prototype` 上继承来的函数：
//   · `verdictMessageKey` / `kindSuffixOf`：函数不是 `undefined` ⇒ `?? 'unclassified'` /
//     `?? 'unknown'` 的兜底不触发 ⇒ 拼出 `macro.verdict.function Object() { [native code] }`
//     这种语言包里不存在的键（渲染侧原样裸露，正是注释承诺「未知一律退回未判」要防的事）；
//   · `runReasonMessageKey`：`?? null` 同样失效 ⇒ 把一个**函数**当 i18n 键交给渲染侧
//     （口径本是「认不出 ⇒ `null` ⇒ 原样显示机器码」）。
// 改法用 `ownValue`（要的是**值**），兜底形状与未知名行为逐字不变。
// 顺带核过并**不改**的两处：`skipMessageKey` / `statusMessageKey` 以 shared 枚举
// （`SKIPPED_REASON` / `STATUS`）的 `includes` 为闸，`constructor` 进不了后面的查表。
describe('PR #1113 应修E：判决 / kind / 分派机器码的查表只认自有键', () => {
  const PROTOTYPE_NAMES = ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty'];

  it('E-1 `verdictMessageKey`：原型名 ⇒ `macro.verdict.unclassified`（旧写法拼出 function Object…）', () => {
    for (const name of PROTOTYPE_NAMES) {
      expect(verdictMessageKey(name), name).toBe('macro.verdict.unclassified');
    }
    // 既有的「认不出 ⇒ 未判」口径原样不变。
    expect(verdictMessageKey('green')).toBe('macro.verdict.unclassified');
    expect(verdictMessageKey(null)).toBe('macro.verdict.unclassified');
    expect(verdictMessageKey(undefined)).toBe('macro.verdict.unclassified');
  });

  it('E-2 正向对照：五个合法判决逐字对键（修复前后都绿）', () => {
    expect(verdictMessageKey('pass')).toBe('macro.verdict.pass');
    expect(verdictMessageKey('red')).toBe('macro.verdict.red');
    expect(verdictMessageKey('no-op-claim')).toBe('macro.verdict.noop');
    expect(verdictMessageKey('needs-human')).toBe('macro.verdict.human');
    expect(verdictMessageKey('unclassified')).toBe('macro.verdict.unclassified');
  });

  it('E-3 `kindSuffixOf` / `kindMessageKey`：原型名 ⇒ `unknown`；四个合法 kind 照旧', () => {
    for (const name of PROTOTYPE_NAMES) {
      expect(kindSuffixOf(name), name).toBe('unknown');
      expect(kindMessageKey(name), name).toBe('macro.kind.unknown');
    }
    expect(kindSuffixOf('run-review-everything')).toBe('unknown');
    expect(kindSuffixOf(null)).toBe('unknown');
    expect(kindSuffixOf('run-notify')).toBe('runNotify');
    expect(kindSuffixOf('run-silence-alert')).toBe('runSilence');
    expect(kindSuffixOf('run-review')).toBe('runReview');
    expect(kindSuffixOf('scheduled-task')).toBe('scheduledTask');
    expect(kindMessageKey('scheduled-task')).toBe('macro.kind.scheduledTask');
  });

  it('E-4 `runReasonMessageKey`：只认表里那一条码；原型名 ⇒ `null`（旧写法返回函数，`?? null` 失效）', () => {
    expect(runReasonMessageKey('dispatch_failed:unknown_template_kind'))
      .toBe('macro.reason.dispatchUnknownKind');
    for (const name of PROTOTYPE_NAMES) {
      expect(runReasonMessageKey(name), name).toBe(null);
    }
    // 「认不出 ⇒ null ⇒ 调用方原样显示机器码」的口径原样不变（含运维要的调试串）。
    expect(runReasonMessageKey('dispatch_failed: TLS handshake timeout')).toBe(null);
    expect(runReasonMessageKey('')).toBe(null);
    expect(runReasonMessageKey(null)).toBe(null);
    expect(runReasonMessageKey(undefined)).toBe(null);
  });

  it('E-5 正向对照：`skipMessageKey` 由 shared 枚举把关，原型名与未知原因都退 unknown（本处未改）', () => {
    for (const name of PROTOTYPE_NAMES) {
      expect(skipMessageKey(name), name).toBe('macro.skip.unknown');
    }
    expect(skipMessageKey('quiet_hours')).toBe('macro.skip.quietHours');
    expect(skipMessageKey('deferred_timeout')).toBe('macro.skip.deferredTimeout');
  });
});
