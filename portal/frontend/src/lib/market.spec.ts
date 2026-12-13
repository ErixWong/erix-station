// PR #1113 评审应修 D + nit「market 的错误码表」（`lib/market.ts`）。
//
// 病根四处 + 一处收尾，全是同一个形状：键是**服务端原文**（`state` / `kind` / `reason` /
// `exposure` / `error.code`），表是对象字面量（`REASON_KEY` / `EXPOSURE_KEY` 用
// `Object.fromEntries` 造的也一样带 `Object.prototype`）：
//
//     const suffix = typeof state === 'string' ? STATE_KEY[state] : undefined;
//     return suffix === undefined ? '…unknown' : `…${suffix}`;
//
// `STATE_KEY['constructor']` 是继承来的**函数**，不是 `undefined` ⇒ 判据「认不出」失效 ⇒
// 拼出 `market.state.function Object() { [native code] }` 这种语言包里根本不存在的键
// （渲染侧原样裸露，正是这些函数注释里承诺「不裸露枚举字面量」要防的事）。
// 改法是 `ownValue(表, key, undefined)`——要的是**值**（后缀），所以不是 `hasOwnKey`；
// `undefined` 兜底把行为原样送回既有的 `unknown` 分支。
import { beforeEach, describe, expect, it } from 'vitest';
import { setLocale } from '../i18n';
import {
  MCP_EXPOSURES,
  MCP_REASONS,
  exposureMessageKey,
  kindMessageKey,
  marketErrorText,
  reasonMessageKey,
  stateMessageKey,
} from './market';

/** 会命中 `Object.prototype` 的名字：`__proto__` 命中的还是原型对象本身。 */
const PROTOTYPE_NAMES = ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty'];

beforeEach(() => {
  setLocale('zh-CN');
});

describe('PR #1113 应修D：market 的四张枚举表只认自有键', () => {
  it('D-1 `stateMessageKey`：原型名 ⇒ `market.state.unknown`（旧写法拼出 `market.state.function Object…`）', () => {
    for (const name of PROTOTYPE_NAMES) {
      expect(stateMessageKey(name), name).toBe('market.state.unknown');
    }
    // 非枚举值 / 缺席的行为原样不变（仍走 unknown 兜底，不裸露原文）。
    expect(stateMessageKey('quartz')).toBe('market.state.unknown');
    expect(stateMessageKey('')).toBe('market.state.unknown');
    expect(stateMessageKey(null)).toBe('market.state.unknown');
    expect(stateMessageKey(undefined)).toBe('market.state.unknown');
  });

  it('D-2 正向对照：`state` 三个合法值逐字对键（修复前后都绿）', () => {
    expect(stateMessageKey('draft')).toBe('market.state.draft');
    expect(stateMessageKey('published')).toBe('market.state.published');
    expect(stateMessageKey('retired')).toBe('market.state.retired');
  });

  it('D-3 `kindMessageKey`：原型名 ⇒ `market.kind.unknown`；正向 `skill` / `mcp` 照旧', () => {
    for (const name of PROTOTYPE_NAMES) {
      expect(kindMessageKey(name), name).toBe('market.kind.unknown');
    }
    expect(kindMessageKey('quartz')).toBe('market.kind.unknown');
    expect(kindMessageKey(null)).toBe('market.kind.unknown');
    expect(kindMessageKey('skill')).toBe('market.kind.skill');
    expect(kindMessageKey('mcp')).toBe('market.kind.mcp');
  });

  it('D-4 `reasonMessageKey`：原型名 ⇒ `market.reason.unknown`；`Object.fromEntries` 造的表也要挡', () => {
    for (const name of PROTOTYPE_NAMES) {
      expect(reasonMessageKey(name), name).toBe('market.reason.unknown');
    }
    expect(reasonMessageKey('tool_surface_lt_12')).toBe('market.reason.unknown');
    expect(reasonMessageKey(undefined)).toBe('market.reason.unknown');
    for (const reason of MCP_REASONS) {
      expect(reasonMessageKey(reason)).toBe(`market.reason.${reason}`);
    }
  });

  it('D-5 `exposureMessageKey`：原型名 ⇒ `market.mcp.exposure.unknown`；三个合法档照旧', () => {
    for (const name of PROTOTYPE_NAMES) {
      expect(exposureMessageKey(name), name).toBe('market.mcp.exposure.unknown');
    }
    expect(exposureMessageKey('eager')).toBe('market.mcp.exposure.unknown');
    for (const exposure of MCP_EXPOSURES) {
      expect(exposureMessageKey(exposure)).toBe(`market.mcp.exposure.${exposure}`);
    }
  });
});

describe('PR #1113 应修 nit：`ERROR_KEY_BY_CODE[code]` 同样只认自有键', () => {
  /** 通用兜底文案的逐字结果（`market.errors.generic`，语言包 §：`请求失败（HTTP {status}）：{message}`）。 */
  const genericOf = (status: number, message: string): string =>
    `请求失败（HTTP ${status}）：${message}`;

  it('N-1 未知码（含原型名）⇒ 逐字的通用兜底，带上服务端 status 与原文（未知名行为与改前一致）', () => {
    for (const code of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
      expect(marketErrorText({ status: 503, code, message: '服务端原话' }), code)
        .toBe(genericOf(503, '服务端原话'));
    }
    expect(marketErrorText({ status: 418, code: 'teapot', message: '我是个茶壶' }))
      .toBe(genericOf(418, '我是个茶壶'));
    // 服务端什么都没给：`status` 缺省 0、文案退回「原因未给出」（既有口径，本单未动）。
    expect(marketErrorText(undefined)).toBe('请求失败（HTTP 0）：原因未给出');
  });

  it('N-2 探针：继承来的码**不算**登记过（旧写法会顺着原型链把它当成本表登记的键）', () => {
    // `constructor` 这类现成原型名在旧写法下拿到的值是**函数**，恰好也落进 `switch` 的
    // `default`，所以输出一字不差、抓不住这个 bug。这里用一个**继承来的字符串值**做探针：
    // 旧写法会把它当成本表登记的 `market.errors.notFound` ⇒ 走「条目已不在市场里」那句；
    // 修后只认自有键 ⇒ 仍是通用兜底。这才是「这张表不认继承键」的可打红判据。
    const PROBE = 'capability_market_probe_code';
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto[PROBE] = 'market.errors.notFound';
    try {
      expect(marketErrorText({ status: 404, code: PROBE, message: 'not found' }))
        .toBe(genericOf(404, 'not found'));
    } finally {
      delete proto[PROBE];
    }
    // 擦干净：不许污染后面任何用例（残留会让未知码突然变成「已登记」）。
    expect(Object.hasOwn(Object.prototype, PROBE)).toBe(false);
  });

  it('N-3 正向对照：真正登记的码各自有专属文案（修复前后都绿，证明没把已知码一起吞掉）', () => {
    expect(marketErrorText({ status: 404, code: 'capability_not_found', message: 'x' }))
      .toBe('这个条目已经不在市场里了（可能被下线了）：刷新一下看看。');
    expect(marketErrorText({ status: 400, code: 'capability_kind_unsupported', message: 'x' }))
      .not.toBe(genericOf(400, 'x'));
    // `validation_failed` 另有两条分支（认得出字段就点名，认不出走整表），行为原样不变。
    expect(marketErrorText({ status: 400, code: 'validation_failed', message: 'x' })).not
      .toBe(genericOf(400, 'x'));
  });
});
