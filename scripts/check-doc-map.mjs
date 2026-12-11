#!/usr/bin/env node
// @ts-check
// 文档地图登记闸（工单 261211-03 / issue #1025，父单 #1024）。
// 为什么存在：仓库里长出一份没进 `docs/README.md` 的 md = 少一个入口，读者只能靠 grep 找它。
// ⚠ 上一轮审计的坑：把「basename 出现在地图文本里」当登记口径——地图里有 `../README.md` 这种链接，
//   于是所有 `*/README.md` 全被放过。本闸因此只认**窄口径**（见下三条登记形态），basename 只在
//   「全仓唯一」时才当兜底。
// 口径（只查形状，不审语义——内容对不对是人的事）：
//   1) tracked `*.md`（豁免 `docs/README.md` 自身）必须被地图登记，登记形态：
//      (a) markdown 链接目标（相对 `docs/` 解析，忽略协议与 `#锚点`）；
//      (b) 反引号内的 `*.md` 字面（同时按仓库根与按 `docs/` 两种基准解析）；
//      (c) 反引号内的 `某目录/` 字面 ⇒ 展开成 `<目录>/README.md`（同上两种基准）。
//   2) 兜底：仅当 basename 在全仓 tracked `*.md` 中**唯一**时，才允许「地图正文出现该 basename」。
//   3) 附加：仓库根 `README.md` 不许引用「地图表格里状态列含 📌 的行」指向的 md——
//      把某日快照当门面依据就是漂移（快照的值是当时的值）。
// 输出：逐条点名（`RED <label>: …`）+ 最后一行 verdict（含计数），风格照 scripts/check-doc-portable.mjs。
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// ROOT 从**脚本自身位置**推（参照 scripts/agents-hotlayer-budget.mjs）：单测把本文件复制进夹具的
// scripts/ 目录后，ROOT 就指向夹具——跑仓库那份再改 cwd 是没用的。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAP_REL = 'docs/README.md';
const ROOT_README_REL = 'README.md';
const SNAPSHOT_MARK = '📌';

/** tracked 文件清单（git ls-files，模式交给自己 git 展开） */
function gitLsFiles(patterns) {
  const out = execFileSync('git', ['ls-files', '--', ...patterns], { cwd: ROOT, encoding: 'utf8' });
  return out.split('\n').filter((l) => l !== '');
}

/**
 * 把一个引用目标解析成**仓库根相对**路径；不可用（协议链接、纯锚点、空）返回 null。
 * @param {string} fromDir 基准目录（'' = 仓库根，'docs' = 地图所在目录）
 */
function resolveRef(fromDir, raw) {
  const target = raw.trim().replace(/^</, '').replace(/>$/, '').split('#')[0].trim();
  if (target === '') return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target) || target.startsWith('mailto:')) return null;
  const rel = path.posix.normalize(path.posix.join(fromDir, target));
  return rel === '' || rel === '.' ? null : rel;
}

/**
 * 反引号字面量里的两类形状：`x/y.md`（登记为 md）与 `某目录/`（展开成该目录的 README.md）。
 * 取第一个 token（`\`docs/env.md §3\`` 这种带尾注的写法要能认），并去掉 `#锚点`。
 * @returns {string[]} 原样字面（未解析）
 */
function mdLiterals(text) {
  /** @type {string[]} */
  const out = [];
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const first = m[1].trim().split(/[\s,;()]/)[0];
    const base = first.split('#')[0];
    if (base.endsWith('.md')) out.push(base);
    else if (base.endsWith('/')) out.push(`${base}README.md`);
  }
  return out;
}

/** markdown 链接目标（不认引用式链接：地图里没用那种写法） */
function linkTargets(text) {
  /** @type {string[]} */
  const out = [];
  for (const m of text.matchAll(/\[[^\]]*\]\(\s*([^)\s]+?)\s*\)/g)) out.push(m[1]);
  return out;
}

/** 登记集合：仓库根相对路径 */
function registeredSet(mapText) {
  /** @type {Set<string>} */
  const set = new Set();
  for (const t of linkTargets(mapText)) {
    const rel = resolveRef('docs', t);
    if (rel) set.add(rel);
  }
  for (const lit of mdLiterals(mapText)) {
    for (const from of ['', 'docs']) {
      const rel = resolveRef(from, lit);
      if (rel) set.add(rel);
    }
  }
  return set;
}

/** 状态列含 📌 的表格行所指向的 md（只看**文档列**：内容列提到的别的文件不是「这行讲的文档」）。
 *  按 basename 去重：同一行常常既写反引号字面又写链接（如 `snap-2026-01-01.md`](ops/snap-…)），
 *  两种基准解析会得到多个路径，但它们是**同一份文档**——不去重会把一处引用报成两条红。 */
function snapshotTargets(mapText) {
  /** @type {Map<string, string>} basename → 仓库根相对路径（先到的赢：链接比字面量更准，故先扫链接） */
  const byBase = new Map();
  for (const line of mapText.split('\n')) {
    const row = line.trim();
    if (!row.startsWith('|')) continue;
    const cells = row.split('|');
    const status = cells[cells.length - 2] ?? '';
    if (!status.includes(SNAPSHOT_MARK)) continue;
    const docCell = cells[1] ?? '';
    for (const t of [...linkTargets(docCell), ...mdLiterals(docCell)]) {
      const rel = resolveRef('docs', t);
      if (!rel) continue;
      const base = path.posix.basename(rel);
      if (!byBase.has(base)) byBase.set(base, rel);
    }
  }
  return byBase;
}

function main() {
  /** @type {string[]} */
  const reds = [];

  let tracked = [];
  try {
    tracked = gitLsFiles(['*.md']).sort();
  } catch (e) {
    reds.push(`RED git-unavailable: \`git ls-files\` 跑不动（${e instanceof Error ? e.message.split('\n')[0] : e}）——闸需要 git 跟踪清单`);
    for (const r of reds) console.log(r);
    console.log('VERDICT red（1 条）');
    process.exit(1);
  }

  const mapPath = path.join(ROOT, MAP_REL);
  if (!existsSync(mapPath)) {
    reds.push(`RED missing-map: ${MAP_REL} 不存在——没有地图就谈不上登记`);
    for (const r of reds) console.log(r);
    console.log(`VERDICT red（${reds.length} 条）`);
    process.exit(1);
  }
  const mapText = readFileSync(mapPath, 'utf8');
  const registered = registeredSet(mapText);

  // 兜底用的 basename 唯一性（全仓 tracked *.md）
  /** @type {Map<string, number>} */
  const baseCount = new Map();
  for (const rel of tracked) {
    const b = path.posix.basename(rel);
    baseCount.set(b, (baseCount.get(b) ?? 0) + 1);
  }

  let hits = 0;
  for (const rel of tracked) {
    if (rel === MAP_REL) continue; // 地图自己不登记自己
    if (registered.has(rel)) { hits++; continue; }
    const base = path.posix.basename(rel);
    if ((baseCount.get(base) ?? 0) === 1 && mapText.includes(base)) { hits++; continue; }
    reds.push(`RED not-registered: ${rel} —— 未被 ${MAP_REL} 登记（链接 / 反引号 md 字面 / \`目录/\` 展开 都没命中；basename 兜底也不成立：全仓同名的 md 有 ${baseCount.get(base) ?? 0} 份）`);
  }

  // 附加检查：门面的 README.md 不许引用快照行指向的文档
  const snapshots = snapshotTargets(mapText);
  const readmePath = path.join(ROOT, ROOT_README_REL);
  let cited = 0;
  if (snapshots.size > 0 && existsSync(readmePath)) {
    const lines = readFileSync(readmePath, 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const [base, target] of snapshots) {
        if (line.includes(base)) {
          cited++;
          reds.push(`RED root-readme-cites-snapshot: ${ROOT_README_REL}:${i + 1} 引用了 ${target}（地图里它的状态列含 ${SNAPSHOT_MARK} = 某日快照）——门面要写指针，不要引快照当依据`);
        }
      }
    });
  }

  const summary = `tracked *.md ${tracked.length} 份 / 地图登记路径 ${registered.size} 条 / 命中 ${hits} 份 / 快照引用 ${cited} 处`;
  if (reds.length > 0) {
    for (const r of reds) console.log(r);
    console.log(`check:doc-map RED：${reds.length} 条（${summary}）`);
    console.log(`VERDICT red（${reds.length} 条）`);
    process.exit(1);
  }
  console.log(`check:doc-map ok：${summary}`);
  console.log(`VERDICT ok（${summary}）`);
  process.exit(0);
}

main();
