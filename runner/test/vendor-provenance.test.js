// runner/test/vendor-provenance.test.js — 收编件（vendor）的来源与行为锁（工单 261204-02 / S2）
//
// 这个文件是 `runner/lib/vendor/erix-file-tools-0.34.0.js` 的**唯一看门人**：
// erix-agent 0.35.0 删了 `createFileTools` 的 `allowRead`/`allowWrite`（上游 #1051，传了抛
// `TypeError`）并退役 `searchText`（#261202-07），而本站的 jail 读边界 / 只读例外（#259）/
// `maskedPaths`（#231）/ 写边界全部寄生在这两个谓词上（ADR-009：路径边界只能由宿主提供）。
// 所以本站**收编** 0.34.0 那份带谓词的实现，而不是跟着升级。
//
// 四条判据都用**写死的字面量**（刻意的：从被测文件里现读再比对叫"自适应"，锁不住任何东西）：
//   ① sha256 常量 —— 文件被改过就必须同批改这里的常量（provenance 头里的纪律）。
//   ② 头部含 `v0.34.0` 与 `src/tools/file-tools.js` —— provenance 可核对，防止头被删/换版本。
//   ③ **行为锁**：`allowRead: () => false` **不抛**（0.35 在这一步就 `TypeError`）且 readFile
//      拿到「被宿主边界拒绝」；`allowRead: () => true` 读到内容 —— 谓词真的在管事了。
//   ④ `definitions` 里**有** `searchText` —— 本站收编它的第二个理由（0.35 那份没有）。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createFileTools } from '../lib/vendor/erix-file-tools-0.34.0.js';

const VENDOR_PATH = fileURLToPath(new URL('../lib/vendor/erix-file-tools-0.34.0.js', import.meta.url));

/** 步骤 1.6 算出的值：`shasum -a 256 runner/lib/vendor/erix-file-tools-0.34.0.js`（写死，勿现读） */
const EXPECTED_SHA256 = '70023ea724aaa94b80cc2472e08d8ab4202aadd0159bb2d6aef7c2a674be4326';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-vendor-prov-'));
  return Promise.resolve(fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('① vendored file-tools 的 sha256 与常量一致（改文件必须同批改这个常量）', () => {
  const digest = crypto.createHash('sha256').update(fs.readFileSync(VENDOR_PATH)).digest('hex');
  assert.equal(digest, EXPECTED_SHA256,
    'vendor 文件被改动了：要么这是有意的（那就同批改本文件的常量并在 commit 写理由），'
    + '要么是不意的（那就回退）。绝不许"更新常量让它变绿"而不留理由。');
});

test('② 头部 provenance 字面量在位（来源版本与上游路径可核对）', () => {
  const header = fs.readFileSync(VENDOR_PATH, 'utf8').split('\n').slice(0, 30).join('\n');
  assert.match(header, /v0\.34\.0/u, '头部必须写明来源版本 v0.34.0');
  assert.match(header, /src\/tools\/file-tools\.js/u, '头部必须写明上游路径 src/tools/file-tools.js');
});

test('③ 行为锁：allowRead 谓词仍被尊重（0.35 在这一步直接 TypeError）', async () => withTempDir(async (dir) => {
  const content = 'vendor predicate lock payload\n';
  fs.writeFileSync(path.join(dir, 'x.txt'), content);

  // 不抛 —— 这是收编的核心判据：0.35 传 allowRead 直接 TypeError
  let denied;
  assert.doesNotThrow(() => {
    denied = createFileTools({ cwd: dir, allowRead: () => false });
  }, 'allowRead 谓词必须继续被接受（0.35 已删除该选项）');
  const deniedRead = String(await denied.executeTool('readFile', { path: 'x.txt' }, {}));
  assert.match(deniedRead, /被宿主边界拒绝/u, '谓词返回 false 必须回「被宿主边界拒绝」错误文本');
  assert.doesNotMatch(deniedRead, /vendor predicate lock payload/u, '被拒的读一字节都不许回传');

  const allowed = createFileTools({ cwd: dir, allowRead: () => true });
  const allowedRead = String(await allowed.executeTool('readFile', { path: 'x.txt' }, {}));
  assert.match(allowedRead, /vendor predicate lock payload/u, 'allowRead=true 必须读得到内容');
}));

test('④ definitions 含 searchText（本站收编 0.34 的第二个理由）', () => {
  const names = createFileTools({ cwd: process.cwd() }).definitions.map((definition) => definition.name);
  assert.ok(names.includes('searchText'), `definitions 必须有 searchText，实得：${names.join(', ')}`);
});
