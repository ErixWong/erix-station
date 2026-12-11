// delimitedTable 纯函数单测（issue #1030 A2）：带引号字段、字段内换行、双引号转义、CRLF、
// 尾部行结束不追加空行、空文本、TSV 制表符分隔、truncateRows、行数上限常量。
import { describe, expect, it } from 'vitest';
import { MAX_TABLE_COLS, MAX_TABLE_ROWS, parseDelimited, parseDelimitedTable, truncateRows } from './delimitedTable';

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

describe('parseDelimitedTable（#1033 评审补的两条口径）', () => {
  it('空引号字段 `""` 是一个字段，不是空文件（旧实现会退化成「空表格」）', () => {
    expect(parseDelimited('""', ',')).toEqual([['']]);
    expect(parseDelimited('a,""', ',')).toEqual([['a', '']]);
    // 连续两行都是 `""`：第二行不许被收尾条件吞掉
    expect(parseDelimited('""\n""', ',')).toEqual([[''], ['']]);
  });

  it('列数有上限：超宽行只存前 MAX_TABLE_COLS 列，并回报 colsTruncated', () => {
    const wide = Array.from({ length: MAX_TABLE_COLS + 50 }, (_, i) => `c${i}`).join(',');
    const parsed = parseDelimitedTable(wide, ',');
    expect(parsed.rows[0].length).toBe(MAX_TABLE_COLS);
    expect(parsed.rows[0][0]).toBe('c0');
    expect(parsed.rows[0][MAX_TABLE_COLS - 1]).toBe(`c${MAX_TABLE_COLS - 1}`);
    expect(parsed.colsTruncated).toBe(true);
  });

  it('未超列上限时 colsTruncated 为 false（不许常态误报）', () => {
    const parsed = parseDelimitedTable('a,b,c\n1,2,3', ',');
    expect(parsed.rows).toEqual([['a', 'b', 'c'], ['1', '2', '3']]);
    expect(parsed.colsTruncated).toBe(false);
  });

  it('未闭合引号保持宽容：余下内容当该字段正文（不报错、不丢内容）', () => {
    expect(parseDelimited('"abc', ',')).toEqual([['abc']]);
    expect(parseDelimited('a,"b\nc', ',')).toEqual([['a', 'b\nc']]);
  });
});

describe('列截断的边界（#1033 二轮评审反例）', () => {
  it('被丢弃的是**空尾字段**也要报：`a,b,` 在 maxCols=2 下第三列是空串', () => {
    // 旧实现用 touched 判「丢过没有」，而空尾字段 touched=false ⇒ 静默丢列且不提示。
    const parsed = parseDelimitedTable('a,b,', ',', 2);
    expect(parsed.rows).toEqual([['a', 'b']]);
    expect(parsed.colsTruncated).toBe(true);
  });

  it('列数正好等于上限时不得误报', () => {
    const parsed = parseDelimitedTable('a,b', ',', 2);
    expect(parsed.rows).toEqual([['a', 'b']]);
    expect(parsed.colsTruncated).toBe(false);
  });

  it('默认上限边界：正好 200 列不报，201 列（含空尾列）要报', () => {
    const exact = Array.from({ length: MAX_TABLE_COLS }, (_, i) => `c${i}`).join(',');
    expect(parseDelimitedTable(exact, ',').colsTruncated).toBe(false);
    expect(parseDelimitedTable(`${exact},`, ',').colsTruncated).toBe(true);
  });
});
