#!/usr/bin/env node
// @ts-check
// 文档日期形状闸（工单 261214-11 / 用户裁决逐字：「为什么要带日期？如果是临时性的，删掉。
// 如果是永久性的，进文档体系。带日期的必须存在于 issue 及回复，不能存在于文档库。」）。
//
// 为什么存在：这条裁决一旦只写在文档里，下一份 `handoff-<日期>.md` 就又长进 `docs/` 了。
//   「文件名/H1 里有没有日期形态」是**可机械判定的事实**，所以它有资格当闸（同 check-doc-map 只查形状）。
// 口径（只查形状，不审语义——「该留该删」是人的事，见下面 EXEMPT 必须是显式清单）：
//   1) 扫描面 = `git ls-files` 里的**全部 `*.md`**（tracked ⇒ 天然不含 `node_modules`、不含冷层：
//      冷层与过程留痕（`.erix-runs/`、`tasks/`、`.work-orders/`）本就不入库）。
//   2) 判定对象只有两处：**文件名（basename）** 与 **H1 标题行**（`^# `）。正文里的日期是**事实**，
//      不算违规（「取证日 2026-10-24」这种要留得下来）。
//   3) 命中形状（逐条点名 + 命中片段 + 口径名）：`20YY-MM-DD`、`20YY-MM`、`20YYMMDD`、`-YYYY-`/`_YYYY_` 孤立年。
//   4) 例外必须是**显式清单**（EXEMPT：逐条写路径 + 理由），**不许写正则兜底放行**——
//      兜底等于没有闸。例外条目指向的文件现在没命中，只是提示销号，不判红（清单是账，不是筛子）。
// 输出：逐条 `RED <label>: …` + 最后一行 verdict（含扫描数 / 命中数 / 例外数），风格照 scripts/check-doc-lang-pairs.mjs。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// ROOT 从脚本自身位置推（同 scripts/check-doc-lang-pairs.mjs：单测跑的是夹具里那份副本）。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 显式例外清单：逐条 `{ path, reason }`，路径 = 仓库根相对的精确路径（**全等**，不是前缀、不是正则）。 */
const EXEMPT = [
  // 例：{ path: 'docs/ops/example-2026-01-01.md', reason: '为什么必须留在文档库里（谁裁决的）' },
];

/** 日期形状口径：名字进报告，便于「为什么这条红」一眼可查。range 用于去重叠（同一段只报最长那条）。 */
const SHAPES = [
  { name: 'iso-date(20YY-MM-DD)', re: /\b20\d{2}-\d{2}-\d{2}\b/g },
  { name: 'compact-date(20YYMMDD)', re: /\b20\d{6}\b/g },
  { name: 'year-month(20YY-MM)', re: /\b20\d{2}-\d{2}\b/g },
  { name: 'lone-year(-YYYY-)', re: /(?:^|[-_ ])20\d{2}(?:[-_ ]|$)/g },
];

/** 一个字符串里的全部命中（重叠的只留最长口径，避免同一串刷三条）。 */
function hits(text) {
  /** @type {{match:string,shape:string,start:number,end:number}[]} */
  const found = [];
  for (const { name, re } of SHAPES) {
    for (const m of text.matchAll(re)) {
      found.push({ match: m[0], shape: name, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
    }
  }
  // 先按长度降序 greedily 取不重叠命中 ⇒ 同一段里「长的口径赢」（否则 `-2026-` 会把 `2026-09-16` 遮成半截）。
  found.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const kept = [];
  for (const h of found) {
    if (kept.some((k) => h.start < k.end && k.start < h.end)) continue;
    kept.push(h);
  }
  kept.sort((a, b) => a.start - b.start);
  return kept;
}

function gitLsFiles(patterns) {
  try {
    return execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-z', '--', ...patterns], {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 8 << 20,
    }).split('\0').filter(Boolean);
  } catch (/** @type {any} */ e) {
    console.error(`git ls-files 跑不动（本闸口径依赖 git）：${e && e.message ? e.message : e}`);
    process.exit(2);
  }
}

/** 文件的 H1 行号（1 起）；没有 H1 返回 0。 */
function h1Line(text) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) if (/^#\s/.test(lines[i])) return i + 1;
  return 0;
}

function main() {
  const exemptPaths = new Map(EXEMPT.map((e) => [e.path, e.reason]));
  /** @type {string[]} */
  const reds = [];
  const exemptHit = new Set();
  const files = gitLsFiles(['*.md']);
  let datedHits = 0;

  for (const rel of files) {
    let text;
    try {
      text = readFileSync(path.join(ROOT, rel), 'utf8');
    } catch {
      // tracked 但读不到：不猜它干净。缺文件本身另有闸管，这里只堵「读失败被当成没命中」这个洞。
      reds.push(`RED unreadable: ${rel} —— tracked 文件读不出来，无法证明它不带日期`);
      continue;
    }
    /** @type {{where:string, hit:{match:string,shape:string}}[]} */
    const found = [];
    for (const hit of hits(path.posix.basename(rel))) found.push({ where: '文件名', hit });
    // 目录名也查：日期藏在父目录（`docs/2026-12-14/handoff.md`）同样是「文档库里有带日期页」。
    const dirs = path.posix.dirname(rel).split('/').filter((seg) => seg && seg !== '.');
    for (const seg of dirs) {
      for (const hit of hits(seg)) found.push({ where: `目录:${seg}`, hit });
    }
    const h1 = h1Line(text);
    if (h1 > 0) {
      const title = text.split('\n')[h1 - 1];
      for (const hit of hits(title)) found.push({ where: `H1:${h1}`, hit });
    }
    if (found.length === 0) continue;
    if (exemptPaths.has(rel)) {
      exemptHit.add(rel);
      continue;
    }
    datedHits += found.length;
    for (const { where, hit } of found) {
      reds.push(
        `RED dated-form: ${rel} ${where} 命中「${hit.match.trim()}」（口径 ${hit.shape}）` +
          `——带日期的东西属于 issue 及回复，不属于文档库：临时就删（全文进 issue/回复），永久就改名去掉日期`,
      );
    }
  }

  const staleExempt = EXEMPT.filter((e) => !exemptHit.has(e.path));
  const summary =
    `扫描 ${files.length} 个 md（tracked，不含 node_modules 与冷层）/ ` +
    `带日期页 ${datedHits} 条命中 / 显式例外 ${EXEMPT.length} 条（本次放行 ${exemptHit.size} 条）`;

  for (const r of reds) console.log(r);
  for (const e of staleExempt) {
    console.log(`NOTE exempt-stale: ${e.path} 现在没命中日期形状（理由：${e.reason}）⇒ 清单里可以销号`);
  }
  if (reds.length > 0) {
    console.log(`check:doc-dates RED：${reds.length} 条（${summary}）`);
    console.log(`VERDICT red（带日期页 ${datedHits}）`);
    process.exit(1);
  }
  console.log(`check:doc-dates ok：${summary}`);
  console.log(`VERDICT ok（带日期页 0）`);
  process.exit(0);
}

main();
