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
// 测试钩子：核心逻辑封进 `runChecks({ httpJs, srcDir, registry, actionConsts, ... })`，返回 `{ errors }`；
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
// 一个「写 method 分支」= 一行 `if ( ... req.method === 'POST|PUT|PATCH|DELETE' ... )`（含 `XMatch && req.method===`）。
const WRITE_BRANCH = /\bif\s*\(.*req\.method\s*===\s*'(?:POST|PUT|PATCH|DELETE)'/;
// 审计调用：`audit(` / `auditBestEffort(` / `record*Audit(` / `writeUserCreatedAudit(`（`auth.audit(` 里的 `audit(` 也算）。
const AUDIT_CALL = /\b(?:audit|auditBestEffort|writeUserCreatedAudit|record\w*Audit)\s*\(/;
// 一行审计标记：`// audit: <非空理由>`。
const AUDIT_MARKER = /\/\/\s*audit:\s*\S/;
// 委托标记：`// audit: delegated — <handler>`（破折号认 — / – / -）。捕获 handler 名。
const DELEGATED_MARKER = /\/\/\s*audit:\s*delegated\s*(?:—|–|-)\s*([A-Za-z_$][\w$]*)/;
// 「写信号」：一个看起来会改状态的调用（词边界 + 动词 + `(`）。用于区分**合法**的 `// audit: none`
// （确无写操作）与**假**的 none（明明是写操作却拿 none 盖）。`retryOnboarding(` 因词边界不命中
// `onboard`（在 retry 后）→不触发；`onboardFde(` 命中 `onboard` →触发。判据写进下面 none 分支。
const MUTATION_SIGNAL = /\b(?:create|update|delete|remove|rotate|revoke|reset|enroll|provision|onboard|install|uninstall|save|publish|retire|move|disable|enable|patch|upsert|insert|add)\w*\s*\(/i;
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

// ── 检查 1：每个 /api/admin 写分支块必须调审计或有标记（块级标记不再覆盖多分支）──────
// 规则（写清，供维护者判断）：
//   · 一个「写分支」= 位于某 admin 路由块内、且匹配 WRITE_BRANCH 的行。判定**逐分支**，不按块。
//   · 该分支从它自己配对的 `}`（或它是单语句 if 时即本行）之间必须含审计调用，或一行 `// audit:` 标记。
//   · 若分支写成 `return handle*(...)` 且标 `delegated — <handler>`：必须能在 http.js 找到同名函数且其体内有审计调用。
//   · 「块级 marker 不再覆盖多个分支」= 我们只认「落在某分支 span 内」的标记；块头/分支之间的孤立标记不算。
//     （整块都不写、且块内无 method 分支的块：本检查根本不会产生写分支要求，天然通过，无需块级标记。）
function checkHttpRoutes(httpJs, fail, repoRoot) {
  if (!fs.existsSync(httpJs)) { fail(httpJs, 0, 'http.js 不存在'); return; }
  const lines = fs.readFileSync(httpJs, 'utf8').split('\n');

  // 1) 收集所有 admin 路由块 [start,end]，标出哪些行「属于某 admin 块」。
  const adminRows = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (!isRouteHead(lines[i])) continue;
    const end = blockEnd(lines, i);
    for (let k = i; k <= end; k++) adminRows.add(k);
  }

  // 2) 逐行找写分支（去重），判定。
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (!WRITE_BRANCH.test(lines[i])) continue;
    if (!adminRows.has(i)) continue;                 // 只管 admin 路由里的写分支
    if (seen.has(i)) continue;
    seen.add(i);

    // 分支 span：本行开 `{` → 配到闭合；否则单语句 if（如 `if (m && req.method==='POST') return h(...)`）即本行。
    const opensBrace = braceCode(lines[i]).includes('{');
    const spanEnd = opensBrace ? blockEnd(lines, i) : i;
    const spanLines = lines.slice(i, spanEnd + 1);
    const spanCode = spanLines.map(stripLineComments).join('\n');
    const spanRaw = spanLines.join('\n');

    if (AUDIT_CALL.test(spanCode)) continue;         // 有审计调用 ⇒ OK

    const dMatch = spanRaw.match(DELEGATED_MARKER);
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

    if (AUDIT_MARKER.test(spanRaw)) {
      // 区分合法标记与假标记：`// audit: none`（声称无状态变更）只在分支内**确实没写信号**时成立；
      //   否则写侧用 none 盖住真实写操作 = 免死金牌，报错。其它非 none 标记（如 `委托 — 模块.fn 记 x.y`）
      //   视为人工断言（审计发生在另一个模块的 SQL CTE 里等），闸不跨文件核验，接受。
      if (/\/\/\s*audit:\s*none\b/i.test(spanRaw)) {
        const mut = spanCode.match(MUTATION_SIGNAL);
        if (mut) {
          fail(httpJs, i + 1, `本分支标 \`// audit: none\` 却含状态写操作（\`${mut[0].trim()}\`）：none 只允许用于确无写操作的分支——写侧要么记审计、要么委托到会记账的 handler`);
        }
      }
      continue;
    }

    fail(httpJs, i + 1, `/api/admin 写分支（第 ${i + 1} 行）既未调用审计函数，也没有落在本分支内的 \`// audit:\` 标记（块级标记不再覆盖此分支）`);
  }

  // 2b) 外部分派路由：单行 `if (<var>) return handle*(...)`（行内看不到 method，整条路由派到 http.js 内另一个 handler）。
  //     这类行不是写 method 分支，上面的逐分支检查拓不到——必须单独要求同行
  //     `// audit: delegated — <handler>`，且 <handler> 必须是 http.js 里体内含审计调用的函数（否则假 marker）。
  //     这正是 `/api/admin/users/:login/tokens → handleUserApiTokens` 的形态（必修2 的盲区）。
  const DISPATCH = /^\s*if\s*\(\s*\w+\s*\)\s*return\s+(handle\w+)\s*\(/;
  for (let i = 0; i < lines.length; i++) {
    const dm = lines[i].match(DISPATCH);
    if (!dm) continue;
    const handler = dm[1];
    // admin 域判定：本行或前 4 行内出现 admin 路径（matchVar 由上一行 `pathname.match(/api/admin...)` 定义）。
    let adminScoped = false;
    for (let k = Math.max(0, i - 4); k <= i; k++) {
      if (ADMIN_PATH.test(lines[k])) { adminScoped = true; break; }
    }
    if (!adminScoped) continue;
    const m = lines[i].match(DELEGATED_MARKER);
    if (!m || m[1] !== handler) {
      fail(httpJs, i + 1, `外部分派路由把整条路由交给 ${handler}，但同行缺 \`// audit: delegated — ${handler}\`（需就地声明供闸跨函数核验）`);
      continue;
    }
    const body = findFunctionBody(lines, handler);
    if (!body) fail(httpJs, i + 1, `delegated 标记指向 ${handler}，但 http.js 里找不到 \`function ${handler}\``);
    else if (!hasAuditCall(lines.slice(body[0], body[1] + 1).join('\n'))) fail(httpJs, i + 1, `delegated 标记指向 ${handler}，但该函数体内没有审计调用`);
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
    // 注释里也可能出现 `action: 'x.y'` 或模板形态的示例文本；扫描时**先逐行剔行注释**，避免把注释当实参。
    const text = raw.split('\n').map(stripLineComments).join('\n');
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
  const rel = (f) => path.relative(repoRoot, f) || f;
  const fail = (file, line, msg) => errors.push(`${rel(file)}:${line}: ${msg}`);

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

  // 检查 1：admin 写分支逐块审计/标记 + 委托校验。
  checkHttpRoutes(httpJs, fail, repoRoot);

  // 检查 2 + 3a：源码动作名登记 + 模板动作拒绝 + required 读面记账。
  const { referenced } = scanSourceForActions(srcDir, KNOWN, actionConsts, fail);

  // 检查 3a：`required` 动作必须在代码里被写过（读面确实记了账）。
  for (const e of registry) {
    if (e.readAudit !== 'required') continue;
    if (!referenced.has(e.action)) {
      fail(regPath, 0, `${e.action}: 标 readAudit=required，但代码里没有任何写侧引用它（读面没记这笔账）`);
    }
  }

  return { errors };
}

// CLI 入口：被直接执行时用默认路径跑，并据退出码判定。
function main() {
  const { errors } = runChecks();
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
