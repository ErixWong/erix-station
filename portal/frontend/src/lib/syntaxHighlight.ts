// 文件预览 · 代码高亮（issue #1030 A1）：把整段代码经 Prism 高亮后切成「逐行 HTML」的纯函数层。
// 无 DOM 依赖（Prism 只做词法、不碰 DOM），可脱离组件单独钉测。
// 安全面与既有 markdown 渲染同口径：Prism 的输出是它自身按 token 转义后的 HTML（&lt;/&gt;/&amp;），
// 不含原始未转义输入，组件层用 v-html 直插不引入注入面。
//
// 按需注册：只 import 下面 PRISM_LANGS 真正会命中的那几十个语言组件（无 prism-all / refractor-all 全量包）。
// import 顺序即加载顺序——Prism 组件之间有硬依赖，被依赖者必须先加载，否则运行时会抛
// "Cannot read properties of undefined"：clike←{javascript,go,java,kotlin,ruby,swift,gradle,c}；
// c←cpp；javascript←typescript←{jsx(另需 markup),tsx(另需 jsx)}；markup←{css,markup-templating←php}；css←scss。
import Prism from 'prismjs';
import 'prismjs/components/prism-clike';
import 'prismjs/components/prism-markup';
import 'prismjs/components/prism-markup-templating';
import 'prismjs/components/prism-css';
import 'prismjs/components/prism-scss';
import 'prismjs/components/prism-javascript';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-go';
import 'prismjs/components/prism-rust';
import 'prismjs/components/prism-java';
import 'prismjs/components/prism-kotlin';
import 'prismjs/components/prism-c';
import 'prismjs/components/prism-cpp';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-sql';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-yaml';
import 'prismjs/components/prism-toml';
import 'prismjs/components/prism-ini';
import 'prismjs/components/prism-properties';
import 'prismjs/components/prism-hcl';
import 'prismjs/components/prism-r';
import 'prismjs/components/prism-lua';
import 'prismjs/components/prism-perl';
import 'prismjs/components/prism-ruby';
import 'prismjs/components/prism-php';
import 'prismjs/components/prism-swift';
import 'prismjs/components/prism-gradle';
import 'prismjs/components/prism-batch';
import 'prismjs/components/prism-powershell';
import 'prismjs/components/prism-makefile';
import 'prismjs/components/prism-docker';
import 'prismjs/components/prism-ignore';

// 关掉 Prism 的自动高亮：我们只用 highlight() 手动高亮，不想让它在 DOMContentLoaded 去扫整页
// （本应用无 language-* 钩子的 <pre>，扫了也是空转，但白扫一遍 DOM 不值得）。
Prism.manual = true;

/**
 * 扩展名（小写、无点）→ Prism 语言 id。
 * 覆盖 previewRoute.TEXT_EXTS 里所有该高亮的文本扩展名；`md/markdown/txt/log` 刻意不映射
 * （Markdown 有自己的渲染器、纯文本/日志无需高亮 ⇒ 落到 highlightToLines 返回 null 的纯文本分支）。
 * 说明：部分扩展名 Prism 无独立 id/别名，这里映射到最贴切的**已注册主语言**：
 *   mjs/cjs→javascript、vue/xml/html/htm→markup、h→c、hpp→cpp、zsh→bash、jsonc→json、
 *   conf→ini、tf→hcl（Terraform）、pl→perl、dockerfile→docker、gitignore→ignore、env→ini（key=value）。
 * `lock` 无通用语法（yarn.lock/Cargo.lock/composer.lock 各家不同），故保留为**无语法**映射：
 *   它在表里占位以满足覆盖要求，但因未注册任何 Prism 语言，highlightToLines 会返回 null 退纯文本+行号。
 */
export const PRISM_LANGS: Record<string, string> = {
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  vue: 'markup',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  sql: 'sql',
  json: 'json',
  jsonc: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  xml: 'markup',
  html: 'markup',
  htm: 'markup',
  css: 'css',
  scss: 'scss',
  ini: 'ini',
  conf: 'ini',
  properties: 'properties',
  tf: 'hcl',
  r: 'r',
  lua: 'lua',
  pl: 'perl',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  gradle: 'gradle',
  bat: 'batch',
  ps1: 'powershell',
  makefile: 'makefile',
  dockerfile: 'docker',
  gitignore: 'ignore',
  lock: 'lock',
  env: 'ini',
};

/**
 * 把「整段高亮 HTML」切成逐行 HTML 数组（每项一行、不含换行符）。纯函数，可单独钉测。
 *
 * 为什么不能先按 \n 切再逐行高亮：Prism 的 token 会跨行（多行字符串 / 多行注释），
 * 逐行高亮会把一个跨行 token 拆断、丢掉后半段的着色与闭合标签。所以先整体高亮、再切 HTML。
 *
 * 切分要点：Prism 的 <span> 标签属性里没有换行（class 名不含 \n），故 \n 只会出现在文本里，
 * `html.split('\n')` 的切点必然是「文本换行」。逐行维护一个「仍打开的 <span>」栈：
 * 行首把上一行遗留的打开标签重新打开（reopen），行尾把本行结束时仍打开的标签一律补 `</span>` 闭合，
 * 从而每行都是标签自平衡、可独立塞进各自的 <span> 而不串色。
 * @param html Prism.highlight 的整段输出
 * @returns 每行一段自平衡 HTML；行数 === 原代码行数（\n 数 + 1）
 */
export function splitHighlightedToLines(html: string): string[] {
  const rawLines = String(html ?? '').split('\n');
  const open: string[] = []; // 跨行仍未闭合的 <span ...> 标签原文
  const out: string[] = [];
  // Prism 只产出 <span class="token ..."> / </span>；链接等插件未启用，故只需识别 span。
  const tagRe = /<\/?span[^>]*>/g;
  for (const raw of rawLines) {
    const reopen = open.join(''); // 重开上一行遗留的打开标签
    tagRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(raw)) !== null) {
      if (m[0].startsWith('</')) open.pop();
      else open.push(m[0]);
    }
    out.push(reopen + raw + '</span>'.repeat(open.length));
  }
  return out;
}

/** 该语言 id 是否真有已注册的语法（`lock` 这类刻意无语法的映射不算）。 */
export function hasGrammar(langId: string): boolean {
  return !!(Prism.languages as Record<string, unknown>)[langId];
}

/**
 * 整段代码高亮 → 逐行 HTML 数组。语言未注册 / Prism 抛错 ⇒ 返回 `null`
 * （调用方据此退纯文本，但行号仍保留，见 SourceCodeView）。
 */
export function highlightToLines(code: string, langId: string): string[] | null {
  const grammar = (Prism.languages as Record<string, unknown>)[langId];
  if (!grammar) return null;
  try {
    const html = Prism.highlight(String(code ?? ''), grammar as Prism.Grammar, langId);
    return splitHighlightedToLines(html);
  } catch {
    return null;
  }
}

/** 退化闸阈值（行数）。实测：2000 行 JS ≈ 58ms(热)/109ms(冷) 尚可接受，5000 行已 ≈245ms 明显卡手，
 *  故把同步高亮的上限压在 2000 行（最坏 ~110ms）；不照抄参照实现的 1000——那会把预算白白砍半。 */
export const LIGHTWEIGHT_MAX_LINES = 2000;
/** 退化闸阈值（单行字节）。实测：普通代码行 <120B；单行 8KB 仅 ~3ms，但**整行多 token** 时
 *  单行 38KB 已 ~38ms、压缩过的整行 bundle（数百 KB 挤成一行）会到数百 ms。>8192B 即判退化。 */
export const LIGHTWEIGHT_MAX_LINE_BYTES = 8192;

/** 逐行建 DOM 的上限（超过就退回单文本节点，见 SourceCodeView）。
 *  实测（playwright / 真 Chromium，jsdom 无参考价值）：2000 行 394ms、5000 行 694ms、
 *  10000 行 983ms、100000 行 7659ms（DOM 节点 30 万）；而**单个 <pre> 文本节点**跑 10 万行
 *  只要 1763ms / 4 个节点。⇒ 行数多时「逐行 + 行号」本身就把浏览器卡死，
 *  **退化闸只停高亮、停不了渲染**。故超这个数整块退回单文本节点（= 改动前的行为，不引入回归）。
 *  2MB 后端上限内最多约 6 万行 ⇒ 没有这道闸，打开一个大日志要卡 4~5 秒。 */
export const MAX_RENDER_LINES = 5000;

/**
 * 双判据退化闸：行数 或 单行字节 任一越界 ⇒ 走高亮退化路径（纯文本 + 行号）。
 * 两个维度各自会打爆主线程：行数多 → 反复调 Prism；单行长 → 单 token 回溯重。缺一会漏掉另一种大文件。
 */
export function shouldUseLightweight(lineCount: number, maxLineBytes: number): boolean {
  return lineCount > LIGHTWEIGHT_MAX_LINES || maxLineBytes > LIGHTWEIGHT_MAX_LINE_BYTES;
}
