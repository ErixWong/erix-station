// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 首屏 gzip 预算闸（scripts/frontend-firstload-budget.mjs，issue #1269）的夹具覆盖：
// 造一个小 manifest + 成品资源，钉死四件事——
//   ① 超预算必须红且点名 WorkbenchView 首屏闭包；② 接近预算 WARN 但仍绿；
//   ③ dynamicImports 不计入静态闭包；④ 同一共享 chunk 被多个 importer 引用只算一次（去重）。
// 生产预算是脚本里的固定常量；夹具用 --dist / --budget 把口径搬到临时目录，便于构造红/警告/绿。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'frontend-firstload-budget.mjs');

/** 跑脚本、留住退出码与输出（闸红是要的读数，不能炸成 error）。 */
function runCli(args) {
  try {
    return { rc: 0, out: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' }) };
  } catch (/** @type {any} */ e) {
    return { rc: e.status ?? 1, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

const gz = (s) => gzipSync(Buffer.from(s)).length;

/**
 * 造一个最小 dist 夹具：WorkbenchView 静态 imports = shared.js + index.html；
 * 共享 chunk shared.js 同时被 WorkbenchView 与 index.html 引用（测去重）；
 * office.js 只在 dynamicImports 里（必须被排除）；index.html 不是 JS/CSS（不当资源）。
 * @returns {{ dir: string, expectedStatic: number }}
 */
function makeFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'firstload-gate-'));
  mkdirSync(path.join(dir, '.vite'), { recursive: true });
  mkdirSync(path.join(dir, 'assets'), { recursive: true });

  const wbJs = 'A'.repeat(1200);
  const wbCss = 'B'.repeat(600);
  const sharedJs = 'C'.repeat(3000);
  const officeJs = 'D'.repeat(9000); // 只挂 dynamicImports；若被误计入会明显拉高
  writeFileSync(path.join(dir, 'assets', 'wb.js'), wbJs);
  writeFileSync(path.join(dir, 'assets', 'wb.css'), wbCss);
  writeFileSync(path.join(dir, 'assets', 'shared.js'), sharedJs);
  writeFileSync(path.join(dir, 'assets', 'office.js'), officeJs);
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html></html>');

  const manifest = {
    'src/views/WorkbenchView.vue': {
      file: 'assets/wb.js',
      css: ['assets/wb.css'],
      isDynamicEntry: true,
      imports: ['_shared.js', 'index.html'],
      dynamicImports: ['src/components/OfficePptxPreview.vue'],
    },
    '_shared.js': { file: 'assets/shared.js' },
    'index.html': { file: 'index.html', imports: ['_shared.js'] },
    'src/components/OfficePptxPreview.vue': {
      file: 'assets/office.js',
      isDynamicEntry: true,
    },
  };
  writeFileSync(path.join(dir, '.vite', 'manifest.json'), JSON.stringify(manifest));

  // 期望的静态闭包：wb.js + wb.css + shared.js（shared 只算一次；office/index.html 不计）。
  const expectedStatic = gz(wbJs) + gz(wbCss) + gz(sharedJs);
  return { dir, expectedStatic };
}

test('首屏预算闸：超预算必须红且点名 WorkbenchView 首屏闭包', (t) => {
  const { dir, expectedStatic } = makeFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCli(['--dist', dir, '--budget', String(expectedStatic - 1)]);
  assert.equal(r.rc, 1, `超预算却 exit 0：\n${r.out}`);
  assert.match(r.out, /^RED\s+frontend-firstload:/m);
  assert.match(r.out, /WorkbenchView 首屏静态闭包/);
  assert.match(r.out, /VERDICT red/);
  // 明细要逐个点名（红时能定位是谁把闭包撑大）。
  assert.match(r.out, /assets\/wb\.js/);
});

test('首屏预算闸：接近预算（余量带内）WARN 但退出码仍 0', (t) => {
  const { dir, expectedStatic } = makeFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 预算比实测高 512，告警带 1024 ⇒ 落在带内（WARN 但绿）。
  const r = runCli(['--dist', dir, '--budget', String(expectedStatic + 512), '--warn-band', '1024']);
  assert.equal(r.rc, 0, `WARN 不该影响退出码：\n${r.out}`);
  assert.match(r.out, /WARN frontend-firstload: 余量只剩 [\d.]+ kB/);
  assert.match(r.out, /VERDICT ok/);
});

test('首屏预算闸：预算宽松时干净 VERDICT ok，无 WARN 无 RED', (t) => {
  const { dir, expectedStatic } = makeFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCli(['--dist', dir, '--budget', String(expectedStatic + 5000), '--warn-band', '1000']);
  assert.equal(r.rc, 0, r.out);
  assert.match(r.out, /VERDICT ok/);
  assert.doesNotMatch(r.out, /^WARN /m);
  assert.doesNotMatch(r.out, /^RED /m);
});

test('首屏预算闸：dynamicImports 不计入静态闭包', (t) => {
  const { dir, expectedStatic } = makeFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCli(['--dist', dir, '--budget', String(expectedStatic + 5000)]);
  assert.equal(r.rc, 0, r.out);
  // office.js 只在 dynamicImports ⇒ 绝不作为静态资源列出。
  assert.doesNotMatch(r.out, /assets\/office\.js/, `动态 chunk 被当成静态闭包成员：\n${r.out}`);
  // 合计正好等于 wb+css+shared（office 的 9000 字节没混进来）。
  assert.match(r.out, /合计 [\d.]+ kB gzip/);
  assert.doesNotMatch(r.out, /index\.html\s+gzip/);
});

test('首屏预算闸：共享 chunk 去重（被多个 importer 引用只算一次）', (t) => {
  const { dir, expectedStatic } = makeFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCli(['--dist', dir, '--budget', String(expectedStatic + 5000)]);
  assert.equal(r.rc, 0, r.out);
  const occurrences = r.out.split('\n').filter((l) => l.includes('assets/shared.js')).length;
  assert.equal(occurrences, 1, `shared.js 应只列出一次，实际 ${occurrences} 次：\n${r.out}`);
  // 合计行应恰好等于去重后的期望 gzip（shared 只算一份）。
  const m = r.out.match(/合计 ([\d.]+) kB gzip/);
  assert.ok(m, '没打印合计');
  const totalKb = Number(m[1]);
  assert.ok(Math.abs(totalKb - expectedStatic / 1024) < 0.2, `合计含重复计数？期望 ${expectedStatic / 1024} 实际 ${totalKb}`);
});

test('首屏预算闸：manifest 缺失必须明确报错并给生成命令，不静默绿', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'firstload-nodist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCli(['--dist', dir]);
  assert.equal(r.rc, 1, `manifest 缺失却 exit 0：\n${r.out}`);
  assert.match(r.out, /RED\s+frontend-firstload:/m);
  assert.match(r.out, /npx vite build --manifest/);
  assert.match(r.out, /VERDICT red/);
});
