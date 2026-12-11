// syntaxHighlight 纯函数单测（issue #1030 A1）：语言映射、整体高亮后按行切 HTML（含跨行 token）、
// 退化闸双判据。全部不依赖 DOM 渲染，直接钉函数行为。
import { describe, expect, it } from 'vitest';
import {
  PRISM_LANGS,
  LIGHTWEIGHT_MAX_LINES,
  LIGHTWEIGHT_MAX_LINE_BYTES,
  highlightToLines,
  splitHighlightedToLines,
  shouldUseLightweight,
} from './syntaxHighlight';

/** 去掉 Prism 产出的 span 标签并反转义实体，还原成纯文本（Prism 转义 & < > " '）。 */
function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const REQUIRED_EXTS = [
  'ts', 'tsx', 'js', 'mjs', 'cjs', 'jsx', 'vue', 'py', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp',
  'sh', 'bash', 'zsh', 'sql', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'xml', 'html', 'htm', 'css', 'scss',
  'ini', 'conf', 'properties', 'tf', 'r', 'lua', 'pl', 'rb', 'php', 'swift', 'gradle', 'bat', 'ps1',
  'makefile', 'dockerfile', 'gitignore', 'lock', 'env',
];

describe('PRISM_LANGS 语言映射', () => {
  it('覆盖全部要求的扩展名（每项都映射到某个 Prism 语言 id 字符串）', () => {
    for (const ext of REQUIRED_EXTS) {
      expect(PRISM_LANGS[ext], `缺 ${ext}`).toBeTruthy();
      expect(typeof PRISM_LANGS[ext]).toBe('string');
    }
  });

  it('md/markdown/txt/log 不参与高亮（不映射）', () => {
    for (const ext of ['md', 'markdown', 'txt', 'log']) {
      expect(PRISM_LANGS[ext]).toBeUndefined();
    }
  });

  it('真正会命中的语言 id 都已随模块加载注册（防 import 顺序/依赖漏项）', () => {
    // lock 是唯一刻意无语法者（退纯文本），其余映射目标必须是 Prism 已注册的真语言。
    const ids = [...new Set(Object.values(PRISM_LANGS))].filter((id) => id !== 'lock');
    for (const id of ids) {
      expect(highlightToLines('x', id), `语言未注册: ${id}`).not.toBeNull();
    }
  });
});

describe('highlightToLines / splitHighlightedToLines', () => {
  it('普通代码：逐行数 == 原行数，剥标签反转义后逐字还原', () => {
    const code = 'const a = 1;\nif (a < 2 && a > 0) { console.log("hi & <bye>"); }';
    const lines = highlightToLines(code, 'javascript');
    expect(lines).not.toBeNull();
    expect(lines!.length).toBe(code.split('\n').length);
    expect(plain(lines!.join('\n'))).toBe(code);
  });

  it('跨行 token：每行标签自平衡（open 数 === close 数），且不丢跨行内容', () => {
    // python 三引号字符串横跨 4 行，整体高亮会产出一个跨行 token。
    const code = 'x = 1\ns = """\nline one\nline two"""\nprint(x)';
    const lines = highlightToLines(code, 'python');
    expect(lines).not.toBeNull();
    expect(lines!.length).toBe(code.split('\n').length);
    for (const line of lines!) {
      const open = (line.match(/<span/g) || []).length;
      const close = (line.match(/<\/span>/g) || []).length;
      expect(open, `行不平衡: ${line}`).toBe(close);
    }
    expect(plain(lines!.join('\n'))).toBe(code);
  });

  it('splitHighlightedToLines：手工构造跨行 span，行尾闭合、下一行重开', () => {
    const html = '<span class="token string">"abc\ndef"</span>';
    const lines = splitHighlightedToLines(html);
    expect(lines.length).toBe(2);
    // 每行自平衡
    for (const line of lines) {
      expect((line.match(/<span/g) || []).length).toBe((line.match(/<\/span>/g) || []).length);
    }
    expect(plain(lines.join('\n'))).toBe('"abc\ndef"');
  });

  it('未注册语言 / 空串：返回 null（调用方退纯文本，行号仍保留）', () => {
    expect(highlightToLines('anything', 'no-such-lang')).toBeNull();
    expect(highlightToLines('anything', 'lock')).toBeNull();
  });
});

describe('shouldUseLightweight 双判据退化闸', () => {
  it('行数临界：<=阈值不高亮退化，>阈值退化', () => {
    expect(shouldUseLightweight(LIGHTWEIGHT_MAX_LINES, 0)).toBe(false);
    expect(shouldUseLightweight(LIGHTWEIGHT_MAX_LINES + 1, 0)).toBe(true);
  });

  it('单行字节临界：<=阈值不高亮退化，>阈值退化', () => {
    expect(shouldUseLightweight(1, LIGHTWEIGHT_MAX_LINE_BYTES)).toBe(false);
    expect(shouldUseLightweight(1, LIGHTWEIGHT_MAX_LINE_BYTES + 1)).toBe(true);
  });

  it('两个维度各自独立触发（任一越界即退化）', () => {
    expect(shouldUseLightweight(10, 99999)).toBe(true);
    expect(shouldUseLightweight(99999, 10)).toBe(true);
  });
});
