// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 文档地图登记闸的落地覆盖（工单 261211-03 / issue #1025）：闸本身讲「每份 tracked *.md 必须在
// docs/README.md 里登记」+「门面的 README.md 不许引快照」，这里保证它在 npm test / CI 里真被跑到，
// 并且**每种红都反向自证一次**（红判据没人触发过 = 等于没有）。
// 口径与坑见 scripts/check-doc-map.mjs 的文件头注释。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'check-doc-map.mjs');

/** 在真仓库跑一次（绿例：最终树必须全绿）。 */
function runRepo() {
  return execFileSync(process.execPath, [CLI], { cwd: ROOT, encoding: 'utf8' });
}

/**
 * 在**夹具**里跑一次并留住退出码与输出（闸红是读数，不能让它把测试炸成 error）。
 * ⚠ 必须跑夹具里那份副本：脚本的 ROOT 从**自己的文件位置**推（`scripts/..`），
 *    跑仓库那份再改 `cwd` 也没用——它会继续读真仓库的 docs/README.md。
 */
function runCapture(dir) {
  const cli = path.join(dir, 'scripts', 'check-doc-map.mjs');
  try {
    return { rc: 0, out: execFileSync(process.execPath, [cli], { cwd: dir, encoding: 'utf8' }) };
  } catch (/** @type {any} */ e) {
    return { rc: e.status ?? 1, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

/** 地图：链接登记 a.md、`目录/` 展开登记 nested/README.md、反引号字面登记 README.md，snap 行状态列含 📌。 */
const GREEN_MAP = `# 文档地图（夹具）

> **Language:** English · [简体中文](README.zh.md)

| 文档 | 内容 | 状态 |
|---|---|---|
| [\`a.md\`](a.md) | 一句话 | ✅ |
| \`nested/\` | 用「目录/」字面登记该目录的 README | ✅ |
| [\`snap-2026-01-01.md\`](ops/snap-2026-01-01.md) | 某日取证账 | 📌 某日快照（2026-01-01）——非 current truth |
| 仓库根 \`README.md\` | 门面 | ✅ |
`;

/** @type {Record<string, string>} */
const GREEN_FILES = {
  'README.md': '# 门面\n\n入口见文档地图。\n\n三条不变式若干。\n',
  'docs/README.md': GREEN_MAP,
  'docs/a.md': '# A\n\n正文。\n',
  'docs/nested/README.md': '# nested\n\n该目录的说明。\n',
  'docs/ops/snap-2026-01-01.md': '# 某日取证账\n\n当时的值。\n',
};

/**
 * 造一个带 git 跟踪清单的夹具目录（闸读的是 `git ls-files`，所以夹具必须 git init + add）。
 * @param {{ files?: Record<string, string> }} [spec]
 */
function makeFixture(spec = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'docmap-gate-'));
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  copyFileSync(CLI, path.join(dir, 'scripts', 'check-doc-map.mjs'));
  const files = spec.files ?? GREEN_FILES;
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  const git = (/** @type {string[]} */ args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init', '-q']);
  // `-f`：夹具里的 md 必须真的进跟踪清单，否则机器上若有全局忽略规则（core.excludesFile）
  // 命中 `*.md` 就会「文件不存在」⇒ 闸假红（#1032 评审指出的环境依赖）。
  git(['add', '-A', '-f']);
  return dir;
}

test('文档地图闸：真仓库最终树必须全绿', () => {
  let out = '';
  try {
    out = runRepo();
  } catch (/** @type {any} */ e) {
    assert.fail(`闸门红：\n${e.stdout || ''}${e.stderr || ''}`);
  }
  assert.match(out, /VERDICT ok/);
  assert.doesNotMatch(out, /^RED /m);
});

test('夹具绿例：链接 / `目录/` 展开 / 反引号字面 三种登记形态都要认', (t) => {
  const dir = makeFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 0, `该绿却红：\n${r.out}`);
  assert.match(r.out, /VERDICT ok/);
});

test('红例 1：未登记的 tracked md 必须点名（不被 basename 宽口径放过）', (t) => {
  const dir = makeFixture({ files: { ...GREEN_FILES, 'docs/stray.md': '# Stray\n\n没人登记我。\n' } });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `未登记却 exit 0：\n${r.out}`);
  assert.match(r.out, /^RED not-registered: docs\/stray\.md/m);
  assert.match(r.out, /VERDICT red（1 条）/);
});

test('红例 2：basename 兜底只在唯一时成立——两份 */README.md 不许被一条链接全放过', (t) => {
  // 上一轮审计的坑：地图里有 `../README.md`，于是所有 `*/README.md` 都被当成已登记。
  const files = {
    ...GREEN_FILES,
    'docs/sub/README.md': '# sub\n\n该目录的说明。\n',
    'docs/README.md': `${GREEN_MAP}\n正文里提了一句 README.md，但没登记 docs/sub/README.md。\n`,
  };
  const dir = makeFixture({ files });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `basename 重名却被放过：\n${r.out}`);
  assert.match(r.out, /^RED not-registered: docs\/sub\/README\.md/m);
  assert.match(r.out, /全仓同名的 md 有 4 份/);
});

test('红例 2：basename 唯一也不能靠「正文提一句」过关——那不算登记', (t) => {
  const files = {
    ...GREEN_FILES,
    'docs/solo.md': '# Solo\n\n只在正文被提过，没建链接。\n',
    'docs/README.md': `${GREEN_MAP}\n另见 solo.md（唯一 basename，但正文提到不是登记）。\n`,
  };
  const dir = makeFixture({ files });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `正文提到就算登记了（闸不承重）：\n${r.out}`);
  assert.match(r.out, /^RED not-registered: docs\/solo\.md/m);
  assert.match(r.out, /正文里提到不算登记/m);
});

test('红例 3：根 README.md 引用状态列含 📌 的快照文档必须被抓', (t) => {
  const files = {
    ...GREEN_FILES,
    'README.md': '# 门面\n\n依据：[某日取证账](docs/ops/snap-2026-01-01.md)。\n',
  };
  const dir = makeFixture({ files });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `门面引快照却没被抓：\n${r.out}`);
  assert.match(r.out, /^RED root-readme-cites-snapshot: README\.md:3 .*docs\/ops\/snap-2026-01-01\.md/m);
  assert.match(r.out, /VERDICT red（1 条）/);
});

test('红例 4：地图不存在时判红（没有地图就谈不上登记）', (t) => {
  const { 'docs/README.md': _drop, ...rest } = GREEN_FILES;
  const dir = makeFixture({ files: rest });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCapture(dir);
  assert.equal(r.rc, 1, `没有地图却 exit 0：\n${r.out}`);
  assert.match(r.out, /^RED missing-map: docs\/README\.md/m);
});
