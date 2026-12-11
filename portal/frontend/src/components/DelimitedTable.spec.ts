// DelimitedTable 组件单测（issue #1030 A2）：首行当表头、TSV 用制表符、超行数截断并给提示、空表提示。
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import DelimitedTable from './DelimitedTable.vue';
import { i18n, setLocale } from '../i18n';
import { MAX_TABLE_COLS, MAX_TABLE_ROWS } from '../lib/delimitedTable';

function mountTable(text: string, path: string) {
  return mount(DelimitedTable, {
    props: { text, path },
    global: { plugins: [i18n] },
  });
}

describe('DelimitedTable（#1030 A2）', () => {
  it('CSV：首行作表头（<th>），其余作数据行（<td>）', () => {
    setLocale('zh-CN');
    const w = mountTable('name,qty\napple,3\npear,5', 'data.csv');
    const th = w.findAll('th');
    expect(th.map((t) => t.text())).toEqual(['name', 'qty']);
    const rows = w.findAll('tbody tr');
    expect(rows.length).toBe(2);
    expect(rows[0].findAll('td').map((t) => t.text())).toEqual(['apple', '3']);
  });

  it('TSV：按制表符分隔（.tsv）', () => {
    setLocale('zh-CN');
    const w = mountTable('a\tb\n1\t2', 'x.tsv');
    expect(w.findAll('th').map((t) => t.text())).toEqual(['a', 'b']);
    expect(w.findAll('tbody tr')[0].findAll('td').map((t) => t.text())).toEqual(['1', '2']);
  });

  it('带引号字段里的逗号不拆列', () => {
    setLocale('zh-CN');
    const w = mountTable('h1,h2\n"x,y",z', 'd.csv');
    expect(w.findAll('tbody tr')[0].findAll('td').map((t) => t.text())).toEqual(['x,y', 'z']);
  });

  it('超过 MAX_TABLE_ROWS 只渲染前 N 行，并给「仅显示前 N 行，共 M 行」', () => {
    setLocale('zh-CN');
    const total = MAX_TABLE_ROWS + 7; // 总行数（含表头）
    const lines = ['head'];
    for (let i = 0; i < total - 1; i++) lines.push(String(i));
    const w = mountTable(lines.join('\n'), 'big.csv');
    // 表头 1 行 + 数据 (MAX_TABLE_ROWS - 1) 行 = 共 MAX_TABLE_ROWS 行被渲染
    expect(w.findAll('tbody tr').length).toBe(MAX_TABLE_ROWS - 1);
    expect(w.text()).toContain('仅显示前');
    expect(w.text()).toContain(String(total));
  });

  it('空文件 → 空表提示，无表格', () => {
    setLocale('zh-CN');
    const w = mountTable('', 'e.csv');
    expect(w.find('table').exists()).toBe(false);
    expect(w.text()).toContain('空表格');
  });
});

describe('DelimitedTable 超宽表（#1033 评审：只限行数挡不住一行两百万个逗号）', () => {
  it('列数超上限：只渲染前 MAX_TABLE_COLS 个 <th>/<td>，并给列截断提示', async () => {
    const wide = Array.from({ length: MAX_TABLE_COLS + 100 }, (_, i) => `c${i}`).join(',');
    const w = mountTable(`${wide}\n${wide}`, 'w.csv');
    expect(w.findAll('th').length).toBe(MAX_TABLE_COLS);
    expect(w.findAll('td').length).toBe(MAX_TABLE_COLS);
    expect(w.text()).toContain(`前 ${MAX_TABLE_COLS} 列`); // preview.tableColsTruncated
  });

  it('未超列上限：不出现列截断提示', async () => {
    const w = mountTable('a,b\n1,2', 'w.csv');
    expect(w.findAll('th').length).toBe(2);
    expect(w.text()).not.toContain('列数超过上限');
  });
});
