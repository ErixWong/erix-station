// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 文档日期形状闸的落地覆盖（工单 261214-11）。口径见 scripts/check-doc-dates.mjs 的文件头注释：
// 扫描面 = tracked `*.md`；只看**文件名**与 **H1**；例外必须是显式清单。
// 钉住的四件事：干净树 rc=0 / 文件名与 H1 命中各自 rc=1 并点名 / 例外清单真的放行 / 真仓库带日期页为 0。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'check-doc-dates.mjs');
const NAME = 'check-doc-dates.mjs';

function runRepo() {
  return execFileSync(process.execPath, [CLI], { cwd: ROOT, encoding: 'utf8' });
}

/**
 * 在**夹具**里跑一次并留住退出码与输出。
 * ⚠ 跑夹具里那份副本（脚本 ROOT 从自身位置推）；夹具必须是 git 仓库：本闸的扫描面是 `git ls-files`。
 */
function runCapture(dir) {
  try {
    return { rc: 0, out: execFileSync(process.execPath, [path.join(dir, 'scripts', NAME)], { cwd: dir, encoding: 'utf8' }) };
  } catch (/** @type {any} */ e) {
    return { rc: e.status ?? 1, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

const CLEAN_FILES = {
  'README.md': '# Station\n\nEntry.\n',
  'docs/README.md': '# Docs map\n\n- [`ops/handoff.md`](ops/handoff.md)\n',
  'docs/ops/handoff.md': '# Handover\n\nThe rule, no date in sight.\n',
  'docs/ops/ledger-inspection.md': '# Ledger inspection\n\nMeasured value of the day: 2026-01-02 — a fact in the body, not in the name.\n',
};

/**
 * 建一份夹具：复制脚本（可按 patchExempt 注入例外清单），写文件，`git init` + `git add` 让扫描面非空。
 * @param {{files?: Record<string,string>, patchExempt?: string}} spec
 */
function makeFixture(spec = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'docdates-gate-'));
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  let src = readFileSync(CLI, 'utf8');
  if (spec.patchExempt) {
    src = src.replace('const EXEMPT = [', `const EXEMPT = [\n  ${spec.patchExempt},`);
  }
  writeFileSync(path.join(dir, 'scripts', NAME), src);
  for (const [rel, body] of Object.entries(spec.files ?? CLEAN_FILES)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  const git = (/** @type {string[]} */ args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init', '-q']);
  git(['add', '-A']);
  return dir;
}

test('日期形状闸：真仓库最终树必须 rc=0 且带日期页 = 0（本单的收尾判据）', () => {
  let out = '';
  try {
    out = runRepo();
  } catch (/** @type {any} */ e) {
    assert.fail(`闸门红：\n${e.stdout || ''}${e.stderr || ''}`);
  }
  assert.match(out, /VERDICT ok（带日期页 0）/);
  assert.match(out, /带日期页 0 条命中/);
});

test('夹具绿例：干净树 rc=0；正文里的日期是事实，不算违规', (t) => {
  const dir = makeFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 0, `该绿却红：\n${r.out}`);
  assert.match(r.out, /VERDICT ok（带日期页 0）/);
});

test('夹具红例 1：文件名带日期形态必须点名（iso / 紧凑 / 年月三种都抓）', (t) => {
  const dir = makeFixture({
    files: {
      'docs/ops/handoff-2026-01-02.md': '# Handover\n\nbody\n',
      'docs/ops/audit-20260102.md': '# Audit\n\nbody\n',
      'docs/ops/changelog-2026-11.md': '# Changelog\n\nbody\n',
    },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `该红却绿：\n${r.out}`);
  assert.match(r.out, /RED dated-form: docs\/ops\/handoff-2026-01-02\.md 文件名 命中「2026-01-02」（口径 iso-date\(20YY-MM-DD\)）/);
  assert.match(r.out, /RED dated-form: docs\/ops\/audit-20260102\.md 文件名 命中「20260102」（口径 compact-date\(20YYMMDD\)）/);
  assert.match(r.out, /RED dated-form: docs\/ops\/changelog-2026-11\.md 文件名 命中「2026-11」（口径 year-month\(20YY-MM\)）/);
  assert.match(r.out, /VERDICT red（带日期页 3）/);
});

test('夹具红例 2：文件名干净但 H1 带日期也必须红，并标出行号', (t) => {
  const dir = makeFixture({
    files: {
      'docs/ops/security-posture.md': '# Security posture (measured 2026-03-04)\n\nbody\n',
    },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `该红却绿：\n${r.out}`);
  assert.match(r.out, /RED dated-form: docs\/ops\/security-posture\.md H1:1 命中「2026-03-04」/);
});

test('夹具：例外清单是显式的，列了才放行（并打印例外数量）', (t) => {
  const dir = makeFixture({
    files: { 'docs/ops/keepme-2026-01-02.md': '# Kept\n\nbody\n' },
    patchExempt: `{ path: 'docs/ops/keepme-2026-01-02.md', reason: 'fixture: 裁决要留' }`,
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 0, `例外没生效：\n${r.out}`);
  assert.match(r.out, /显式例外 1 条（本次放行 1 条）/);
});

test('夹具：例外指向的文件不在清单命中面里 ⇒ 只提示销号，不判红', (t) => {
  const dir = makeFixture({
    files: { 'docs/ops/clean.md': '# Clean\n\nbody\n' },
    patchExempt: `{ path: 'docs/ops/gone-2026-01-02.md', reason: 'fixture: 已销号中' }`,
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 0, `陈旧例外不该判红：\n${r.out}`);
  assert.match(r.out, /NOTE exempt-stale: docs\/ops\/gone-2026-01-02\.md/);
});

test('夹具红例 3：日期藏在父目录（文件名与 H1 都干净）也必须红', (t) => {
  const dir = makeFixture({
    files: { 'docs/2026-12-14/handoff.md': '# Handover\n\nbody\n' },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `目录名带日期被放过了：\n${r.out}`);
  assert.match(r.out, /RED dated-form: docs\/2026-12-14\/handoff\.md 目录:2026-12-14 命中「2026-12-14」/);
});
