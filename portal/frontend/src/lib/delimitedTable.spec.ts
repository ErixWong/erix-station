// delimitedTable 纯函数单测（issue #1030 A2）：带引号字段、字段内换行、双引号转义、CRLF、
// 尾部行结束不追加空行、空文本、TSV 制表符分隔、truncateRows、行数上限常量。
import { describe, expect, it } from 'vitest';
import { MAX_TABLE_ROWS, parseDelimited, truncateRows } from './delimitedTable';

describe('parseDelimited', () => {
  it('普通逗号/制表分隔 + 多行', () => {
    expect(parseDelimited('a,b\n1,2', ',')).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseDelimited('a\tb\n1\t2', '\t')).toEqual([['a', 'b'], ['1', '2']]);
  });

  it('带引号字段里的分隔符不算分隔', () => {
    expect(parseDelimited('a,"b,c",d', ',')).toEqual([['a', 'b,c', 'd']]);
  });

  it('双引号转义还原成一个字面量引号', () => {
    expect(parseDelimited('"he said ""hi"""', ',')).toEqual([['he said "hi"']]);
  });

  it('字段内换行（带引号态内）原样保留', () => {
    expect(parseDelimited('"line1\nline2",x', ',')).toEqual([['line1\nline2', 'x']]);
  });

  it('CRLF 行结束（引号外）按行切、不留 \\r', () => {
    expect(parseDelimited('a,b\r\nc,d', ',')).toEqual([['a', 'b'], ['c', 'd']]);
  });

  it('尾随换行不追加空尾行；无尾随换行时补最后一行', () => {
    expect(parseDelimited('a,b\n', ',')).toEqual([['a', 'b']]);
    expect(parseDelimited('a,b', ',')).toEqual([['a', 'b']]);
  });

  it('空文本 → 空数组（调用方据此出空表提示）', () => {
    expect(parseDelimited('', ',')).toEqual([]);
  });

  it('引号只在字段起始生效：前置空格再跟引号按字面量', () => {
    expect(parseDelimited('a, "b",c', ',')).toEqual([['a', ' "b"', 'c']]);
  });
});

describe('truncateRows / MAX_TABLE_ROWS', () => {
  it('上限常量是 1000', () => {
    expect(MAX_TABLE_ROWS).toBe(1000);
  });

  it('超过上限截到前 max 行，不超过则原样', () => {
    const rows = Array.from({ length: 5 }, (_, i) => [String(i)]);
    expect(truncateRows(rows, 3)).toEqual([['0'], ['1'], ['2']]);
    expect(truncateRows(rows, 10)).toEqual(rows);
    expect(truncateRows(rows, 0)).toEqual([]);
  });
});
