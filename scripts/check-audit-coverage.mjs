#!/usr/bin/env node
// scripts/check-audit-coverage.mjs
//
// issue #986 片 C 的「审计覆盖闸」（设计 §6）。零依赖、纯静态扫描，只判**可机械判定的事实**：
//   1. 每个 `/api/admin` 写路由里的**每个写 method 分支**（POST/PUT/PATCH/DELETE）要么调用了审计函数，
//      要么在该分支里有一行 `// audit:` 标记。**块级标记不再覆盖多个分支**——同块三个分支只有一处写审计，
//      另两处会各自报错（#986 片C 必修2）。外部分派路由（`return handle*(...)`）另走委托校验（见下）。
//   2. 代码里写进 `audit_log` 的动作名必须已在 `portal/shared/audit-actions.js` 登记；
//      **任何含 `${` 的模板拼接动作实参一律判失败**（必修3：写侧不许用模板拼动作名，改用 registry 常量/显式映射表）。
//   3. 读面一致性：registry 里 `readAudit:'required'` 的动作必须在代码里**真的被审计过**；`not_required` 必须带非空 `why`。
//
// **委托校验**（必修2）：写分支若写成 `return handle*(...)` 并标 `// audit: delegated — <handler>`，闸会去
//   `http.js` 里找 `async function <handler>`，确认函数体内含审计调用；找不到该函数或函数体内无审计 ⇒ 失败。
//   这条保证「委托标记」不能撒谎——它必须指向一个真的会记账的函数。普通的 `// audit: <理由>` 标记则视为人工断言
//   （用于审计发生在**别处的其它模块**、或本就无状态变更的情形），闸不跨文件核验。
//
// 它**不猜**「动作名起得好不好 / 中文对不对」——只看「分支里有没有审计调用 / 标记」「名字在不在清单」。
// 失败 ⇒ 退出码 1 并点名 `file:line`。挂在 `package.json` 的 `test` 链上。
//
// **源码规范化（必修2/3）**：一切结构分析（花括号配对 / findFunctionBody / hasAuditCall / 方法字面量）
//   都在 normalize() 把「注释 + 字符串 + 模板字面量的内容」替成等长空白（保留换行）后的文本上跑。
//   ⇒ 注释里写 `async function handleFoo(` / `auth.audit(` 不能骗过闸；块注释/模板串/字符串里的花括号不能扰动 blockEnd。
//
// **fail-closed 立场（三轮必修2 + 四轮必修3）**：规范化器**遇到无法安全判定的构造就判红**（退出码 1 + 点名
//   `file:line` + 说明「本闸无法安全解析此文件，请人工核对或简化写法」），绝不「猜一个结果继续跑」——
//   **宁可红不可假绿**是本闸的底线。已知会判红的无法安全解析形态：
//     ① 正则字面量 vs 除号：`/` 既不能归一到「确定是正则」（文件首 / 运算符后 / 关键字 `return`·`typeof`·`in`… 后）、
//        也不能归一到「确定是除号」（值/串/正则/模板之后、`]`、普通标识符或数字）时 ⇒ 判红。
//        （关键字表专门消除 `return /['}]/` 这类歧义：旧规则会把 `'` 当字符串起点、级联清空大片代码。）
//        四轮必修3 补上 `)` 后 `/` 的处理：语法上可判——该 `)` 配对的 `(` 紧跟控制流关键字（if/while/for/switch/catch）
//        ⇒ 语句位置，`/` 是正则；否则（调用 `foo(…)` / 值括号组 `(a+b)`）⇒ 表达式位置，`/` 是除号；仅当 `(` 找不到配对
//        （括号配对异常）才是「无法确定」⇒ 判红（旧规则一律当除号，会把 `if (ok) /[//]/.test(x)` 里的 `//` 当行注释，
//        藏掉同一行的写分支）。
//     ② 模板里再嵌模板（`${ … \`…\` … }`）：替换扫描到 `${}` 内出现反引号 ⇒ 判红，请拆成变量或简化写法。
//     ③ 花括号在归一化文本里不配平（某行越负 / 收尾非 0，多半是上述漏网构造外泄了 `}`）⇒ 判红。
//     ④ （四轮必修3 补）未闭合的字符串或块注释（走到文件尾仍未闭合）⇒ 判红——静默吞下会让其后所有内容
//        被错位解析还继续参与判定，属于假绿。
//   普通注释 / 字符串 / 不含嵌套的模板仍按现有逻辑正常规范化（保留既有正确路径）。
//
// **read-only 降级为 warn（四轮必修2，立场）**：本闸只对「有没有调审计」这件事下判决；「这段代码是否真的只读」
//   超出静态判定的能力（写信号名单永远非完备：除 `.query(`/`fetch(` 外，`client.post(`、`https.request(`、
//   `ctx.<name> =`、`recordFailure(` 等都在写）。所以：语法完备的 `// audit: read-only — <理由>` **不决定成败**，
//   每条打印成可见的 warn 行 `⚠ read-only 声明（需人工核对）：<file:line> <理由>`（写信号名单命中时仅在 warn 文本里
//   追加线索供人核对）——不假装判得了「真只读」。但**写方法分支（POST/PUT/PATCH/DELETE）不能靠 read-only 豁免**：
//   仍要么体内调审计、要么标 `delegated — <handler>`（可核验），否则照样红。
//
// 测试钩子：核心逻辑封进 `runChecks({ httpJs, srcDir, registry, actionConsts, ... })`，返回 `{ errors, warnings }`；
//   负向测试（portal/test/audit-coverage.test.js）用临时小树注入假 http.js / 假 registry 断言各失败路径。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUDIT_ACTIONS, ACTIONS } from '../portal/shared/audit-actions.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTTP_JS = path.join(REPO, 'portal', 'src', 'http.js');
const SRC_DIR = path.join(REPO, 'portal', 'src');
const REG_PATH = path.join(REPO, 'portal', 'shared', 'audit-actions.js');

// ── 正则 ───────────────────────────────────────────────────────────────────
const ADMIN_PATH = /api\\?\/admin/;
// 一个「写 method 分支」= 一行含 `req.method === 'POST|PUT|PATCH|DELETE'`（`if` 或三元都算，见 checkHttpRoutes）。
const WRITE_BRANCH = /\bif\s*\(.*req\.method\s*===\s*'(?:POST|PUT|PATCH|DELETE)'/;
// 逐个抓一行里的写方法字面量（在**规范化后的 cond 视图**上跑——字符串被保留，故 'POST' 等可见）。
// 用它取代旧的「只认 if」写法：三元/赋值里的方法比较也能被发现。
const METHOD_WRITE = /req\.method\s*===\s*'(POST|PUT|PATCH|DELETE)'/g;
// 审计调用：`audit(` / `auditBestEffort(` / `record*Audit(` / `writeUserCreatedAudit(`（`auth.audit(` 里的 `audit(` 也算）。
const AUDIT_CALL = /\b(?:audit|auditBestEffort|writeUserCreatedAudit|record\w*Audit)\s*\(/;
// 一行审计标记：`// audit: <非空理由>`。
const AUDIT_MARKER = /\/\/\s*audit:\s*\S/;
// 委托标记：`// audit: delegated — <handler>`（破折号认 — / – / -）。捕获 handler 名。
const DELEGATED_MARKER = /\/\/\s*audit:\s*delegated\s*(?:—|–|-)\s*([A-Za-z_$][\w$]*)/;
// 「read-only」标记（三轮必修3）：`// audit: read-only — <非空理由>`。LOOSE 用于发现（含缺理由的写错形式），严格式捕获理由。
const READ_ONLY_MARKER_LOOSE = /\/\/\s*audit:\s*read-only/i;
const READ_ONLY_MARKER = /\/\/\s*audit:\s*read-only\s*(?:—|–|-)\s*(\S[^\n]*)/;
// 从分支体里提 `return handler(` / `return await handler(` 的同文件 handler 名（供只读核验追到委托体）。
const RETURN_HANDLER = /\breturn\s+(?:await\s+)?([A-Za-z_$][\w$]*)\s*\(/g;
// read-only 声明的写信号名单（四轮必修2）分**两层**：
//   · 严格集 READ_ONLY_DB_WRITE_SIGNAL（**决定成败**）：b) 用它判「写方法分支上的 read-only 声明是否零 DB 写信号」——
//     命中即红（写分支不能靠 read-only 豁免，变异②验这条）；零命中 ⇒ 按声明处理，转 2c 的 warn 请人核对。
//     形态：成员访问（.query(/.execute(/.post(即 client.post(）+ docker./fs./fetch(/provisioner./https.request(/axios + 写动词作被调用名。
//   · 扩展集 READ_ONLY_WRITE_SIGNAL = 严格集 + 评审点名的内存/限流形态（`ctx.<属性> =` 属性赋值、`recordFailure(`），
//     **只用于 2c warn 文本线索**（名单必然非完备，命中与否都不决定成败，漏了靠人保证）。
const READ_ONLY_DB_WRITE_SIGNAL = /\.\s*(?:query|execute|post)\s*\(|\bdocker\s*\.|\bfs\s*\.|\bfetch\s*\(|\bprovisioner\s*\.|https\s*\.\s*request\s*\(|\baxios\b|\b(?:onboard|offboard|retry|set|create|delete|update|rotate|revoke|reset|publish|retire|assign|unassign)\w*\s*\(/;
const READ_ONLY_WRITE_SIGNAL = new RegExp(READ_ONLY_DB_WRITE_SIGNAL.source + '|\\bctx\\.[\\w$]+\\s*=(?!=)|\\brecordFailure\\s*\\(');
// span 文本 + 其中 `return handle*(` 指向的同文件 handler 体（只读核验与 warn 信号扫描共用）。
function scanSpanWithDelegated(lines, code) {
  let scanned = code;
  RETURN_HANDLER.lastIndex = 0;
  const seenH = new Set();
  let hm;
  while ((hm = RETURN_HANDLER.exec(scanned))) {
    const h = hm[1];
    if (seenH.has(h) || !/^handle[A-Z]/.test(h)) continue;
    seenH.add(h);
    const body = findFunctionBody(lines, h);
    if (body) scanned += '\n' + lines.slice(body[0], body[1] + 1).join('\n');
  }
  return scanned;
}
// 路由头行（缩进 2 空格）：`if`/`const` + admin 路径 + `pathname ===` / `pathname.match`。
const isRouteHead = (l) => /^  (if|const)\b/.test(l) && ADMIN_PATH.test(l) && /pathname\s*===|pathname\.match/.test(l);

// 去行内 `// …`（够用：审计调用与标记都是整行/行首语义）。
function stripLineComments(line) {
  const i = line.indexOf('//');
  return i >= 0 ? line.slice(0, i) : line;
}
// 用于花括号计数的「净代码」：去注释、去正则量词 `{n}`/`{n,m}`、去引号串内容（避免字面量里的花括号误判）。
function braceCode(line) {
  let c = stripLineComments(line);
  c = c.replace(/\{\d+(?:,\d*)?\}/g, ' ');                 // 正则量词（如 {2,63}）——非代码块花括号
  c = c.replace(/'(?:[^'\\]|\\.)*'/g, "''");               // 单引号串
  c = c.replace(/"(?:[^"\\]|\\.)*"/g, '""');               // 双引号串
  return c;
}

// 从行 `start` 起（含）按花括号配到闭合；返回闭合行号（找不到则 lines.length-1）。
function blockEnd(lines, start) {
  let depth = 0, started = false;
  for (let k = start; k < lines.length; k++) {
    const code = braceCode(lines[k]);
    for (const ch of code) { if (ch === '{') { depth++; started = true; } else if (ch === '}') depth--; }
    if (started && depth <= 0) return k;
  }
  return lines.length - 1;
}

// 找 `function <name>(` / `async function <name>(` 的函数体范围 [start,end]；找不到返回 null。
function findFunctionBody(lines, name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) return [i, blockEnd(lines, i)];
  }
  return null;
}

function hasAuditCall(text) {
  return AUDIT_CALL.test(text.split('\n').map(stripLineComments).join('\n'));
}

// ── 源码规范化（必修2/3）：把注释 / 字符串 / 模板字面量的**内容**替成等长空白，保留换行（行号不变）。
//   之后花括号配对、findFunctionBody、hasAuditCall、MUTATION_SIGNAL、方法字面量检测全在规范化文本上跑，
//   因而：注释里的 `async function handleFoo(` / `auth.audit(` 不再骗人；块注释/模板串/字符串里的花括号不再扰动 blockEnd。
//   选项：keepLineComment（保留行注释，供 marker 扫描）、blankStrings=false（保留单/双引号串内容，
//   供方法字面量 'POST' 与路由头 '/api/admin' 可见）、blankTemplates=false（保留模板内容，供动作名扫描）。
//   正则字面量**原样拷贝**（其中可能有 `[",\r\n]` 这类引号，若误入字符串模式会级联清空大片代码）。
// fail-closed：规范化器遇到「无法安全判定的构造」就抛错（不再猜一个结果继续跑），由调用方转成「本闸无法安全解析」红。
class NormalizeError extends Error {
  constructor(msg, index) { super(msg); this.name = 'NormalizeError'; this.index = index; }
}

// 正则关键字：这些词之后出现的 `/` 必是正则（如 `return /['}]/`、`typeof /x/.test`）；而普通标识符/数字之后的 `/` 才是除号。
// 有了这张表，`return /['}]/` 里的 `'` / `}` 不会因「把 `/` 误当除号 → 把 `'` 误当字符串起点」而级联清空大片代码。
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

// `)` 后 `/` 的语法判定（四轮必修3）：配对 `(` 紧跟这些控制流关键字 ⇒ `)` 后是语句位置，`/` 必为正则；
//   其它 `(`（调用 `foo(…)` / 值括号组 `(a+b)`）⇒ 表达式位置，`/` 必为除号；无配对 `(` ⇒ 无法确定 ⇒ NormalizeError。
const CONTROL_HEADS = new Set(['if', 'while', 'for', 'switch', 'catch']);
const identBefore = (src, idx) => { const m = src.slice(0, idx).match(/[A-Za-z_$][\w$]*[ \t]*$/); return m ? m[0].trim() : ''; };

function normalize(src, { keepLineComment = false, blankStrings = true, blankTemplates = true } = {}) {
  const REGEX_AFTER = new Set(['(', '{', '}', '[', ',', ';', ':', '=', '!', '&', '|', '?', '<', '>', '+', '-', '*', '%', '~', '^']);
  const out = [];
  const n = src.length;
  let i = 0;
  let prev = undefined;   // 上一个非空白实质字符（'value' = 刚结束一个值/串，之后 `/` 当除法）
  let lastWord = '';      // 紧接 prev 的标识符词（仅当 prev 是标识符字符时有意义），用于关键字感知
  const parenStack = [];  // 真代码里的 `(` 位置（串/注释/正则/模板文本里的 `(` 走各自分支，不入栈）
  let lastCloseOpen = -2; // 最近一个 `)` 配对的 `(` 下标；-1=无配对；-2=还没见过 `)`
  // 归一到「确定是正则」：undefined(文件首) / REGEX_AFTER(运算符或开括号) / 关键字后的标识符。
  // 归一到「确定是除号」：'value'(刚结束值/串/正则/模板) / 普通标识符或数字 / ')' / ']'。
  const regexAllowed = (p, word) => {
    if (p === undefined) return true;
    if (p === 'value') return false;
    if (REGEX_AFTER.has(p)) return true;
    if (/[\w$]/.test(p)) return REGEX_KEYWORDS.has(word);
    return false;                                  // `)` 由主循环的控制流括号配对处理；`]` 从不闭合控制流括号 ⇒ 确定除号
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {                                  // 行注释
      if (keepLineComment) { while (i < n && src[i] !== '\n') { out.push(src[i]); i++; } }
      else { while (i < n && src[i] !== '\n') { out.push(' '); i++; } }
      continue;                                                    // prev 不变（注释不改表达式语境）
    }
    if (c === '/' && d === '*') {                                  // 块注释（总空白，保留换行）；未闭合 ⇒ 判红（四轮必修3）
      const cmtStart = i;
      out.push(' '); out.push(' '); i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out.push(src[i] === '\n' ? '\n' : ' '); i++; }
      if (i >= n) throw new NormalizeError('本闸无法安全解析此文件：块注释未闭合（已到文件尾）——请人工核对或简化写法', cmtStart);
      out.push(' '); out.push(' '); i += 2;
      continue;                                                    // prev 不变
    }
    if (c === '/' && prev === ')') {                               // 四轮必修3：`)` 后的 `/`——语法判定，配对异常才红
      if (lastCloseOpen < 0) {
        throw new NormalizeError('本闸无法安全解析此文件：无法确定 `)` 后的 `/` 是正则还是除号（括号配对异常）——请人工核对或简化写法', i);
      }
      if (!CONTROL_HEADS.has(identBefore(src, lastCloseOpen))) {   // 调用/值括号组 ⇒ 表达式位置 ⇒ 确定是除号
        out.push(c); i++; prev = '/'; lastWord = '';
        continue;
      }
      /* 控制流括号 ⇒ 语句位置，`/` 是正则，落入下面正则分支 */
    }
    if (c === '/' && (regexAllowed(prev, lastWord) || prev === ')')) {              // 正则字面量：原样拷贝（不让内部引号触发字符串模式）
      out.push(c); i++;
      let inClass = false;
      while (i < n) {
        const rc = src[i];
        if (rc === '\\') { out.push(rc); out.push(i + 1 < n ? src[i + 1] : ''); i += 2; continue; }
        if (rc === '[') { inClass = true; out.push(rc); i++; continue; }
        if (rc === ']') { inClass = false; out.push(rc); i++; continue; }
        if (rc === '\n') break;                                    // 未闭合（安全兵）：当普通字符处理
        if (rc === '/' && !inClass) { out.push(rc); i++; break; }
        out.push(rc); i++;
      }
      while (i < n && /[gimsuy]/.test(src[i])) { out.push(src[i]); i++; } // 标志位
      prev = 'value'; lastWord = '';
      continue;
    }
    if (c === '"' || c === "'") {                                  // 单/双引号串；未闭合 ⇒ 判红（四轮必修3）
      const strStart = i;
      out.push(c); i++;
      while (i < n && src[i] !== c) {
        if (src[i] === '\\') { out.push(blankStrings ? ' ' : '\\'); out.push(blankStrings ? ' ' : (i + 1 < n ? src[i + 1] : '')); i += 2; continue; }
        if (src[i] === '\n') { out.push('\n'); i++; continue; }
        out.push(blankStrings ? ' ' : src[i]); i++;
      }
      if (i >= n) throw new NormalizeError('本闸无法安全解析此文件：字符串未闭合（已到文件尾）——请人工核对或简化写法', strStart);
      out.push(src[i]); i++;
      prev = 'value'; lastWord = '';
      continue;
    }
    if (c === '`') {                                               // 模板字面量
      if (!blankTemplates) {                                       // 保留内容：整段原样拷（包括 ${...}），不在此判嵌套
        out.push(c); i++;
        while (i < n) { if (src[i] === '\\') { out.push(src[i]); out.push(i + 1 < n ? src[i + 1] : ''); i += 2; continue; } if (src[i] === '`') { out.push('`'); i++; break; } out.push(src[i]); i++; }
        prev = 'value'; lastWord = ''; continue;
      }
      // 空白整段，但**替换感知**：`${...}` 里的花括号被吃掉不外泄（否则 blockEnd 会提前收块）；
      //   `${...}` 内再正确跳过字符串/注释/正则；一旦碰到反引号 ⇒ 「模板套模板」⇒ 本闸无法安全判定 ⇒ 判红。
      const tplStart = i;
      out.push('`'); i++;
      let braceDepth = 0;   // >0 ⇒ 处于 ${...} 内（这段当代码处理）
      let closed = false;
      let tprev = undefined; let tword = '';
      const tparen = []; let tlastCloseOpen = -2;   // ${...} 内的括号配对（同主循环规则）
      while (i < n) {
        const tc = src[i]; const td = src[i + 1];
        if (tc === '\\') { out.push(' '); if (i + 1 < n) out.push(' '); i += 2; continue; }
        if (braceDepth === 0) {
          if (tc === '`') { out.push('`'); i++; closed = true; break; }                 // 真正的模板收尾
          if (tc === '$' && td === '{') { out.push(' '); out.push(' '); i += 2; braceDepth = 1; tprev = '{'; tword = ''; continue; }
          out.push(tc === '\n' ? '\n' : ' '); i++; continue;                            // 模板文本字符（空白化）
        }
        // —— ${...} 内部（代码）——
        if (tc === '`') {                                                              // 模板套模板 ⇒ fail-closed
          throw new NormalizeError('本闸无法安全解析此文件：模板字面量里嵌套了模板（`${ … \`…\` … }`）——请拆成变量或简化写法', tplStart);
        }
        if (tc === '{') { out.push(' '); braceDepth++; i++; tprev = '{'; tword = ''; continue; }
        if (tc === '}') { out.push(' '); braceDepth--; i++; tprev = '}'; tword = ''; continue; }
        if (tc === '/' && td === '/') { while (i < n && src[i] !== '\n') { out.push(' '); i++; } continue; }
        if (tc === '/' && td === '*') { out.push(' '); out.push(' '); i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out.push(src[i] === '\n' ? '\n' : ' '); i++; } if (i < n) { out.push(' '); out.push(' '); i += 2; } continue; }
        if (tc === '/' && tprev === ')') {                         // 四轮必修3：`${...}` 内同规则
          if (tlastCloseOpen < 0) {
            throw new NormalizeError('本闸无法安全解析此文件：无法确定模板 `${...}` 内 `)` 后的 `/` 是正则还是除号（括号配对异常）——请人工核对或简化写法', i);
          }
          if (!CONTROL_HEADS.has(identBefore(src, tlastCloseOpen))) { out.push(' '); i++; tprev = '/'; tword = ''; continue; }  // 确定除号（空白化）
        }
        if (tc === '/' && (regexAllowed(tprev, tword) || tprev === ')')) {                                // ${} 内的正则：整段空白，防内部引号/花括号扰动
          out.push(' '); i++;
          let rcls = false;
          while (i < n) {
            const rc = src[i];
            if (rc === '\\') { out.push(' '); if (i + 1 < n) out.push(' '); i += 2; continue; }
            if (rc === '[') { rcls = true; out.push(' '); i++; continue; }
            if (rc === ']') { rcls = false; out.push(' '); i++; continue; }
            if (rc === '\n') break;
            if (rc === '/' && !rcls) { out.push(' '); i++; break; }
            out.push(rc === '\n' ? '\n' : ' '); i++;
          }
          while (i < n && /[gimsuy]/.test(src[i])) { out.push(' '); i++; }
          tprev = 'value'; tword = '';
          continue;
        }
        if (tc === '"' || tc === "'") {                                               // ${} 内的字符串：整段空白
          out.push(' '); i++;
          while (i < n && src[i] !== tc) { if (src[i] === '\\') { out.push(' '); if (i + 1 < n) out.push(' '); i += 2; continue; } out.push(src[i] === '\n' ? '\n' : ' '); i++; }
          if (i < n) { out.push(' '); i++; }
          tprev = 'value'; tword = ''; continue;
        }
        out.push(tc === '\n' ? '\n' : ' ');
        if (tc === '(') tparen.push(i);
        else if (tc === ')') tlastCloseOpen = tparen.length ? tparen.pop() : -1;
        if (!/\s/.test(tc)) { tprev = tc; tword = /[\w$]/.test(tc) ? tword + tc : ''; }
        i++;
      }
      if (!closed) throw new NormalizeError('本闸无法安全解析此文件：模板字面量未闭合', tplStart);
      prev = 'value'; lastWord = '';
      continue;
    }
    out.push(c);
    if (c === '(') parenStack.push(i);
    else if (c === ')') lastCloseOpen = parenStack.length ? parenStack.pop() : -1;
    if (!/\s/.test(c)) { prev = c; lastWord = /[\w$]/.test(c) ? lastWord + c : ''; }
    i++;
  }
  return out.join('');
}

// 抓一行里的写方法字面量集合（在 cond 视图上调）。
function writeMethods(condLine) {
  const set = new Set();
  METHOD_WRITE.lastIndex = 0;
  let m;
  while ((m = METHOD_WRITE.exec(condLine))) set.add(m[1]);
  return set;
}

// ── 检查 1：每个 /api/admin 写分支块必须调审计或有标记（块级标记不再覆盖多分支）──────
// 规则（写清，供维护者判断）：
//   · 一个「写分支」= 位于某 admin 路由块内、且匹配 WRITE_BRANCH 的行。判定**逐分支**，不按块。
//   · 该分支从它自己配对的 `}`（或它是单语句 if 时即本行）之间必须含审计调用，或一行 `// audit:` 标记。
//   · 若分支写成 `return handle*(...)` 且标 `delegated — <handler>`：必须能在 http.js 找到同名函数且其体内有审计调用。
//   · 「块级 marker 不再覆盖多个分支」= 我们只认「落在某分支 span 内」的标记；块头/分支之间的孤立标记不算。
//     （整块都不写、且块内无 method 分支的块：本检查根本不会产生写分支要求，天然通过，无需块级标记。）
function checkHttpRoutes(httpJs, fail, repoRoot, warn) {
  if (!fs.existsSync(httpJs)) { fail(httpJs, 0, 'http.js 不存在'); return; }
  const src = fs.readFileSync(httpJs, 'utf8');
  // 必修2/3：先规范化出三个视图（都保留换行、行号与原文一致）：
  //   cond = 注释+模板规范化、留字符串 → method 比较 / admin 域判定（'POST'、'/api/admin' 可见）
  //   code = 注释+字符串+模板全规范化 → 花括号配对 / 审计调用 / 写信号 / 函数体
  //   cmt  = 仅规范化块注释与字符串/模板、留行注释 → marker（marker 就是行注释）
  let condLines, lines, cmtLines;
  try {
    condLines = normalize(src, { blankStrings: false, blankTemplates: true }).split('\n');
    lines     = normalize(src, { blankStrings: true,  blankTemplates: true }).split('\n');
    cmtLines  = normalize(src, { keepLineComment: true, blankStrings: true, blankTemplates: true }).split('\n');
  } catch (e) {
    // fail-closed：规范化器遇到无法安全判定的构造（嵌套模板 / 未闭合）抛错 ⇒ 点名 file:line 并红，不猜结果继续跑。
    if (e instanceof NormalizeError) { fail(httpJs, lineOf(src, e.index), e.message); return; }
    throw e;
  }

  // fail-closed（花括号）：整档归一化文本必须在任一行都不越负、收尾归零；否则说明有某种无法安全解析的构造漏了括号（如 blockEnd 提前收块）⇒ 判红，绝不带着可疑结构继续。
  {
    let depth = 0; let negLine = 0;
    for (let k = 0; k < lines.length && !negLine; k++) {
      for (const ch of braceCode(lines[k])) {
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth < 0) { negLine = k + 1; break; } }
      }
    }
    if (negLine) { fail(httpJs, negLine, '本闸无法安全解析此文件：归一化文本里花括号配平失败（出现多余的 `}` ⇒ 多半是某种无法安全解析的构造漏了括号）——请人工核对或简化写法'); return; }
    if (depth !== 0) { fail(httpJs, lines.length, `本闸无法安全解析此文件：归一化文本整体花括号不配平（收尾深度 ${depth}）——请人工核对或简化写法`); return; }
  }

  // 1) 收集所有 admin 路由块 [start,end]（路由头在 cond 视图上判，'/api/admin' 可见）。
  const adminRows = new Set();
  for (let i = 0; i < condLines.length; i++) {
    if (!isRouteHead(condLines[i])) continue;
    const end = blockEnd(lines, i);
    for (let k = i; k <= end; k++) adminRows.add(k);
  }

  // 2) 逐行找写 method 比较（`if` 或三元都算，去重），判定。
  const seen = new Set();
  for (let i = 0; i < condLines.length; i++) {
    const methods = writeMethods(condLines[i]);
    if (methods.size === 0) continue;
    if (!adminRows.has(i)) continue;                 // 只管 admin 路由里的写分支
    if (seen.has(i)) continue;
    seen.add(i);

    const isIf = /\bif\b/.test(condLines[i]);
    // 分支 span：`if` 且本行开 `{` → 配到闭合；否则（单语句 if / 非 if 三元）即本行。
    const opensBrace = isIf && braceCode(lines[i]).includes('{');
    const spanEnd = opensBrace ? blockEnd(lines, i) : i;
    const spanCode = lines.slice(i, spanEnd + 1).join('\n');    // 已规范化：注释/字符串/模板都是空白
    const spanCmt  = cmtLines.slice(i, spanEnd + 1).join('\n'); // 行注释可见，marker 落在这

    // a) 委托标记：跳函数核验 handler 体内确有审计（findFunctionBody 在 code 视图上跑，注释里的
    //    `async function handleFoo(` 已被规范化掉 → 不会被误认，必修2）。
    const dMatch = spanCmt.match(DELEGATED_MARKER);
    if (dMatch) {
      const handler = dMatch[1];
      const body = findFunctionBody(lines, handler);
      if (!body) {
        fail(httpJs, i + 1, `写分支标 \`// audit: delegated — ${handler}\` 但 http.js 里找不到 \`function ${handler}\`（委托目标不存在）`);
      } else if (!hasAuditCall(lines.slice(body[0], body[1] + 1).join('\n'))) {
        fail(httpJs, i + 1, `写分支委托到 \`function ${handler}\`，但该函数体内没有审计调用（delegated 标记不成立）`);
      }
      continue;
    }

    // b) 覆盖判定（三轮必修3）：写分支（POST/PUT/PATCH/DELETE）只接受——
    //    ① 体内有审计调用；② 同文件 `delegated — handler`（上面 a) 已核验其体内有审计）；③ 审计发生在别处模块的人工断言标记；
    //    以及“确为只读”的 `read-only — <理由>`（其零写信号由下面 2c 复核）。`// audit: none` 已从写分支移除（写方法天然变更）⇒ 命中即红。
    //    四轮必修2：hasMarker 剔除 read-only 行后再算；read-only 能否算覆盖由下面专分支按「零 DB 写信号」判据单独定。
    const nonReadOnlyCmt = spanCmt.split('\n').filter((l) => !READ_ONLY_MARKER_LOOSE.test(l)).join('\n');
    const hasMarker = AUDIT_MARKER.test(nonReadOnlyCmt);
    let covered = false;
    if (AUDIT_CALL.test(spanCode)) covered = true;             // ① 分支体内真有审计调用
    else if (/\/\/\s*audit:\s*none\b/i.test(spanCmt)) {
      fail(httpJs, i + 1, `写方法分支（第 ${i + 1} 行，POST/PUT/PATCH/DELETE）不得标 \`// audit: none\`：写方法必然变更 ⇒ 要么在体内记审计、要么 \`delegated — <handler>\`（同文件可核验）、要么确为只读改用 \`read-only — <理由>\`；\`none\` 已从本闸的写分支移除`);
      continue;
    } else if (READ_ONLY_MARKER_LOOSE.test(spanCmt)) {
      // 四轮必修2 判据（头注「read-only 降级为 warn」段与本文件报告同源）：写方法分支上的 read-only 声明**仅当**
      //   span（含其 `return handle*(` 委托体）里**零 DB 写信号**（严格集 READ_ONLY_DB_WRITE_SIGNAL）才算覆盖；
      //   出现 DB 写信号 ⇒ 它真是写分支 ⇒ read-only 不能豁免 ⇒ 红（变异②验的就是这条：删审计改 read-only 仍红）。
      //   内存/限流信号（ctx.<属性> =、recordFailure(）不拦这里，只进 2c 的 warn 文本供人核对。
      const roScanned = scanSpanWithDelegated(lines, spanCode);
      const dbWs = roScanned.match(READ_ONLY_DB_WRITE_SIGNAL);
      if (dbWs) {
        fail(httpJs, i + 1, `/api/admin 写方法分支（第 ${i + 1} 行，POST/PUT/PATCH/DELETE）缺审计：分支体（含委托体）出现 DB 写信号 ${dbWs[0].trim()} ⇒ 这是写分支，不能靠 \`read-only\` 豁免——要么体内调审计、要么标 \`delegated — <handler>\`（可核验）；\`read-only\` 只适用于非写分支（且会转 warn 请人核对）`);
        continue;   // 已点名「缺审计 + 写信号」，不再叠加下面那条泛化「无标记」消息（避免同一分支双报）
      } else {
        covered = true;   // 零 DB 写信号 ⇒ 按只读声明处理，下面 2c 会打印 warn 请人核对
      }
    } else if (hasMarker) covered = true;                       // ③别处模块人工断言 / delegated 其它写法

    if (!covered) {
      if (!isIf) {
        // 必修3：三元/非 `if` 写分支没有可核验的 span 边界 ⇒ 宁可红，不可假绿（显式提示改成 if）。
        fail(httpJs, i + 1, `写 method 比较落在非 \`if\` 语句（如三元 \`? :\`）里，本闸不支持这种写分支（无法界定其审计 span）——请改成 \`if\` 分支并在其内调审计或加 \`// audit:\` 标记`);
      } else {
        fail(httpJs, i + 1, `/api/admin 写分支（第 ${i + 1} 行）既未调用审计函数，也没有落在本分支内的 \`// audit:\` 标记（块级标记不再覆盖此分支）`);
      }
      continue;
    }

    // c) 组合写分支（同行 >=2 个方法字面量，如 `POST || PATCH`）：仅凭「有一处审计」放过会漏掉没被审计的那个方法
    //    （必修3：A||B 视为两个都要）。要求每个方法字面量各自被覆盖——除非本分支用 marker 显式声明。
    if (methods.size >= 2 && !hasMarker) {
      for (const m of methods) {
        let child = false;
        for (let j = i + 1; j <= spanEnd; j++) { if (writeMethods(condLines[j]).has(m)) { child = true; break; } }
        if (!child) {
          fail(httpJs, i + 1, `组合写分支一次放行 ${[...methods].map((x) => `'${x}'`).join(' || ')}，但方法 '${m}' 没有自己的独立写子分支单独审计/标记（本闸要求每个方法字面量各自被覆盖）——请拆成各自带审计的 \`if\` 分支，或给整条加 marker`);
          break;
        }
      }
    }
  }

  // 2b) 外部分派路由：单行 `if (<var>) return handle*(...)`（行内看不到 method，整条路由派到 http.js 内另一个 handler）。
  //     这类行不是写 method 分支，上面的逐分支检查拓不到——必须单独要求同行
  //     `// audit: delegated — <handler>`，且 <handler> 必须是 http.js 里体内含审计调用的函数（否则假 marker）。
  //     这正是 `/api/admin/users/:login/tokens → handleUserApiTokens` 的形态（必修2 的盲区）。
  const DISPATCH = /^\s*if\s*\(\s*\w+\s*\)\s*return\s+(handle\w+)\s*\(/;
  for (let i = 0; i < condLines.length; i++) {
    const dm = condLines[i].match(DISPATCH);
    if (!dm) continue;
    const handler = dm[1];
    // admin 域判定：本行或前 4 行内出现 admin 路径（matchVar 由上一行 `pathname.match(/api/admin...)` 定义）。
    let adminScoped = false;
    for (let k = Math.max(0, i - 4); k <= i; k++) {
      if (ADMIN_PATH.test(condLines[k])) { adminScoped = true; break; }
    }
    if (!adminScoped) continue;
    const m = cmtLines[i].match(DELEGATED_MARKER);
    if (!m || m[1] !== handler) {
      fail(httpJs, i + 1, `外部分派路由把整条路由交给 ${handler}，但同行缺 \`// audit: delegated — ${handler}\`（需就地声明供闸跨函数核验）`);
      continue;
    }
    const body = findFunctionBody(lines, handler);
    if (!body) fail(httpJs, i + 1, `delegated 标记指向 ${handler}，但 http.js 里找不到 \`function ${handler}\``);
    else if (!hasAuditCall(lines.slice(body[0], body[1] + 1).join('\n'))) fail(httpJs, i + 1, `delegated 标记指向 ${handler}，但该函数体内没有审计调用`);
  }

  // 2c) `read-only` 声明 ⇒ **可见 warn**（四轮必修2）：本闸不判「真只读与否」（超出静态判定能力），每条语法完备的
  //     标记都打印 `⚠ read-only 声明（需人工核对）：<file:line> <理由>`；写信号名单命中分支 span（含其
  //     `return handle*(…)` 委托体）里的信号时，只在 warn 文本追加线索，**不再决定成败**（名单必然非完备）。
  //     写方法分支不能靠 read-only 豁免（见 b) 的 fail）；缺非空理由仍是畸形标记 ⇒ 仍 fail。
  //     已知不递归进非 `handle*` 的辅助函数（如 sendJson/verifyLiveCertificate）——动态/拼接调用靠人保证。
  for (let i = 0; i < cmtLines.length; i++) {
    if (!READ_ONLY_MARKER_LOOSE.test(cmtLines[i])) continue;
    const rm = cmtLines[i].match(READ_ONLY_MARKER);
    if (!rm) {
      fail(httpJs, i + 1, '标记 `// audit: read-only` 缺非空理由（须写成 `// audit: read-only — <为什么只读>`）——fail-closed，缺理由不放行');
      continue;
    }
    // 锚到真正承载代码的行（marker 可能单独成行）：跳过规范化后为空的行（纯注释/空行）。
    let anchor = i;
    while (anchor < lines.length && lines[anchor].trim() === '') anchor++;
    if (anchor >= lines.length) continue;
    const roEnd = blockEnd(lines, anchor);
    // 追加：span 里 `return handle*(` 指向的同文件 handler 体（委托体一并扫，供 warn 线索）。
    const scanned = scanSpanWithDelegated(lines, lines.slice(anchor, roEnd + 1).join('\n'));
    const ws = scanned.match(READ_ONLY_WRITE_SIGNAL);
    const note = ws ? `（span 含写信号 ${ws[0].trim()}，请重点核对这里是否真的只读）` : '';
    warn(`read-only 声明（需人工核对）：${path.relative(repoRoot, httpJs)}:${i + 1} ${rm[1].trim()}${note}`);
  }
}

// ── 检查 2：动作名必须已登记；模板拼接动作一律拒绝 ────────────────────────────────
// 只认**带点号**的动作名形状（各命名空间通用），避免把 `{ action: 'change_password' }` 这类误当审计动作。
const PASS_DOTTED_ACTION = /action:\s*'([a-z][a-z0-9_]*\.[a-z0-9_]+)'/g;        // action: 'x.y'
const PASS_TPL_ACTION = /action:\s*`[^`]*\$\{[^`]*`/g;                           // action: `...${...}...`（任何模板动作）
const PASS_ACTIONS_CONST = /action:\s*ACTIONS\.([A-Z0-9_]+)\b/g;                 // action: ACTIONS.X
const PASS_INSERT_INLINE = /INSERT INTO audit_log[\s\S]{0,220}?VALUES\s*\(\s*[^,()]+,\s*'([a-z][a-z0-9_]*\.[a-z0-9_]+)'/g; // VALUES ($1, 'x.y', …)
const PASS_RECORD_POS = /recordAdminAudit\([^,()]*,[^,()]*,\s*'([a-z][a-z0-9_]*\.[a-z0-9_]+)'/g; // recordAdminAudit(pool, actor, 'x.y', …)
const PASS_ACTION_CONST = /(?:export\s+)?const\s+\w*ACTION\w*\s*=\s*'([a-z][a-z0-9_]*\.[a-z0-9_]+)'/g; // const AUDIT_ACTION = 'x.y'

function lineOf(text, idx) { return text.slice(0, idx).split('\n').length; }

// 扫一棵源码树，返回 { referenced:Set }；未登记动作名与模板动作通过 fail 报告。
function scanSourceForActions(srcDir, KNOWN, actionConsts, fail) {
  const referenced = new Set();
  const SRC_FILES = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (name.endsWith('.js')) SRC_FILES.push(p);
    }
  })(srcDir);

  for (const file of SRC_FILES) {
    const raw = fs.readFileSync(file, 'utf8');
    // 必修2：“在一切分析之前先规范化”——这里只剔注释（块+行），保留字符串与模板（动作名就写在字符串里、
    //   模板动作拒绝靠模板原文）。这样 `/* action:'x.y' */` 这类注释里的示例不会被当实参。
    let text;
    try {
      text = normalize(raw, { blankStrings: false, blankTemplates: false });
    } catch (e) {
      // 该模式（保留模板原文）理论上不抛；防御性兜住 NormalizeError ⇒ 转成“无法安全解析”红，不拖成崩溃。
      if (e instanceof NormalizeError) { fail(file, lineOf(raw, e.index), e.message); continue; }
      throw e;
    }
    const checkConcrete = (name, at) => {
      referenced.add(name);
      if (!KNOWN.has(name)) fail(file, lineOf(text, at), `动作名 ${name} 未在 audit-actions.js 登记`);
    };
    let m;
    PASS_DOTTED_ACTION.lastIndex = 0;
    while ((m = PASS_DOTTED_ACTION.exec(text))) checkConcrete(m[1], m.index);
    PASS_INSERT_INLINE.lastIndex = 0;
    while ((m = PASS_INSERT_INLINE.exec(text))) checkConcrete(m[1], m.index);
    PASS_RECORD_POS.lastIndex = 0;
    while ((m = PASS_RECORD_POS.exec(text))) checkConcrete(m[1], m.index);
    PASS_ACTION_CONST.lastIndex = 0;
    while ((m = PASS_ACTION_CONST.exec(text))) checkConcrete(m[1], m.index);
    PASS_ACTIONS_CONST.lastIndex = 0;
    while ((m = PASS_ACTIONS_CONST.exec(text))) {
      const constName = m[1];
      const resolved = actionConsts[constName];
      if (resolved === undefined) fail(file, lineOf(text, m.index), `ACTIONS.${constName} 不存在于 registry（写侧 import 了未登记动作）`);
      else referenced.add(resolved);
    }
    // 模板拼接动作一律拒绝（必修3）：不再按前缀放行，直接点名行号。
    PASS_TPL_ACTION.lastIndex = 0;
    while ((m = PASS_TPL_ACTION.exec(text)) && raw.includes('${')) {
      fail(file, lineOf(text, m.index), `动作实参用了模板拼接 \`${m[0]}\`：写侧不许用模板拼动作名，改用 registry 常量或显式映射表（未登记变体会静默漂）`);
    }
  }
  return { referenced };
}

// ── 主流程：可注入路径的核心 ────────────────────────────────────────────────────
export function runChecks(opts = {}) {
  const {
    httpJs = HTTP_JS,
    srcDir = SRC_DIR,
    regPath = REG_PATH,
    registry = AUDIT_ACTIONS,
    actionConsts = ACTIONS,
    repoRoot = REPO,
  } = opts;

  const errors = [];
  const warnings = [];
  const rel = (f) => path.relative(repoRoot, f) || f;
  const fail = (file, line, msg) => errors.push(`${rel(file)}:${line}: ${msg}`);
  const warn = (msg) => warnings.push(msg);

  const KNOWN = new Set(registry.map((e) => e.action));

  // 检查 0：registry 自身机械一致性。
  for (const e of registry) {
    if (!e.action || typeof e.action !== 'string') fail(regPath, 0, `动作缺 action 字段`);
    if (!['normal', 'high'].includes(e.severity)) fail(regPath, 0, `${e.action}: severity 必须是 normal|high（当前 ${JSON.stringify(e.severity)}）`);
    if (!['required', 'not_required'].includes(e.readAudit)) fail(regPath, 0, `${e.action}: readAudit 必须是 required|not_required（当前 ${JSON.stringify(e.readAudit)}）`);
    if (typeof e.labelKey !== 'string' || e.labelKey !== `audit.action.${e.action}`) fail(regPath, 0, `${e.action}: labelKey 必须等于 audit.action.<action>（当前 ${JSON.stringify(e.labelKey)}）`);
    if (!Array.isArray(e.fields)) fail(regPath, 0, `${e.action}: fields 必须是数组`);
    if (e.readAudit === 'not_required' && !(typeof e.why === 'string' && e.why.trim().length > 0)) {
      fail(regPath, 0, `${e.action}: readAudit=not_required 必须写非空 why（说明为何不需读面反记账）`);
    }
  }

  // 检查 1：admin 写分支逐块审计/标记 + 委托校验 + read-only 声明的 warn 清单。
  checkHttpRoutes(httpJs, fail, repoRoot, warn);

  // 检查 2 + 3a：源码动作名登记 + 模板动作拒绝 + required 读面记账。
  const { referenced } = scanSourceForActions(srcDir, KNOWN, actionConsts, fail);

  // 检查 3a：`required` 动作必须在代码里被写过（读面确实记了账）。
  for (const e of registry) {
    if (e.readAudit !== 'required') continue;
    if (!referenced.has(e.action)) {
      fail(regPath, 0, `${e.action}: 标 readAudit=required，但代码里没有任何写侧引用它（读面没记这笔账）`);
    }
  }

  return { errors, warnings };
}

// CLI 入口：被直接执行时用默认路径跑，并据退出码判定。
function main() {
  const { errors, warnings } = runChecks();
  // read-only 声明逐条打印（四轮必修2：降级为可见 warn，不决定成败）。
  for (const w of warnings) process.stdout.write(`⚠ ${w}\n`);
  if (errors.length > 0) {
    process.stderr.write(`审计覆盖闸：${errors.length} 项不通过\n\n`);
    for (const e of errors) process.stderr.write(`  ✗ ${e}\n`);
    process.stderr.write(`\n判据见 docs/design/admin-audit.md §6。\n`);
    process.exit(1);
  }
  process.stdout.write(`审计覆盖闸通过：${AUDIT_ACTIONS.length} 个动作已登记，/api/admin 写分支全覆盖（逐分支审计或标记 + 委托校验），required 读面均已记账。\n`);
}

// 仅在被直接执行（非 import 进测试）时运行 CLI。
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
