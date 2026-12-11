// 文件预览 · 分隔符表格解析（issue #1030 A2）：CSV/TSV 文本 → 二维字符串数组的纯函数（无 DOM，可单独钉测）。
// 口径：RFC4180 风格的实用子集——支持带引号字段（"a,b"）、字段内换行、双引号转义（""）、CRLF 行结束。
// 引号只在「字段起始」时才开启带引号态（前置空格再跟引号按字面量处理，与常见严格 CSV 解析一致）。

/** 表格最多渲染的行数（超出只渲染前这么多行，并给「仅显示前 N 行，共 M 行」提示）。 */
export const MAX_TABLE_ROWS = 1000;

/**
 * 解析分隔符文本为二维数组。每个字段都是**已去掉包裹引号、还原了 "" 转义**的纯文本。
 * @param text 文件正文（UTF-8 文本）
 * @param delimiter 字段分隔符：CSV 用 ','，TSV 用 '\t'
 */
export function parseDelimited(text: string, delimiter: ',' | '\t'): string[][] {
  const s = String(text ?? '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"'; // 双引号转义 → 一个字面量引号
          i += 2;
          continue;
        }
        inQuotes = false; // 收尾引号（其后不是引号 ⇒ 字段结束）
        i += 1;
        continue;
      }
      field += c; // 带引号态里的普通字符，含字段内换行（\n / \r 原样保留）
      i += 1;
      continue;
    }
    // 非带引号态
    if (c === '"' && field === '') {
      inQuotes = true; // 字段起始的引号 → 进入带引号态
      i += 1;
      continue;
    }
    if (c === delimiter) {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (c === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += s[i + 1] === '\n' ? 2 : 1; // 吃掉 CRLF；孤立 \r 也当行结束
      continue;
    }
    if (c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
      continue;
    }
    field += c;
    i += 1;
  }
  // 收尾：仅当还有未落行的内容时才补最后一行（正文以行结束符收尾时不追加空尾行）。
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** 截断到前 max 行（纯函数；渲染层只画这些，配合 MAX_TABLE_ROWS 控制 DOM 规模）。 */
export function truncateRows(rows: string[][], max: number): string[][] {
  return rows.slice(0, Math.max(0, max));
}
