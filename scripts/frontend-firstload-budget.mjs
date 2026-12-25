#!/usr/bin/env node
// @ts-check
// 首屏 gzip 预算闸（issue #1269）。机械判据，不是文本语义闸。
//
// 干什么：从工作台入口 `src/views/WorkbenchView.vue` 出发，沿 `dist/.vite/manifest.json` 的**静态
//   import 图**（只走 `imports`，**排除 `dynamicImports`**）递归、去重，收集 JS + CSS 资源，逐个
//   gzip 后求和，与一个**显式固定的预算常量**比较：
//     超预算       ⇒ 非 0 退出，并逐个打印闭包成员（gzip 降序），点名 WorkbenchView 首屏闭包；
//     进余量告警带 ⇒ 打 WARN 但退出码仍 0（绿只说明没越线，不说明还塞得下东西）；
//     manifest 缺失 ⇒ 明确报错 + 一句怎么生成，绝不静默绿。
//
// 为什么这样定预算（口径，与测量日期无关）：
//   预算是**显式目标值**，不由实测派生——派生预算会跟着首屏一起涨，等于没有预算
//   （与 scripts/agents-hotlayer-budget.mjs:68-73 同一口径）。
//   这里量的是**整个 WorkbenchView 静态闭包**（含 vue/pinia/vue-i18n/api 与 mermaid 的静态部分等），
//   **不是**单个 `WorkbenchView-*.js` chunk 的 gzip（那只有 ~52 kB，把它当全首屏预算会严重低估）。
//   #1269 把 Office/ZIP 四个预览组件（pptx-preview / xlsx / jszip / docx-preview）改成异步挂载后，
//   改后静态闭包实测见下方 GZIP_BUDGET 注释里的数字；预算 = 改后实测 + 合理余量（约 15%）。
//   抬预算必须显式改这个常量并写理由，不接受「实测变大了就自动放宽」。
//
// 口径一致性：gzip 用 `node:zlib` **默认级别**直接压 dist 里的成品文件。这与 vite 构建报告里的
//   gzip 数字可能有零点几个百分点的差（zlib 默认级别 vs vite 的压缩设置），是可接受且**稳定**的口径
//   ——闸要的是「同一脚本前后一致可比较」，不是复刻某个外部报告值。

import { readFileSync, existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DIST = path.join(ROOT, 'portal', 'frontend', 'dist');

// —— 显式固定目标值（生产口径）；只有改这个常量才抬预算，且要写理由 —— //
// 改后（Office/ZIP 异步化落地）实测 WorkbenchView 静态闭包 gzip 合计（本仓 `npx vite build --manifest`
//   后跑本脚本，zlib 默认级别口径）：约 228 kB gzip / 18 个静态资源（其中 WorkbenchView-*.js chunk
//   本身仅 ~52 kB gzip）。取 260 kB（≈ 实测 + 14% 余量）作硬预算；余量告警带 26 kB（≈ 10%）。
//   ⇒ 当前真构建落在预算下方且不在告警带（干净 VERDICT ok），留约 10% 增长空间；一旦有静态依赖
//   偷偷进首屏把闭包推到 234 kB 以上就 WARN、过 260 kB 就红。
//   ⚠ 别把这里的 260 当成单个 chunk 的预算：全首屏闭包 ≠ WorkbenchView-*.js 那 52 kB。
const GZIP_BUDGET = 260 * 1024;
// 余量告警带：实测进到「预算 − HEADROOM_WARN」以内 ⇒ WARN（绿但快满）。
const HEADROOM_WARN = 26 * 1024;

const ROOT_SRC_RE = /(^|\/)views\/WorkbenchView\.vue$/;

/** 解析 --dist / --budget（仅夹具/自检用；生产默认走固定常量与真 dist）。 */
function parseArgs(argv) {
  /** @type {{ dist: string, budget: number, warn: number }} */
  const out = { dist: DEFAULT_DIST, budget: GZIP_BUDGET, warn: HEADROOM_WARN };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dist') out.dist = path.resolve(argv[++i]);
    else if (a === '--budget') out.budget = Number(argv[++i]);
    else if (a === '--warn-band') out.warn = Number(argv[++i]);
  }
  return out;
}

function isJsOrCss(file) {
  return /\.(js|mjs|css)$/.test(file);
}

/** 沿**静态 imports**（排除 dynamicImports）递归收集去重后的 JS/CSS 资源路径（相对 dist）。 */
function collectStaticAssets(manifest, rootKey) {
  const assets = new Set();
  const seenKeys = new Set();
  const stack = [rootKey];
  while (stack.length) {
    const key = stack.pop();
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const entry = manifest[key];
    if (!entry || typeof entry !== 'object') continue;
    if (entry.file && isJsOrCss(entry.file)) assets.add(entry.file);
    for (const css of entry.css ?? []) if (isJsOrCss(css)) assets.add(css);
    // 只走 imports：动态边（dynamicImports）不进首屏静态闭包。
    for (const dep of entry.imports ?? []) stack.push(dep);
  }
  return assets;
}

function findRootKey(manifest) {
  // 先按已知 key 命中，再按 src/name 匹配（不同 vite 版本 key 前缀可能不同）。
  if (manifest['src/views/WorkbenchView.vue']) return 'src/views/WorkbenchView.vue';
  for (const [key, entry] of Object.entries(manifest)) {
    const src = entry?.src || entry?.name || '';
    if (ROOT_SRC_RE.test(key) || ROOT_SRC_RE.test(src)) return key;
  }
  return null;
}

function main() {
  const { dist, budget, warn } = parseArgs(process.argv.slice(2));
  const manifestPath = path.join(dist, '.vite', 'manifest.json');
  if (!existsSync(manifestPath)) {
    console.error(`RED  frontend-firstload: 找不到 manifest：${manifestPath}`);
    console.error('      ↳ 先生成产物：cd portal/frontend && npx vite build --manifest');
    console.error('VERDICT red');
    return 1;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const rootKey = findRootKey(manifest);
  if (!rootKey) {
    console.error('RED  frontend-firstload: manifest 里找不到 WorkbenchView 入口');
    console.error('      ↳ 确认 `npx vite build --manifest` 产出的是工作台入口');
    console.error('VERDICT red');
    return 1;
  }

  const assets = collectStaticAssets(manifest, rootKey);
  const kb = (n) => (n / 1024).toFixed(1);
  /** @type {[string, number][]} */
  const rows = [];
  /** @type {string[]} */
  const missing = [];
  let total = 0;
  for (const file of assets) {
    const abs = path.join(dist, file);
    if (!existsSync(abs)) { missing.push(file); continue; }
    const g = gzipSync(readFileSync(abs)).length;
    total += g;
    rows.push([file, g]);
  }
  rows.sort((a, b) => b[1] - a[1]);

  console.log(`首屏静态闭包（${rootKey} 的静态 imports，排除 dynamicImports）：`);
  for (const [file, g] of rows) console.log(`  ${kb(g).padStart(8)} kB gzip  ${file}`);
  console.log(`共 ${rows.length} 个资源，合计 ${kb(total)} kB gzip`);

  if (missing.length) {
    console.error(`RED  frontend-firstload: ${missing.length} 个资源在 dist 里找不到：${missing.join(', ')}`);
    console.error('VERDICT red');
    return 1;
  }
  if (total > budget) {
    console.log(
      `RED  frontend-firstload: WorkbenchView 首屏静态闭包 ${kb(total)} kB > 预算 ${kb(budget)} kB`
      + `（超 ${kb(total - budget)} kB）`,
    );
    console.log('      ↳ 首屏静态闭包变大：把重依赖改异步挂载 / 动态 import，确属首屏必需才显式抬 GZIP_BUDGET 并写理由');
    console.log('VERDICT red');
    return 1;
  }
  if (total > budget - warn) {
    console.log(`WARN frontend-firstload: 余量只剩 ${kb(budget - total)} kB（告警带 ${kb(warn)} kB）`);
    console.log('      ↳ 要往首屏加东西先减重，或显式抬预算并写理由');
  }
  console.log(`VERDICT ok（首屏静态闭包 ${kb(total)} / 预算 ${kb(budget)} kB gzip）`);
  return 0;
}

process.exit(main());
