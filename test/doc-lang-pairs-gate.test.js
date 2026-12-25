// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 语言配对闸的**检测逻辑**覆盖（工单 261211-03 / 261225-10 / issue #1025）。
// 本文件只测「闸会不会空转」（anti-vacuity）：把闸改成永远 ok 时，下面某条必须红。
// ⚠ 真仓库白名单本身是否全绿**不在这里测**——`npm test` 已经直接跑 `node scripts/check-doc-lang-pairs.mjs`
//   （见根 package.json 的 test 脚本），那一条就覆盖了真仓库最终树。本文件不再重复跑真仓库、也不再手抄生产白名单：
//   夹具改用一份**合成白名单**通过脚本的 `--whitelist <path>` 注入，与生产白名单彻底解耦（生产加一条这里不用动）。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'check-doc-lang-pairs.mjs');

// 合成白名单：两条，够覆盖「成对完好」与三种红（缺镜像 / 缺英文 / 顶部切换行缺失）。
// 与生产 PAIR_WHITELIST 无关——生产加条目这里不用跟着改。
const SYNTHETIC = ['guide.md', 'docs/nested/guide.md'];

/** 完整绿的一套：合成白名单里每一份英文权威版 + 同目录中文镜像，顶部都有互相点名的切换行。 */
const GREEN_FIXTURE = {
  'guide.md': '# Guide (EN)\n\n> **Language:** English · [简体中文](guide.zh.md)\n\nBody.\n',
  'guide.zh.md': '# 指南（中文）\n\n> **语言：** [English](guide.md) · 简体中文\n\n正文。\n',
  'docs/nested/guide.md': '# Nested Guide (EN)\n\n> **Language:** English · [简体中文](guide.zh.md)\n\nBody.\n',
  'docs/nested/guide.zh.md': '# 嵌套指南（中文）\n\n> **语言：** [English](guide.md) · 简体中文\n\n正文。\n',
};

/**
 * 在**夹具**里跑一次闸：写入文档 + 合成白名单 json，拷脚本副本，带 `--whitelist` 执行，留住 rc 与输出。
 * ⚠ 必须跑夹具里那份副本：脚本的 ROOT 从它自己的文件位置推，跑仓库那份再改 cwd 也没用。
 * @param {import('node:test').TestContext} t
 * @param {{ files: Record<string, string>, whitelist: string[] }} spec
 */
function runFixture(t, spec) {
  const dir = mkdtempSync(path.join(tmpdir(), 'langpairs-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  const cli = path.join(dir, 'scripts', 'check-doc-lang-pairs.mjs');
  copyFileSync(CLI, cli);
  for (const [rel, body] of Object.entries(spec.files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  const wl = path.join(dir, '__whitelist__.json');
  writeFileSync(wl, JSON.stringify(spec.whitelist));
  try {
    const out = execFileSync(process.execPath, [cli, '--whitelist', wl], { cwd: dir, encoding: 'utf8' });
    return { rc: 0, out };
  } catch (/** @type {any} */ e) {
    return { rc: e.status ?? 1, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

test('夹具绿例：合成白名单两份都成对且互相点名 ⇒ exit 0 + VERDICT ok', (t) => {
  assert.equal(SYNTHETIC.length, 2, '夹具白名单固定 2 条（计数断言以此为准）');
  const r = runFixture(t, { files: GREEN_FIXTURE, whitelist: SYNTHETIC });
  assert.equal(r.rc, 0, `该绿却红：\n${r.out}`);
  assert.match(r.out, new RegExp(`VERDICT ok（白名单 ${SYNTHETIC.length} 对 / 成对且互相点名 ${SYNTHETIC.length} 对）`));
});

test('红例 1：中文镜像缺失必须点名 missing-zh', (t) => {
  const { 'docs/nested/guide.zh.md': _drop, ...rest } = GREEN_FIXTURE;
  const r = runFixture(t, { files: rest, whitelist: SYNTHETIC });
  assert.equal(r.rc, 1, `镜像缺失却 exit 0：\n${r.out}`);
  assert.match(r.out, /^RED missing-zh: docs\/nested\/guide\.zh\.md 不存在/m);
  assert.equal((r.out.match(/^RED /gm) || []).length, 1, `缺中文应只点 1 条 RED：\n${r.out}`);
});

test('红例 2：白名单里的英文名被删（改名绕过）必须点名 missing-en', (t) => {
  const { 'guide.md': _drop, ...rest } = GREEN_FIXTURE;
  const r = runFixture(t, { files: rest, whitelist: SYNTHETIC });
  assert.equal(r.rc, 1, `改名绕过却 exit 0：\n${r.out}`);
  assert.match(r.out, /^RED missing-en: guide\.md 不存在/m);
});

test('红例 3：英文侧顶部语言切换行缺失必须点名 switch-en', (t) => {
  const r = runFixture(t, {
    files: { ...GREEN_FIXTURE, 'guide.md': '# Guide (EN)\n\nBody only, switch line deleted.\n' },
    whitelist: SYNTHETIC,
  });
  assert.equal(r.rc, 1, `顶部切换行被删却仍 exit 0：\n${r.out}`);
  assert.match(r.out, /^RED switch-en: guide\.md 顶部区（第一个 ## 之前）没有「guide\.zh\.md」字面/m);
});

test('红例 4：中文侧顶部语言切换行被挤到正文（第一个 ## 之后）必须点名 switch-zh', (t) => {
  const r = runFixture(t, {
    files: {
      ...GREEN_FIXTURE,
      'docs/nested/guide.zh.md': '# 嵌套指南（中文）\n\n## 一、正文\n\n> **语言：** [English](guide.md) · 简体中文\n',
    },
    whitelist: SYNTHETIC,
  });
  assert.equal(r.rc, 1, `切换行不在顶部区却仍算通过：\n${r.out}`);
  assert.match(r.out, /^RED switch-zh: docs\/nested\/guide\.zh\.md 顶部区/m);
});

test('红例 5（#1032 反回归）：删顶部切换行但正文（第一个 ## 之后）仍提到对方文件名 ⇒ 必须仍报 switch-en', (t) => {
  // guide.md 顶部区（第一个 ## 之前）没有 guide.zh.md，但 ## Layout 之后的表格里仍出现 guide.zh.md。
  // 若 headRegion 退化成全文 includes，这条会被“正文提到了对方”暂时蒙过 ⇒ 必须仍报 switch-en 才证明只看顶部区。
  const r = runFixture(t, {
    files: {
      ...GREEN_FIXTURE,
      'guide.md': '# Guide (EN)\n\n## Layout\n\n| 切换 | 目标 |\n| --- | --- |\n| 简体中文 | guide.zh.md |\n',
    },
    whitelist: SYNTHETIC,
  });
  assert.equal(r.rc, 1, `顶部切换行被删但正文提到对方却仍 exit 0：\n${r.out}`);
  assert.match(r.out, /^RED switch-en: guide\.md 顶部区（第一个 ## 之前）没有「guide\.zh\.md」字面/m);
  assert.equal((r.out.match(/^RED /gm) || []).length, 1, `顶部缺失应只点 1 条 RED：\n${r.out}`);
});

test('--whitelist 非法参数一律 exit 2（缺路径/空值/未知参数/不存在/JSON非法/非数组/空白名单/重复）', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'langpairs-args-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  const cli = path.join(dir, 'scripts', 'check-doc-lang-pairs.mjs');
  copyFileSync(CLI, cli);
  const good = path.join(dir, 'good.json');
  writeFileSync(good, JSON.stringify(['guide.md']));
  const badJson = path.join(dir, 'bad.json');
  writeFileSync(badJson, '{ this is not json ');
  const notArray = path.join(dir, 'notarray.json');
  writeFileSync(notArray, JSON.stringify({ a: 1 }));
  const notStrings = path.join(dir, 'notstrings.json');
  writeFileSync(notStrings, JSON.stringify([1, 2]));
  const empty = path.join(dir, 'empty.json');
  writeFileSync(empty, JSON.stringify([]));

  /** @param {string[]} args */
  const run = (args) => {
    try {
      return { rc: 0, out: execFileSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' }) };
    } catch (/** @type {any} */ e) {
      return { rc: e.status ?? 1, out: `${e.stdout || ''}${e.stderr || ''}` };
    }
  };

  const cases = /** @type {const} */ ({
    缺路径: ['--whitelist'],
    空值: ['--whitelist='],
    未知参数: ['--frobnicate'],
    文件不存在: ['--whitelist', path.join(dir, 'nope-does-not-exist.json')],
    JSON非法: ['--whitelist', badJson],
    非数组: ['--whitelist', notArray],
    数组元素非字符串: ['--whitelist', notStrings],
    空白名单: ['--whitelist', empty],
    重复whitelist: ['--whitelist', good, '--whitelist', good],
  });
  for (const [name, args] of Object.entries(cases)) {
    const r = run(/** @type {string[]} */ (args));
    assert.equal(r.rc, 2, `${name} 应 exit 2，实际 rc=${r.rc}：\n${r.out}`);
    assert.match(r.out, /参数错误/, `${name} 的 stderr 应含「参数错误」：\n${r.out}`);
  }
});
