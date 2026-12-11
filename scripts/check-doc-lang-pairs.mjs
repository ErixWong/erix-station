#!/usr/bin/env node
// @ts-check
// 文档语言配对闸（工单 261211-03 / issue #1025，父单 #1024）。
// 为什么存在：英文权威版 + 中文镜像的规矩一旦只写在文档里，就会有人（或某个 session）把镜像删了、
//   或把英文文件改名绕过、或把顶部的语言切换行改掉。本闸只查**形状**：成对存在 + 互相点名对方。
// 口径：
//   1) 白名单在下面写死；每条 `X.md` 必须存在同目录的 `<base>.zh.md`。
//   2) 英文文件本身不存在也判红（改名绕过的症状就是「白名单里的名字没了」）。
//   3) 切换行的机器验证：英文文件正文必须出现其镜像的 basename 字面（`README.zh.md`），
//      中文文件正文必须出现英文文件的 basename 字面（`README.md`）。
//      ⚠ 这个判断是安全的：`README.md` **不是** `README.zh.md` 的子串，所以「中文文件含 README.md
//      字面」不会被它自己的文件名蒙过去。
// 输出：逐条 `RED <label>: …` + 最后一行 verdict（含计数），风格照 scripts/check-doc-portable.mjs。
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// ROOT 从脚本自身位置推（同 scripts/agents-hotlayer-budget.mjs：单测跑的是夹具里那份副本）。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 白名单：英文权威版的路径（仓库根相对）。后续层 #1027 / #1028 交付时逐份加入。
const PAIR_WHITELIST = [
  'README.md',
  'docs/README.md',
];

/** `X.md` → 同目录的 `X.zh.md` */
function zhCounterpart(rel) {
  const dir = path.posix.dirname(rel);
  const base = path.posix.basename(rel, '.md');
  const zh = `${base}.zh.md`;
  return dir === '.' || dir === '' ? zh : path.posix.join(dir, zh);
}

function read(rel) {
  const p = path.join(ROOT, rel);
  return existsSync(p) ? readFileSync(p, 'utf8') : null;
}

function main() {
  /** @type {string[]} */
  const reds = [];
  let pairs = 0;

  for (const enRel of PAIR_WHITELIST) {
    const zhRel = zhCounterpart(enRel);
    const enText = read(enRel);
    const zhText = read(zhRel);

    // 2) 英文文件必须存在（改名绕过 = 白名单里的名字消失）
    if (enText === null) {
      reds.push(`RED missing-en: ${enRel} 不存在（白名单要求它是英文权威版；改名绕过不算）`);
    }
    // 1) 中文镜像必须存在
    if (zhText === null) {
      reds.push(`RED missing-zh: ${zhRel} 不存在（${enRel} 的中文镜像，同目录同名 + .zh.md）`);
    }
    // 3) 语言切换行：两边都要点名对方（按 basename 字面查，切换行里必然出现）
    const zhBase = path.posix.basename(zhRel);
    const enBase = path.posix.basename(enRel);
    if (enText !== null && !enText.includes(zhBase)) {
      reds.push(`RED switch-en: ${enRel} 正文没有「${zhBase}」字面——顶部语言切换行缺失或写法不对`);
    }
    if (zhText !== null && !zhText.includes(enBase)) {
      reds.push(`RED switch-zh: ${zhRel} 正文没有「${enBase}」字面——顶部语言切换行缺失或写法不对`);
    }
    if (enText !== null && zhText !== null && enText.includes(zhBase) && zhText.includes(enBase)) pairs++;
  }

  const summary = `白名单 ${PAIR_WHITELIST.length} 对 / 成对且互相点名 ${pairs} 对`;
  if (reds.length > 0) {
    for (const r of reds) console.log(r);
    console.log(`check:doc-lang-pairs RED：${reds.length} 条（${summary}）`);
    console.log(`VERDICT red（${reds.length} 条）`);
    process.exit(1);
  }
  console.log(`check:doc-lang-pairs ok：${summary}`);
  console.log(`VERDICT ok（${summary}）`);
  process.exit(0);
}

main();
