// PR #1113 评审应修 B（mail 那半边）：`error.details.field` 是**服务端原文**，
// `FIELD_KEYS` 是对象字面量 ⇒ `FIELD_KEYS[field] ?? null` 在 `constructor` / `toString` /
// `valueOf` / `hasOwnProperty` 上拿到的是继承来的**函数**（真值，`??` 永不兜底），
// 在 `__proto__` 上拿到的是 `Object.prototype`（对象，同样真值）。
// 后果不止「文案错」：调用方（AdminMailView / AdminTlsView）据此判定「认不认得出是哪个框」，
// 拿到函数 ⇒ 认成了「认得出」⇒ 整表错误被压成不显示，而按字段标红也一个都没红（两头空）。
import { describe, expect, it } from 'vitest';
import { mailFieldKey, validationFieldOf } from './mailSettings';

describe('PR #1113 应修B：details.field 撞原型名 ⇒ 仍算「认不出」（null）', () => {
  it('B-1 逐字：原型名一律 null（旧写法返回 Object.prototype 上的函数/对象）', () => {
    expect(mailFieldKey('constructor')).toBe(null);
    expect(mailFieldKey('toString')).toBe(null);
    expect(mailFieldKey('valueOf')).toBe(null);
    expect(mailFieldKey('hasOwnProperty')).toBe(null);
    expect(mailFieldKey('isPrototypeOf')).toBe(null);
    // `__proto__` 是另一条路：命中的是 `Object.prototype` 本身（对象，也是真值），一样算认不出。
    expect(mailFieldKey('__proto__')).toBe(null);
  });

  it('B-2 未知名 / 非字符串的行为原样不变（不许把「认不出」改成抛错或猜一个框）', () => {
    expect(mailFieldKey('totally_unknown_field')).toBe(null);
    expect(mailFieldKey('')).toBe(null);
    expect(mailFieldKey('smtp')).toBe(null);
    expect(mailFieldKey(null)).toBe(null);
    expect(mailFieldKey(undefined)).toBe(null);
    expect(mailFieldKey(7)).toBe(null);
  });

  it('B-3 正向对照：合法自有键逐个照旧（修复前后都必须绿，证明没把自有键一起吞掉）', () => {
    expect(mailFieldKey('transport')).toBe('transport');
    expect(mailFieldKey('smtp.host')).toBe('host');
    expect(mailFieldKey('smtp.port')).toBe('port');
    expect(mailFieldKey('smtp.secure')).toBe('secure');
    expect(mailFieldKey('smtp.user')).toBe('user');
    expect(mailFieldKey('smtp.from')).toBe('from');
    expect(mailFieldKey('password')).toBe('password');
    expect(mailFieldKey('smtp.timeouts.connectionMs')).toBe('timeoutConnection');
    expect(mailFieldKey('smtp.timeouts.greetingMs')).toBe('timeoutGreeting');
    expect(mailFieldKey('smtp.timeouts.socketMs')).toBe('timeoutSocket');
  });

  it('B-4 `validationFieldOf` 同一条路：只有 400 才认字段；`constructor` ⇒ null，合法名 ⇒ 该字段', () => {
    expect(validationFieldOf({ status: 400, details: { field: 'constructor' } })).toBe(null);
    expect(validationFieldOf({ status: 400, details: { field: 'smtp.port' } })).toBe('port');
    // 非 400 带 field 也不指输入框（原口径不变）。
    expect(validationFieldOf({ status: 500, details: { field: 'smtp.port' } })).toBe(null);
    expect(validationFieldOf(null)).toBe(null);
    expect(validationFieldOf('boom')).toBe(null);
  });
});
