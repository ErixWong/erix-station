// 审计覆盖闸回归（issue #986 片C，里程碑2：scripts/check-audit-coverage.mjs）。
// 闸在顶层执行三条检查并以退出码判定（成功打印「审计覆盖闸通过」、不 exit(0)；失败 exit(1) 点名 file:line）。
// 这里以**子进程**跑 CLI 断言基线 exit 0（不依赖闸的内部函数名，也不让 process.exit 打断测试进程）：
//   1) check1 admin 写端点全部有审计或 `// audit:` 标记
//   2) check2 所有字面量/模板展开动作均 ⊆ registry
//   3) check3 required 读面均已记账
// 失败路径（写块缺审计 / 动作名 typo）已由里程碑交付时的现场变异验证覆盖，不在本文件重做。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));            // <root>/portal/test
const SCRIPT = resolve(HERE, '..', '..', 'scripts', 'check-audit-coverage.mjs');
const REPO = resolve(HERE, '..', '..');

test('闸基线：真实仓库跑 check-audit-coverage.mjs ⇒ 退出码 0（三条检查全绿）', () => {
  const out = execFileSync(process.execPath, [SCRIPT], {
    cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(out, /审计覆盖闸通过/, `闸应打印通过语，实际：\n${out}`);
});

test('闸：脚本本身零依赖（仅 node 内置 + 相对 import 已登记 registry）', () => {
  const src = readFileSync(SCRIPT, 'utf8');
  // 只允许 import node 内置模块与本仓库 registry；不得引第三方包
  const externalImports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)]
    .map((m) => m[1])
    .filter((spec) => !spec.startsWith('node:') && !spec.startsWith('.') && !spec.startsWith('/'));
  assert.deepEqual(externalImports, [], `闸不应依赖第三方包：${externalImports.join(', ')}`);
});
