#!/usr/bin/env node
// @ts-check
// 文档语言配对闸（工单 261211-03 / issue #1025，父单 #1024）。
// 为什么存在：英文权威版 + 中文镜像的规矩一旦只写在文档里，就会有人（或某个 session）把镜像删了、
//   或把英文文件改名绕过、或把顶部的语言切换行改掉。本闸只查**形状**：成对存在 + 互相点名对方。
// 口径：
//   1) 白名单在下面写死；每条 `X.md` 必须存在同目录的 `<base>.zh.md`。
//   2) 英文文件本身不存在也判红（改名绕过的症状就是「白名单里的名字没了」）。
//   3) 切换行的机器验证：对方文件的 basename 字面必须出现在**顶部区**（第一个二级标题之前）。
//      ⚠ 不收紧到顶部区就丠乎实：门面 README 的目录表里本来就写着 `README.zh.md`，中文侧正文也会
//      自然地提到 `README.md` ⇒ 全文 `includes` 会把「顶部切换行被删了」报成绿（#1032 评审指出）。
//      ⚠ 这个判断仍是安全的：`README.md` **不是** `README.zh.md` 的子串，所以中文侧不会被它自己的
//      文件名蒙过去。
// 输出：逐条 `RED <label>: …` + 最后一行 verdict（含计数），风格照 scripts/check-doc-portable.mjs。
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// ROOT 从脚本自身位置推（同 scripts/agents-hotlayer-budget.mjs：单测跑的是夹具里那份副本）。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 白名单：英文权威版的路径（仓库根相对）。后续层 #1027 / #1028 交付时逐份加入（#1026 已加入 AGENTS.md）。
const PAIR_WHITELIST = [
  'README.md',
  'docs/README.md',
  'AGENTS.md',
  'docs/deploy/edge-routing.md',
  'docs/deploy/new-site-bringup.md',
  'docs/design/principles.md',
  'docs/ops/ci-release.md',
  'docs/ops/ledger-brick-inspection.md',
  'docs/ops/db-idle-load.md',
  'docs/ops/system-metrics.md',
  'docs/env.md',
  'docs/data/model.md',
  'docs/design/runner-integration.md',
  'docs/design/fde-platform.md',
  'docs/design/deploy-contract.md',
  'docs/design/topology.md',
  'docs/design/user-space.md',
  'deploy/README.md',
  'runner/README.md',
  'portal/README.md',
  'docs/assets/admin-console/README.md',
  'docs/design/event-platform/README.md',
  'deploy/migrations/README.md',
  'docs/api/portal.md',
  'docs/design/mcp-integration.md',
  'docs/design/mcp-platform.md',
  'docs/design/coach.md',
  'docs/design/admin-audit.md',
  'docs/design/conversation-state.md',
  'docs/design/subagent-sessions.md',
  'docs/design/event-platform/04-scenarios.md',
  'docs/design/event-platform/05-first-macros.md',
  'docs/design/event-platform/06-execution-and-recovery.md',
  'docs/design/event-platform/07-surfaces-and-panel.md',
  'docs/design/event-platform/08-watch-and-review.md',
  'docs/design/event-platform/09-observability.md',
  'docs/design/event-platform/10-implementation-contract.md',
  'docs/design/event-platform/01-decision-and-feasibility.md',
  'docs/design/event-platform/02-event-model-and-verdict.md',
  'docs/design/event-platform/03-macro-model-and-catalog.md',
  'docs/testing.md',
  'docs/ops/transcript-ledger-inspection.md',
  'docs/design/capability-market.md',
  'docs/design/skill-authoring.md',
  'docs/design/llm-gateway/new-api-api-analysis.md',
  'docs/design/directory-as-project.md',
  'docs/design/application-shelf.md',
  'docs/design/checklist-gate.md',
  'docs/design/agent-api.md',
  'docs/design/visual-standards.md',
  'docs/design/llm-gateway/llm-gateway-selection.md',
  'docs/design/skill-snapshot.md',
  'docs/design/toolcall-args-truncation.md',
  'docs/guides/fde-user-environment.md',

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

/** 顶部区 = 第一个二级标题之前的正文。语言切换行必须在这里，正文里顺带提到对方不算。 */
function headRegion(text) {
  const head = [];
  for (const line of text.split('\n')) {
    if (/^##\s/.test(line)) break;
    head.push(line);
  }
  return head.join('\n');
}

function fail(msg) {
  console.error(`check:doc-lang-pairs 参数错误：${msg}`);
  process.exit(2);
}

/**
 * 解析 `--whitelist <path>`（也接受 `--whitelist=<path>`）：读一个 JSON 字符串数组作为白名单覆盖。
 * 只供夹具/自检注入用；缺省（无参数）仍走脚本里写死的 PAIR_WHITELIST。非法参数一律 exit 2。
 */
function resolveWhitelist() {
  const argv = process.argv.slice(2);
  let wlPath = null;
  let seen = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--whitelist') {
      if (seen) fail('--whitelist 只能给一次（重复给不静默取最后一个）');
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('-')) fail('--whitelist 需要一个路径参数');
      wlPath = v;
      seen = true;
      i++;
    } else if (a.startsWith('--whitelist=')) {
      if (seen) fail('--whitelist 只能给一次（重复给不静默取最后一个）');
      wlPath = a.slice('--whitelist='.length);
      if (wlPath === '') fail('--whitelist 需要一个路径参数');
      seen = true;
    } else {
      fail(`未知参数：${a}`);
    }
  }
  if (wlPath === null) return PAIR_WHITELIST;
  const abs = path.resolve(wlPath);
  if (!existsSync(abs)) fail(`--whitelist 文件不存在：${abs}`);
  let raw;
  try {
    raw = readFileSync(abs, 'utf8');
  } catch (e) {
    fail(`--whitelist 读取文件失败：${(e && e.message) || String(e)}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    fail(`--whitelist JSON 解析失败：${(e && e.message) || String(e)}`);
  }
  if (!Array.isArray(data) || data.some((x) => typeof x !== 'string')) {
    fail('--whitelist 文件必须是一个 JSON 字符串数组');
  }
  if (data.length === 0) {
    fail('--whitelist 不能是空白名单（空数组会 0/0 假绿）');
  }
  return data;
}

function main() {
  const whitelist = resolveWhitelist();
  /** @type {string[]} */
  const reds = [];
  let pairs = 0;

  for (const enRel of whitelist) {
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
    // 3) 语言切换行：两边都要在**顶部区**点名对方（#1032 评审：全文 includes 不承重）
    const zhBase = path.posix.basename(zhRel);
    const enBase = path.posix.basename(enRel);
    const enHead = enText === null ? '' : headRegion(enText);
    const zhHead = zhText === null ? '' : headRegion(zhText);
    if (enText !== null && !enHead.includes(zhBase)) {
      reds.push(`RED switch-en: ${enRel} 顶部区（第一个 ## 之前）没有「${zhBase}」字面——顶部语言切换行缺失或位置不对`);
    }
    if (zhText !== null && !zhHead.includes(enBase)) {
      reds.push(`RED switch-zh: ${zhRel} 顶部区（第一个 ## 之前）没有「${enBase}」字面——顶部语言切换行缺失或位置不对`);
    }
    if (enText !== null && zhText !== null && enHead.includes(zhBase) && zhHead.includes(enBase)) pairs++;
  }

  const summary = `白名单 ${whitelist.length} 对 / 成对且互相点名 ${pairs} 对`;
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
