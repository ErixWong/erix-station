// 文件预览 · 分隔符表格解析（issue #1030 A2）：CSV/TSV 文本 → 二维字符串数组的纯函数（无 DOM，可单独钉测）。
// 口径：RFC4180 风格的实用子集——支持带引号字段（"a,b"）、字段内换行、双引号转义（""）、CRLF 行结束。
// 引号只在「字段起始」时才开启带引号态（前置空格再跟引号按字面量处理，与常见严格 CSV 解析一致）。
//
// 两处刻意口径（评审 #1033 抓出，已钉用例）：
//   · **空引号字段 `""` 是一个字段，不是空文件**：字段「是否已开始」用 touched 独立记录，
//     不能靠 `field !== ''` 判（那样 `""` 会被当成没内容 ⇒ 整个文件退化成「空表格」）。
//   · **行有上限、列也有上限**：只限行数挡不住「一行两百万个逗号」（2MB 单行 CSV 就能构造），
//     那会一次性造出上百万个 <th> 把浏览器卡死 ⇒ 存储侧按 maxCols 截断，并回报是否截过。
// 未闭合引号保持**宽容**（把余下内容当该字段正文），不报错：预览是只读展示，
// 报「解析失败」会把一个能看的内容变成死路；真值以文件本身为准。

/** 表格最多渲染的行数（超出只渲染前这么多行，并给「仅显示前 N 行，共 M 行」提示）。 */
export const MAX_TABLE_ROWS = 1000;

/** 表格最多渲染的列数（超宽表按列截断，见 parseDelimitedTable 的 colsTruncated）。 */
export const MAX_TABLE_COLS = 200;

/** 解析结果：行数据 + 「列是否被截断」（行截断由 MAX_TABLE_ROWS 在渲染层处理，不影响解析）。 */
export interface ParsedTable {
  rows: string[][];
  colsTruncated: boolean;
}

/**
 * 解析分隔符文本为二维数组，并对**列数**做存储侧截断。
 * 每个字段都是已去掉包裹引号、还原了 "" 转义的纯文本。
 * @param text 文件正文（UTF-8 文本）
 * @param delimiter 字段分隔符：CSV 用 ','，TSV 用 '\t'
 * @param maxCols 每行最多保留多少列（超出只消费不存储，并置 colsTruncated）
 */
export function parseDelimitedTable(
  text: string,
  delimiter: ',' | '\t',
  maxCols: number = MAX_TABLE_COLS,
): ParsedTable {
  const s = String(text ?? '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  // 当前字段是否「已开始」：进入过引号态、或写入过任意字符。`""` 靠它才不会被当成没内容。
  let touched = false;
  // 当前行是否有字段因超列上限被丢弃。
  let droppedInRow = false;
  let colsTruncated = false;

  const flushField = () => {
    // 能走到 flushField 就说明**确实存在一个字段**（分隔符或行尾即字段边界），
    // 所以超上限时无条件记「丢过」——不能再用 touched 当判据：
    // `a,b,` 在 maxCols=2 时第三个字段是空串（touched 为 false），
    // 拿 touched 判会漏报，用户看到两列而以为文件只有两列（#1033 二轮评审反例）。
    if (row.length < maxCols) row.push(field);
    else droppedInRow = true;
    field = '';
    touched = false;
  };
  const flushRow = () => {
    flushField();
    rows.push(row);
    if (droppedInRow) colsTruncated = true;
    row = [];
    droppedInRow = false;
  };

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
    if (c === '"' && !touched) {
      inQuotes = true; // 字段起始的引号 → 进入带引号态（`""` 因此算「已开始」）
      touched = true;
      i += 1;
      continue;
    }
    if (c === delimiter) {
      flushField();
      i += 1;
      continue;
    }
    if (c === '\r') {
      flushRow();
      i += s[i + 1] === '\n' ? 2 : 1; // 吃掉 CRLF；孤立 \r 也当行结束
      continue;
    }
    if (c === '\n') {
      flushRow();
      i += 1;
      continue;
    }
    field += c;
    touched = true;
    i += 1;
  }
  // 收尾：字段已开始（含 `""`）或本行已有字段时才补最后一行；
  // 正文以行结束符收尾时不追加空尾行（那样会凭空多一行）。
  if (touched || row.length > 0) flushRow();
  return { rows, colsTruncated };
}

/**
 * 不限列数的完整解析（纯函数，供单测与需要全量的调用方）。
 * 渲染层请用 parseDelimitedTable（带列上限），否则超宽表会把浏览器卡死。
 */
export function parseDelimited(text: string, delimiter: ',' | '\t'): string[][] {
  return parseDelimitedTable(text, delimiter, Number.POSITIVE_INFINITY).rows;
}

/** 截断到前 max 行（纯函数；渲染层只画这些，配合 MAX_TABLE_ROWS 控制 DOM 规模）。 */
export function truncateRows(rows: string[][], max: number): string[][] {
  return rows.slice(0, Math.max(0, max));
}
