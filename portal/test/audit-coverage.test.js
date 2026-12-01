// 审计覆盖闸回归（issue #986 片C，里程碑2：scripts/check-audit-coverage.mjs）。
// 闸在 `runChecks()` 里做三条检查并以退出码判定（成功打印「审计覆盖闸通过」、不 exit(0)；失败 exit(1) 点名 file:line）。
//   1) check1 admin 写分支逐分支审计 / 标记 + 委托校验（块级标记不再覆盖多分支）
//   2) check2 所有字面量动作 ⊆ registry；模板拼接动作一律拒绝；required 读面均已记账
//   3) 外部分派路由（`if (XMatch) return handle*()`）就地 `// audit: delegated` 且目标函数体内确有审计
// 基线：子进程跑 CLI 断言真实仓库 exit 0；负向：临时小树注入假 http.js / 假 registry，逐一断言各失败路径。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';

import { runChecks } from '../../scripts/check-audit-coverage.mjs';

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
  const externalImports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)]
    .map((m) => m[1])
    .filter((spec) => !spec.startsWith('node:') && !spec.startsWith('.') && !spec.startsWith('/'));
  assert.deepEqual(externalImports, [], `闸不应依赖第三方包：${externalImports.join(', ')}`);
});

// ── 负向：临时小树 + 可注入路径（必修2 / 必修3 的失败路径必须固化，不能只靠人手跑变异）──────────
// 一个合法的最小 registry 条目（过 check0 机械一致性：severity/readAudit/labelKey/fields/why）。
function entry(action) {
  return Object.freeze({
    action, namespace: action.split('.')[0], severity: 'normal',
    readAudit: 'not_required', why: `测试用动作 ${action}；非读他人私域。`,
    labelKey: `audit.action.${action}`, fields: Object.freeze(['x']),
  });
}

// 在临时目录里写一棵小树（srcDir == 该目录，里面放一个假 http.js 兼作源码扫描目标），跑 runChecks，
// 返回 errors 后立刻 rmSync 收尾（全局 §3.2 硬规矩）。registry/actionConsts 由调用方给假数据。
function withTree(files, registry, actionConsts = {}, fn) {
  const tmp = mkdtempSync(join(tmpdir(), 'audit-gate-'));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(tmp, name), content);
    return fn({ httpJs: join(tmp, 'http.js'), srcDir: tmp, regPath: join(tmp, 'registry.js'), registry, actionConsts, repoRoot: tmp });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test('负向：缺审计的 admin 写分支 ⇒ 有 error 并点名该分支行', () => {
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && req.method === 'POST') {",
    '    return sendJson(res, 200, {});',
    '  }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.length >= 1, `应至少 1 条 error，实际：${JSON.stringify(errors)}`);
  assert.ok(errors.some((e) => /写分支/.test(e) && /http\.js:3:/.test(e)), `应点名第 3 行写分支，实际：${JSON.stringify(errors)}`);
});

test('负向：写分支里有审计调用 ⇒ 无 error（同棵树其它项也绿）', () => {
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && req.method === 'POST') {",
    '    await auth.audit(ctx.pool, { actorId: u.id });',
    '    return sendJson(res, 200, {});',
    '  }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.deepEqual(errors, [], `有审计应全绿，实际：${JSON.stringify(errors)}`);
});

test('负向：块级 marker 不再覆盖第二个 method 分支 ⇒ 有 error', () => {
  // 块头有一行 `// audit:`，但 POST/PATCH 两个写分支各自 span 内都没有审计/标记。
  // 旧闸会因块内出现过 marker 整块放行；新闸逐分支判定 ⇒ 两个分支都该报错。
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    '  if (m) {',
    '    // audit: 委托 — 块头旧式标记（应不再覆盖下面各分支）',
    "    if (req.method === 'POST') {",
    '      return sendJson(res, 200, {});',
    '    }',
    "    if (req.method === 'PATCH') {",
    '      return sendJson(res, 200, {});',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  const naming = errors.filter((e) => /写分支/.test(e) && /http\.js:(5|8):/.test(e));
  assert.ok(naming.length >= 2, `POST(第5行)与 PATCH(第8行)都应因块级 marker 不覆盖而报错，实际：${JSON.stringify(errors)}`);
});

test('负向：外部分派路由没 marker ⇒ 有 error', () => {
  const http = [
    "  const fooMatch = pathname.match(/^\\/api\\/admin\\/users\\/x\\/tokens$/);",
    '  if (fooMatch) return handleFoo(req, res, ctx, fooMatch);',
    'async function handleFoo() { await auth.audit(pool, {}); }',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.token_minted')], {}, runChecks);
  assert.ok(errors.some((e) => /外部分派路由/.test(e) && /delegated/.test(e) && /http\.js:2:/.test(e)),
    `第 2 行分派路由应因缺 delegated marker 报错，实际：${JSON.stringify(errors)}`);
});

test('负向：外部分派路由的 delegated 目标函数体内无审计 ⇒ 有 error', () => {
  const http = [
    "  const fooMatch = pathname.match(/^\\/api\\/admin\\/users\\/x\\/tokens$/);",
    '  if (fooMatch) return handleFoo(req, res, ctx, fooMatch); // audit: delegated — handleFoo',
    'async function handleFoo() { return sendJson(res, 200, {}); }',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.token_minted')], {}, runChecks);
  assert.ok(errors.some((e) => /handleFoo/.test(e) && /没有审计调用/.test(e)),
    `delegated 目标无审计应报错，实际：${JSON.stringify(errors)}`);
});

test('外部分派路由：delegated 目标函数体内确有审计 ⇒ 无 error（正例）', () => {
  const http = [
    "  const fooMatch = pathname.match(/^\\/api\\/admin\\/users\\/x\\/tokens$/);",
    '  if (fooMatch) return handleFoo(req, res, ctx, fooMatch); // audit: delegated — handleFoo',
    'async function handleFoo() { await auth.audit(pool, {}); }',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.token_minted')], {}, runChecks);
  assert.deepEqual(errors, [], `delegated 指向有审计的函数应全绿，实际：${JSON.stringify(errors)}`);
});

test('负向：未登记的动作名 ⇒ 有 error', () => {
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && req.method === 'POST') {",
    '    await auth.audit(ctx.pool, { action: \'admin.not_registered\' });',
    '    return sendJson(res, 200, {});',
    '  }',
    '}',
  ].join('\n');
  // registry 里只登记 admin.thing_done，不含 admin.not_registered。
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /admin\.not_registered/.test(e) && /未在 audit-actions\.js 登记/.test(e)),
    `未登记动作名应报错，实际：${JSON.stringify(errors)}`);
});

test('负向：模板拼接动作一律判失败（必修3）', () => {
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && req.method === 'POST') {",
    '    await auth.audit(ctx.pool, { action: `admin.cap_${verb}` });',
    '    return sendJson(res, 200, {});',
    '  }',
    '}',
  ].join('\n');
  // 即便 registry 里有同前缀动作，模板也应被拒（不再前缀放行）。
  const { errors } = withTree({ 'http.js': http }, [entry('admin.cap_enabled')], {}, runChecks);
  assert.ok(errors.some((e) => /模板拼接/.test(e) && /http\.js:4:/.test(e)),
    `模板动作应在第 4 行报错，实际：${JSON.stringify(errors)}`);
});

test('负向：// audit: none 盖住有写操作的分支 ⇒ 有 error（marker 非免死金牌）', () => {
  // onboardThing( 命中写信号：none 声称无状态变更但分支内确有写 ⇒ 假 marker，报错。
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && req.method === 'POST') {",
    '    // audit: none — 声称不改状态',
    '    const out = await onboardThing(ctx.pool, {});',
    '    return sendJson(res, 200, out);',
    '  }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /none/.test(e) && /写操作/.test(e) && /http\.js:3:/.test(e)),
    `none 盖写操作应报错并点名分支，实际：${JSON.stringify(errors)}`);
});

test('正向：// audit: none 用于确无写操作的分支 ⇒ 无 error', () => {
  // verifyThing( 不命中写信号，none 合法。
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && req.method === 'POST') {",
    '    // audit: none — 只校验不改状态',
    '    const out = await verifyThing(ctx.pool, {});',
    '    return sendJson(res, 200, out);',
    '  }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.deepEqual(errors, [], `none 用于只读校验分支应全绿，实际：${JSON.stringify(errors)}`);
});
