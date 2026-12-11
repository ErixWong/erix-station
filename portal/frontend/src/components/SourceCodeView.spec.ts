// SourceCodeView 组件单测（issue #1030 A1）：钉渲染结构契约 + 高亮/纯文本两条正文路径 + 退化提示。
// 渲染契约（与 FilePreviewPanel.spec 文本分支同口径）：最外层 <pre>；每行一个
// span.file-source-line[data-line-number=<1-based>]；行号是独立 aria-hidden span；正文在 span.file-source-line-content。
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import SourceCodeView from './SourceCodeView.vue';
import { i18n, setLocale } from '../i18n';
import { LIGHTWEIGHT_MAX_LINES, MAX_RENDER_LINES } from '../lib/syntaxHighlight';

function mountView(code: string, path: string) {
  setLocale('zh-CN');
  return mount(SourceCodeView, {
    props: { code, path },
    global: { plugins: [i18n] },
  });
}

describe('SourceCodeView（#1030 A1）', () => {
  it('渲染结构契约：pre + 逐行 span[data-line-number] 从 1 起 + aria-hidden 行号 + 正文 span', () => {
    const code = 'const a = 1;\nconst b = 2;\nconsole.log(a + b);';
    const w = mountView(code, 'x.ts');
    expect(w.find('pre').exists()).toBe(true);
    const lines = w.findAll('.file-source-line');
    expect(lines.length).toBe(code.split('\n').length);
    // data-line-number 1-based 递增
    expect(lines.map((l) => l.attributes('data-line-number'))).toEqual(['1', '2', '3']);
    // 行号是独立 aria-hidden span；正文在另一个 content span
    const first = lines[0];
    const num = first.find('.file-source-line-number');
    expect(num.exists()).toBe(true);
    expect(num.attributes('aria-hidden')).toBe('true');
    expect(num.text()).toBe('1');
    expect(first.find('.file-source-line-content').exists()).toBe(true);
  });

  it('代码正文逐字不变：所有 .file-source-line-content 的 text 用 \\n 连起来 === 原 code', () => {
    const code = 'const a = 1;\nif (a) {\nreturn a;\n}';
    const w = mountView(code, 'x.js');
    expect(w.findAll('.file-source-line-content').map((s) => s.text()).join('\n')).toBe(code);
  });

  it('高亮路径：已注册语言（.ts）正文含 Prism token span，且不显示退化提示', () => {
    const w = mountView('const x = 42;', 'x.ts');
    expect(w.find('.token').exists()).toBe(true); // Prism 产出的 token class
    expect(w.text()).not.toContain('保留行号'); // 未退化 ⇒ 无提示
  });

  it('纯文本路径：未注册语言（.txt）无 token、行号仍保留、不算退化（无提示）', () => {
    const code = 'hello\nworld';
    const w = mountView(code, 'note.txt');
    expect(w.find('.token').exists()).toBe(false);
    expect(w.findAll('.file-source-line').map((l) => l.attributes('data-line-number'))).toEqual(['1', '2']);
    expect(w.findAll('.file-source-line-content').map((s) => s.text()).join('\n')).toBe(code);
    expect(w.text()).not.toContain('保留行号'); // 无语言 ≠ 退化，不提示
  });

  it('退化路径：命中行数闸门 → 退纯文本 + 保留行号 + 显示退化提示', () => {
    // 超过 LIGHTWEIGHT_MAX_LINES 行、且是已注册语言（.ts）⇒ 本可高亮却因过大退化。
    const code = Array.from({ length: LIGHTWEIGHT_MAX_LINES + 5 }, (_, i) => `const v${i} = ${i};`).join('\n');
    const w = mountView(code, 'big.ts');
    expect(w.text()).toContain('保留行号'); // preview.highlightDegraded
    expect(w.find('.token').exists()).toBe(false); // 退纯文本，未高亮
    expect(w.findAll('.file-source-line').length).toBe(LIGHTWEIGHT_MAX_LINES + 5); // 行号照常
  });

  it('本就无语法的扩展名（.lock）：不算退化，不得误报「已关闭高亮」', () => {
    // PRISM_LANGS.lock 刻意占位但未注册任何 grammar ⇒ 本来就不会高亮，
    // 提示「文件较大，已关闭语法高亮」是误导（退化 = 本可高亮却因过大/抛错放弃）。
    const w = mountView('lodash@4.17.21:\n  version "4.17.21"', 'yarn.lock');
    expect(w.text()).not.toContain('保留行号');
    expect(w.find('.token').exists()).toBe(false);
    expect(w.findAll('.file-source-line').length).toBe(2); // 行号照常
  });

  it('缩进逐字保留：行首空格不得被裁（高亮路径与纯文本路径都要验）', () => {
    // 既有用例的夹具刻意避开缩进（VTU `.text()` 会 trim），这里直接读原生 textContent。
    // 两条正文路径必须都验：高亮走 v-html（Prism 输出）、纯文本走插值（rows.text）；
    // 只验其中一条会让另一条被 trim 也能全绿（本用例的变异验证实测过这个盲区）。
    const code = 'function f() {\n    return 1;\n}'; // 第二行 4 空格缩进
    const rawOf = (w: ReturnType<typeof mountView>) =>
      w.findAll('.file-source-line-content')
        .map((s) => (s.element as HTMLElement).textContent ?? '')
        .join('\n');
    // ① 高亮路径（.ts 已注册语言 ⇒ Prism 输出）
    const hi = mountView(code, 'x.ts');
    expect(hi.find('.token').exists()).toBe(true);
    expect(rawOf(hi)).toBe(code);
    // ② 纯文本路径（.txt 无语言 ⇒ 走 rows.text 插值分支）
    const plain = mountView(code, 'x.txt');
    expect(plain.find('.token').exists()).toBe(false);
    expect(rawOf(plain)).toBe(code);
    expect((plain.findAll('.file-source-line-content')[1].element as HTMLElement).textContent).toBe('    return 1;');
  });
});

describe('SourceCodeView 行数渲染上限（#1030 自查：退化闸只停高亮、停不了渲染）', () => {
  it('超过 MAX_RENDER_LINES ⇒ 退回单个文本节点：无行号、无 token、正文逐字完整', () => {
    // 实测依据：10 万行逐行渲染 7.7s / 30 万 DOM 节点，单文本节点 1.8s / 4 节点。
    // 2MB 后端上限内最多约 6 万行 ⇒ 不设这道闸，打开一个大日志会卡 4~5 秒。
    const code = Array.from({ length: MAX_RENDER_LINES + 1 }, (_, i) => `line ${i}`).join('\n');
    const w = mountView(code, 'big.txt');
    expect(w.findAll('[data-line-number]').length).toBe(0); // 不再逐行建 DOM
    expect(w.find('.token').exists()).toBe(false);
    // 正文一字不少（用原生 textContent，别被 VTU 的 trim 骗）
    const pre = w.find('pre');
    expect(pre.exists()).toBe(true);
    expect((pre.element as HTMLElement).textContent).toBe(code);
    expect(w.text()).toContain('行数过多'); // preview.tooManyLines
  });

  it('正好等于上限时仍逐行渲染（边界不提前退化）', () => {
    const code = Array.from({ length: MAX_RENDER_LINES }, (_, i) => `line ${i}`).join('\n');
    const w = mountView(code, 'big.txt');
    expect(w.findAll('[data-line-number]').length).toBe(MAX_RENDER_LINES);
    expect(w.text()).not.toContain('行数过多');
  });
});
