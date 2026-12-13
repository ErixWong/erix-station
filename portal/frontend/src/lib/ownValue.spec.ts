// issue #1031 收尾卫生：`src/lib/ownValue.ts#ownValue` 的单测——把「按字符串键查对象字面量」这条
// 纪律钉成可执行的判据。与后端 `portal/test/dict.test.js`（DV-1..DV-12）同口径，编号一一对应，
// 改动要同步两边（前端是 TS + 独立构建，两份孪生体不能互相 import）。
//
// 钉什么的：`map[key] ?? fallback` 这个写法在 `Object.prototype` 上那几个名字（`constructor` /
// `toString` / `__proto__` / `hasOwnProperty`）面前**兜底永不触发**，调用方会拿到一个函数当文案用
// （或直接 TypeError）。前端 2026-12 同样真踩了 5 次（run 终态标签 ×2 / attempt_killed 原因 /
// 改密错误码 / 改密字段名），所以这一组用例钉的是**语义本身**，不是某一处的文案。
//
// 隔离约定：纯函数，不碰 i18n 单例、不起 DOM、不发 HTTP。
import { describe, expect, it } from 'vitest';

import { hasOwnKey, ownValue } from './ownValue';

describe('ownValue（#1031 前端查表纪律，对齐后端 dict.test.js DV-*）', () => {
  it('OV-1 自有键命中：返回表里的值，不是兜底', () => {
    expect(ownValue({ path: '路径' }, 'path', '原词')).toBe('路径');
  });

  it('OV-2 核心：继承来的 `constructor` 不算命中 ⇒ 落回兜底（`??` 在这里会漏）', () => {
    // 反证：直接写 `{}['constructor'] ?? '原词'` 得到的是一个函数，不是 `'原词'`。
    expect(typeof ({} as Record<string, unknown>)['constructor']).toBe('function');
    expect(ownValue({}, 'constructor', '原词')).toBe('原词');
  });

  it('OV-3 `toString` 同样落回兜底', () => {
    expect(ownValue({}, 'toString', '原词')).toBe('原词');
  });

  it('OV-4 `__proto__` 同样落回兜底（它命中的是 `Object.prototype`，也是个真值）', () => {
    // `__proto__` 是 `Object.prototype` 上的访问器，读它拿到的是原型对象本身（真值）。
    expect(({} as Record<string, unknown>)['__proto__']).toBe(Object.prototype);
    expect(ownValue({}, '__proto__', '原词')).toBe('原词');
  });

  it('OV-5 `hasOwnProperty` / `valueOf` 同样落回兜底', () => {
    expect(ownValue({}, 'hasOwnProperty', '原词')).toBe('原词');
    expect(ownValue({}, 'valueOf', '原词')).toBe('原词');
  });

  it('OV-6 自有属性与继承属性同名 ⇒ 取自有那个（白名单里的名字不能被吞掉）', () => {
    expect(ownValue({ constructor: '自有' }, 'constructor', '兜底')).toBe('自有');
    expect(ownValue({ toString: '自有' }, 'toString', '兜底')).toBe('自有');
  });

  it('OV-7 兜底原样返回：函数 / 对象 / 0 / false / 空串 / null / undefined 一个都不许被吃掉', () => {
    const fn = () => '兜底函数';
    const obj = { text: '兜底对象' };
    expect(ownValue({}, 'nope', fn)).toBe(fn);
    expect(ownValue({}, 'nope', obj)).toBe(obj);
    expect(ownValue({}, 'nope', 0)).toBe(0);
    expect(ownValue({}, 'nope', false)).toBe(false);
    expect(ownValue({}, 'nope', '')).toBe('');
    expect(ownValue({}, 'nope', null)).toBe(null);
    expect(ownValue({}, 'nope', undefined)).toBe(undefined);
  });

  it('OV-8 自有键的值本身是假值（0 / false / 空串）⇒ 也返回表里的值，不是兜底', () => {
    expect(ownValue({ a: 0 }, 'a', 99)).toBe(0);
    expect(ownValue({ a: false }, 'a', true)).toBe(false);
    expect(ownValue({ a: '' }, 'a', '兜底')).toBe('');
  });

  it('OV-9 非字符串键（数字 / undefined / null）不抛，按兜底处理', () => {
    expect(ownValue({ 1: '一' } as Record<string, string>, '1', '兜底')).toBe('一'); // 数字键在对象上是字符串键，属自有属性
    expect(ownValue({ 1: '一' } as Record<string, string>, 'undefined', '兜底')).toBe('兜底');
    expect(ownValue({ 1: '一' } as Record<string, string>, 'null', '兜底')).toBe('兜底');
  });

  it('OV-10 冻结的表（`Object.freeze` 过的模板）照样能读', () => {
    const frozen = Object.freeze({ 'zh-CN': { subject: '主题' } });
    expect(ownValue(frozen, 'zh-CN', { subject: '兜底' })).toEqual({ subject: '主题' });
    expect(ownValue(frozen, 'constructor', { subject: '兜底' })).toEqual({ subject: '兜底' });
  });

  it('OV-11 `hasOwnKey` 是成员判定：继承名一律 false，自有名 true', () => {
    const MAP = { '1h': 3600, '6h': 21600 };
    expect(hasOwnKey(MAP, '1h')).toBe(true);
    expect(hasOwnKey(MAP, '6h')).toBe(true);
    for (const k of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', 'nope']) {
      expect(hasOwnKey(MAP, k), `继承名/未知名 ${k} 必须是 false`).toBe(false);
    }
  });

  // 后端 #1097 评审应修时写错的那一笔：拿 `ownValue` 当「成员判定」用（它返回值，不是键）。
  // 这里把两者的分工钉住，免得下一个人再换错。
  it('OV-12（DV-12 同款）`ownValue` 与 `hasOwnKey` 不可互换：白名单校验必须返回键本身', () => {
    const MAP: Record<string, unknown> = { '1h': 3600 };
    const input = '1h';
    // 正解：成员判定 ⇒ 返回 **input**（键）
    expect(hasOwnKey(MAP, input) ? input : 'default').toBe('1h');
    // 错解：拿 ownValue 当判定 ⇒ 返回的是表里的**值**（3600），拿它当 key 就全错
    expect(ownValue(MAP, input, 'default')).toBe(3600);
    expect(ownValue(MAP, input, 'default')).not.toBe(input);
  });

  it('OV-13 `Object.create(null)` 的字典（没有原型）也认自有键', () => {
    const bare: Record<string, string> = Object.create(null) as Record<string, string>;
    bare.crash = '崩溃';
    expect(ownValue(bare, 'crash', '兜底')).toBe('崩溃');
    expect(ownValue(bare, 'constructor', '兜底')).toBe('兜底');
    expect(hasOwnKey(bare, 'crash')).toBe(true);
  });
});
