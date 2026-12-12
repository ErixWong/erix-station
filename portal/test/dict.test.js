// issue #1031 收尾卫生：`portal/src/dict.js#ownValue` 的单测——把「按字符串键查对象字面量」这条
// 纪律钉成可执行的判据。
//
// 钉什么的：`map[key] ?? fallback` 这个写法在 `Object.prototype` 上那几个名字（`constructor` /
// `toString` / `__proto__` / `hasOwnProperty`）面前**兜底永不触发**，调用方会拿到一个函数当文案用
// （或直接 TypeError）。本仓 2026-12 一个月里真踩了 4 次（登录邮箱码 / 目录提示 / 测试发信 /
// 重设口令邮件），所以这一组用例要钉的是**语义本身**，不是某一处的文案。
//
// 隔离约定（docs/testing.md §2.1）：纯函数，不碰 DB、不起 HTTP。
import test from 'node:test';
import assert from 'node:assert/strict';

import { ownValue, hasOwnKey } from '../src/dict.js';

test('DV-1 自有键命中：返回表里的值，不是兜底', () => {
  assert.equal(ownValue({ path: '路径' }, 'path', '原词'), '路径');
});

test('DV-2 核心：继承来的 `constructor` 不算命中 ⇒ 落回兜底（`?? ` 在这里会漏）', () => {
  // 反证：直接写 `{}['constructor'] ?? '原词'` 得到的是一个函数，不是 `'原词'`。
  assert.equal(typeof ({})['constructor'], 'function');
  assert.equal(ownValue({}, 'constructor', '原词'), '原词');
});

test('DV-3 `toString` 同样落回兜底', () => {
  assert.equal(ownValue({}, 'toString', '原词'), '原词');
});

test('DV-4 `__proto__` 同样落回兜底（它命中的是 `Object.prototype`，也是个真值）', () => {
  assert.equal(ownValue({}, '__proto__', '原词'), '原词');
});

test('DV-5 `hasOwnProperty` 同样落回兜底', () => {
  assert.equal(ownValue({}, 'hasOwnProperty', '原词'), '原词');
});

test('DV-6 自有属性与继承属性同名 ⇒ 取自有那个（白名单里的名字不能被吞掉）', () => {
  assert.equal(ownValue({ constructor: '自有' }, 'constructor', '兜底'), '自有');
  assert.equal(ownValue({ toString: '自有' }, 'toString', '兜底'), '自有');
});

test('DV-7 兜底原样返回：函数 / 对象 / 0 / false / 空串 / null 一个都不许被吃掉', () => {
  const fn = () => '兜底函数';
  const obj = { text: '兜底对象' };
  assert.equal(ownValue({}, 'nope', fn), fn);
  assert.equal(ownValue({}, 'nope', obj), obj);
  assert.equal(ownValue({}, 'nope', 0), 0);
  assert.equal(ownValue({}, 'nope', false), false);
  assert.equal(ownValue({}, 'nope', ''), '');
  assert.equal(ownValue({}, 'nope', null), null);
  assert.equal(ownValue({}, 'nope', undefined), undefined);
});

test('DV-8 自有键的值本身是假值（0 / false / 空串）⇒ 也返回表里的值，不是兜底', () => {
  assert.equal(ownValue({ a: 0 }, 'a', 99), 0);
  assert.equal(ownValue({ a: false }, 'a', true), false);
  assert.equal(ownValue({ a: '' }, 'a', '兜底'), '');
});

test('DV-9 非字符串键（数字 / undefined / null）不抛，按兜底处理', () => {
  assert.equal(ownValue({ 1: '一' }, 1, '兜底'), '一'); // 数字键在对象上是字符串键，属自有属性
  assert.equal(ownValue({ 1: '一' }, undefined, '兜底'), '兜底');
  assert.equal(ownValue({ 1: '一' }, null, '兜底'), '兜底');
});

test('DV-10 冻结的表（`Object.freeze` 过的模板）照样能读', () => {
  const frozen = Object.freeze({ 'zh-CN': { subject: '主题' } });
  assert.deepEqual(ownValue(frozen, 'zh-CN', { subject: '兜底' }), { subject: '主题' });
  assert.deepEqual(ownValue(frozen, 'constructor', { subject: '兜底' }), { subject: '兜底' });
});

// #1097 评审应修时我写错的那一笔：拿 `ownValue` 当「成员判定」用（它返回值，不是键）。
// 这里把两者的分工钉住，免得下一个人再换错。
test('DV-11 `hasOwnKey` 是成员判定：继承名一律 false，自有名 true', () => {
  const MAP = { '1h': 3600, '6h': 21600 };
  assert.equal(hasOwnKey(MAP, '1h'), true);
  assert.equal(hasOwnKey(MAP, '6h'), true);
  for (const k of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', 'nope']) {
    assert.equal(hasOwnKey(MAP, k), false, `继承名/未知名 ${k} 必须是 false`);
  }
});

test('DV-12 `ownValue` 与 `hasOwnKey` 不可互换（白名单校验必须返回键本身）', () => {
  const MAP = { '1h': 3600 };
  const input = '1h';
  // 正解：成员判定 ⇒ 返回 **input**（键）
  assert.equal(hasOwnKey(MAP, input) ? input : 'default', '1h');
  // 错解：拿 ownValue 当判定 ⇒ 返回的是表里的**值**（3600），拿它当 key 就全错
  assert.equal(ownValue(MAP, input, 'default'), 3600);
  assert.notEqual(ownValue(MAP, input, 'default'), input);
});
