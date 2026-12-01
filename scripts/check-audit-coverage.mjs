#!/usr/bin/env node
// scripts/check-audit-coverage.mjs
//
// issue #986 片 C 的「审计覆盖闸」（设计 §6）。零依赖、纯静态扫描，只判**可机械判定的事实**：
//   1. 每个 `/api/admin` 下的**写分支块**（POST/PUT/PATCH/DELETE）要么调用了审计函数，要么有一行 `// audit:` 标记。
//   2. 代码里写进 `audit_log` 的**动作名**必须已在 `portal/shared/audit-actions.js` 登记（字面量与模板字面量都覆盖）。
//   3. 读面一致性：registry 里 `readAudit:'required'` 的动作必须在代码里**真的被审计过**；`not_required` 必须带非空 `why`。
//
// 它**不猜**「动作名起得好不好 / 中文对不对」——只看「块里有没有审计调用」「名字在不在清单」。
// 失败 ⇒ `process.exit(1)` 并点名 `file:line`。挂在 `package.json` 的 `test` 链上。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUDIT_ACTIONS, ACTIONS } from '../portal/shared/audit-actions.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTTP_JS = path.join(REPO, 'portal', 'src', 'http.js');
const SRC_DIR = path.join(REPO, 'portal', 'src');
const errors = [];
const fail = (file, line, msg) => errors.push(`${path.relative(REPO, file)}:${line}: ${msg}`);

// registry 视图
const REGISTRY = AUDIT_ACTIONS;
const KNOWN = new Set(REGISTRY.map((e) => e.action));

// ── 检查 0：registry 自身的机械一致性（防漂）───────────────────────────────
// 不查文案好坏，只查字段齐备、取值合法、labelKey 契约、not_required 必须带 why。
const REG_PATH = path.join(REPO, 'portal', 'shared', 'audit-actions.js');
for (const e of REGISTRY) {
  if (!e.action || typeof e.action !== 'string') fail(REG_PATH, 0, `动作缺 action 字段`);
  if (!['normal', 'high'].includes(e.severity)) fail(REG_PATH, 0, `${e.action}: severity 必须是 normal|high（当前 ${JSON.stringify(e.severity)}）`);
  if (!['required', 'not_required'].includes(e.readAudit)) fail(REG_PATH, 0, `${e.action}: readAudit 必须是 required|not_required（当前 ${JSON.stringify(e.readAudit)}）`);
  if (typeof e.labelKey !== 'string' || e.labelKey !== `audit.action.${e.action}`) fail(REG_PATH, 0, `${e.action}: labelKey 必须等于 audit.action.<action>（当前 ${JSON.stringify(e.labelKey)}）`);
  if (!Array.isArray(e.fields)) fail(REG_PATH, 0, `${e.action}: fields 必须是数组`);
  if (e.readAudit === 'not_required' && !(typeof e.why === 'string' && e.why.trim().length > 0)) {
    fail(REG_PATH, 0, `${e.action}: readAudit=not_required 必须写非空 why（说明为何不需读面反记账）`);
  }
}

// ── 检查 1：`/api/admin` 写分支块必须调审计或有 `// audit:` 标记 ─────────────
// http.js 的路由分支是缩进 2 空格的 `if (pathname …)` / `const XMatch = pathname.match(…)` + 紧随的 `if (XMatch)`。
// 一个「块」= 从路由头行起、按花括号配对到闭合。若块内含 `req.method === 'POST'|'PUT'|'PATCH'|'DELETE'` ⇒ 是写分支，
// 必须出现审计函数调用（`audit(` / `auditBestEffort(` / `record*Audit(` / `writeUserCreatedAudit(`）
// 或一行 `// audit: <非空理由>`（委托别处审计 / 本就无状态变更）。命中 0 ⇒ 失败并点名块首行号。
const ADMIN_PATH = /api\\?\/admin/;
const WRITE_METHOD = /req\.method\s*===\s*'(?:POST|PUT|PATCH|DELETE)'/;
const AUDIT_CALL = /\b(?:audit|auditBestEffort|writeUserCreatedAudit|record\w*Audit)\s*\(/;
const AUDIT_MARKER = /\/\/\s*audit:\s*\S/;   // `// audit: none — 理由` 或 `// audit: <模块> — 理由`
const isRouteHead = (l) => /^  (if|const)\b/.test(l) && ADMIN_PATH.test(l) && /pathname\s*===|pathname\.match/.test(l);

function stripLineComments(line) {
  // 去掉行内 `// …`（不处理字符串里的 //，够用：审计调用与标记都是整行/行首语义）。
  const i = line.indexOf('//');
  return i >= 0 ? line.slice(0, i) : line;
}

function checkHttpRoutes() {
  if (!fs.existsSync(HTTP_JS)) { fail(HTTP_JS, 0, 'http.js 不存在'); return; }
  const lines = fs.readFileSync(HTTP_JS, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!isRouteHead(lines[i])) continue;
    // 花括号配对定块尾
    let depth = 0, started = false, end = i;
    for (let k = i; k < lines.length; k++) {
      const code = stripLineComments(lines[k]);
      for (const ch of code) { if (ch === '{') { depth++; started = true; } else if (ch === '}') depth--; }
      if (started && depth <= 0) { end = k; break; }
    }
    const rawBlock = lines.slice(i, end + 1).join('\n');
    if (!WRITE_METHOD.test(rawBlock)) continue; // 纯读 / 只读块：本检查不管
    const codeBlock = lines.slice(i, end + 1).map(stripLineComments).join('\n');
    const hasCall = AUDIT_CALL.test(codeBlock);
    const hasMarker = AUDIT_MARKER.test(rawBlock);
    if (!hasCall && !hasMarker) {
      fail(HTTP_JS, i + 1, `/api/admin 写分支块（第 ${i + 1}–${end + 1} 行）既未调用审计函数，也没有 \`// audit: <理由>\` 标记`);
    }
  }
}

// ── 检查 2 & 3a：动作名必须已登记；required 动作必须真的被审计过 ──────────────
// 从审计调用与 `INSERT INTO audit_log` 里抽动作名。只认**带点号**的动作名（各命名空间的通用形状），
// 避免把 `{ action: 'change_password' }` 这类非审计的 `action` 键误当动作。模板字面量按「静态前缀 + `${`」判，
// 其展开值须 ⊆ registry（即 registry 里至少有一个动作以该前缀开头）。
const SRC_FILES = [];
(function walk(dir) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p);
    else if (name.endsWith('.js')) SRC_FILES.push(p);
  }
})(SRC_DIR);

const PASS_DOTTED_ACTION = /action:\s*'([a-z][a-z0-9_]*\.[a-z0-9_]+)'/g;        // action: 'x.y'
const PASS_TPL_PREFIX = /action:\s*`([a-z][a-z0-9_]*\.[a-z0-9_]*)\$\{/g;         // action: `x.y_${...}`
const PASS_ACTIONS_CONST = /action:\s*ACTIONS\.([A-Z0-9_]+)\b/g;                 // action: ACTIONS.X
const PASS_INSERT_INLINE = /INSERT INTO audit_log[\s\S]{0,220}?VALUES\s*\(\s*[^,()]+,\s*'([a-z][a-z0-9_]*\.[a-z0-9_]+)'/g; // VALUES ($1, 'x.y', …)
const PASS_RECORD_POS = /recordAdminAudit\([^,()]*,[^,()]*,\s*'([a-z][a-z0-9_]*\.[a-z0-9_]+)'/g; // recordAdminAudit(pool, actor, 'x.y', …)
const PASS_ACTION_CONST = /(?:export\s+)?const\s+\w*ACTION\w*\s*=\s*'([a-z][a-z0-9_]*\.[a-z0-9_]+)'/g; // const AUDIT_ACTION = 'x.y'

const referencedActions = new Set();   // 代码里实际写进 audit_log 的动作（供 3a）
const referencedPrefixes = new Set();  // 模板静态前缀

function lineOf(text, idx) { return text.slice(0, idx).split('\n').length; }

function scanSourceForActions() {
  for (const file of SRC_FILES) {
    const text = fs.readFileSync(file, 'utf8');
    const checkConcrete = (name, at) => {
      referencedActions.add(name);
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
      const resolved = ACTIONS[constName];
      if (resolved === undefined) fail(file, lineOf(text, m.index), `ACTIONS.${constName} 不存在于 registry（写侧 import 了未登记动作）`);
      else referencedActions.add(resolved);
    }
    PASS_TPL_PREFIX.lastIndex = 0;
    while ((m = PASS_TPL_PREFIX.exec(text))) {
      const prefix = m[1];
      referencedPrefixes.add(prefix);
      const matched = REGISTRY.some((e) => e.action.startsWith(prefix));
      if (!matched) fail(file, lineOf(text, m.index), `模板动作前缀 ${prefix}\${…} 展开后无任一已登记动作匹配（未登记）`);
    }
  }
}

// 检查 3a：`required` 动作必须在代码里被写过（读面确实记了账）。
function checkRequiredReadsAudited() {
  for (const e of REGISTRY) {
    if (e.readAudit !== 'required') continue;
    const viaTemplate = [...referencedPrefixes].some((p) => e.action.startsWith(p));
    if (!referencedActions.has(e.action) && !viaTemplate) {
      fail(REG_PATH, 0, `${e.action}: 标 readAudit=required，但代码里没有任何写侧引用它（读面没记这笔账）`);
    }
  }
}

checkHttpRoutes();
scanSourceForActions();
checkRequiredReadsAudited();

if (errors.length > 0) {
  process.stderr.write(`审计覆盖闸：${errors.length} 项不通过\n\n`);
  for (const e of errors) process.stderr.write(`  ✗ ${e}\n`);
  process.stderr.write(`\n判据见 docs/design/admin-audit.md §6。\n`);
  process.exit(1);
}
process.stdout.write(`审计覆盖闸通过：${REGISTRY.length} 个动作已登记，/api/admin 写分支全覆盖（审计或标记），required 读面均已记账。\n`);
