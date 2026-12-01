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

test('① 写分支（POST）标 // audit: none ⇒ 红（none 已从本闸写分支移除）', () => {
  // 三轮必修3：写方法分支天然会变更 ⇒ none 已从写分支移除，命中即红（不再看体里有无写信号）。
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && req.method === 'POST') {",
    '    // audit: none — 声称不改状态',
    '    const out = await svc.onboardThing(ctx.pool, {});',
    '    return sendJson(res, 200, out);',
    '  }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /none/.test(e) && /http\.js:3:/.test(e)),
    `写分支标 none 应红并点名分支（第 3 行），实际：${JSON.stringify(errors)}`);
});

test('③ 只读分支（read-only + 零 DB 写信号）⇒ 绿 + 可见 warn（四轮必修2 降级）', () => {
  // 三轮必修3 + 四轮必修2：POST 写方法但确为只读 ⇒ read-only 标记不再决定成败（不红），但必须打印可见 warn。
  //   同行附带两个规范化正例：`(n + 1) / 2` 的 `/` 判为除号；`if (ok) /ab/` 语句位的 `/` 判为正则（均不报红）。
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && req.method === 'POST') {",
    '    // audit: read-only — 只校验不改状态',
    "    if (!id) throw new HttpError(400, 'bad', 'bad');",
    '    const half = (n + 1) / 2;',
    '    if (ok) /ab/.test(x);',
    '    return sendJson(res, 200, {});',
    '  }',
    '}',
  ].join('\n');
  const { errors, warnings } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.deepEqual(errors, [], `read-only 且零 DB 写信号应全绿，实际：${JSON.stringify(errors)}`);
  assert.ok((warnings ?? []).some((w) => /read-only 声明（需人工核对）/.test(w) && /http\.js:4\s/.test(w) && /只校验不改状态/.test(w)),
    `read-only 声明必须逐条打印 warn（含 file:line 与理由），实际：${JSON.stringify(warnings)}`);
});

// ── 二轮评审必修2/3 的固化负向测试（临时目录 + finally rmSync 由 withTree 保证）─────

test('① 块注释 /* auth.audit(...) */ 不算真审计 ⇒ 分支无审计 ⇒ 有 error', () => {
  // 规范化后注释内容被空白掉 → 注释里的 auth.audit( 不会当作真调用。
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && req.method === 'POST') {",
    "    /* auth.audit(ctx.pool, { actorId: 1, action: 'admin.thing_done', target: '' }) */",
    '    return sendJson(res, 200, {});',
    '  }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /http\.js:3:/.test(e) && /审计/.test(e)),
    `注释里的 audit( 不算审计→应报缺审计，实际：${JSON.stringify(errors)}`);
});

test('② 注释里写 async function handleFoo( 不能骗过委托核验 ⇒ 有 error', () => {
  // delegated 目标 handleFoo 只存在于注释里；真函数叫 handleBar（体内有审计）。
  // 未去注释的 findFunctionBody 会被注释里那行撑到 EOF → 被 handleBar 的审计误满足（旧 bug）。
  const http = [
    'async function handleAdminApi() {',
    "  const adminXMatch = pathname.match(/^\\/api\\/admin\\/x$/);",
    '  if (adminXMatch) return handleFoo(req, res); // audit: delegated — handleFoo',
    '}',
    '// async function handleFoo( 这是注释里的伪造',
    'async function handleBar() {',
    "  await auth.audit(ctx.pool, { actorId: 1, action: 'admin.thing_done', target: '' });",
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /handleFoo/.test(e) && (/找不到/.test(e) || /没有审计/.test(e))),
    `注释里的 async function handleFoo( 不应骗过委托核验，实际：${JSON.stringify(errors)}`);
});

test('③ POST || PATCH 外层只有 POST 分支审计 ⇒ 红（PATCH 未各自覆盖）', () => {
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && (req.method === 'POST' || req.method === 'PATCH')) {",
    "    if (req.method === 'POST') {",
    "      await auth.audit(ctx.pool, { actorId: 1, action: 'admin.thing_done', target: '' });",
    '    }',
    '    return sendJson(res, 200, {});',
    '  }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /组合写分支/.test(e) && /PATCH/.test(e)),
    `POST||PATCH 只审计 POST 应判 PATCH 未覆盖，实际：${JSON.stringify(errors)}`);
});

test('② 非写分支（GET）标 read-only 但体里有 docker. ⇒ 不红，转带信号的 warn（四轮必修2）', () => {
  // 四轮必修2：read-only 声明不再判红（静态判不了真只读）；写信号出现在 span 里时只在 warn 文本里点名线索。
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && req.method === 'GET') { // audit: read-only — 声称只读",
    '    return docker.removeContainer(id);',
    '    return sendJson(res, 200, {});',
    '  }',
    '}',
  ].join('\n');
  const { errors, warnings } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(!errors.some((e) => /read-only/.test(e)), `read-only 不再因写信号判红，实际：${JSON.stringify(errors)}`);
  assert.ok((warnings ?? []).some((w) => /read-only 声明（需人工核对）/.test(w) && /docker\./.test(w)),
    `写信号应出现在 warn 文本里供人核对，实际：${JSON.stringify(warnings)}`);
});

test('②b 写方法分支（POST）标 read-only 但体里有 DB 写信号 ⇒ 红：read-only 不能豁免写分支（变异②判据）', () => {
  // 四轮必修2 判据的另一半：写方法分支上的 read-only 声明仅当 span（含委托体）零 DB 写信号才算覆盖；
  //   有 DB 写信号（这里是写动词被调用名 deleteThing(）⇒ 红，提示缺审计、read-only 只适用于非写分支。
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && req.method === 'POST') { // audit: read-only — 假装只读",
    '    const out = await svc.deleteThing(ctx.pool, {});',
    '    return sendJson(res, 200, out);',
    '  }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /http\.js:3:/.test(e) && /不能靠 `read-only` 豁免/.test(e)),
    `POST 写分支标 read-only 但含 DB 写信号必须红，实际：${JSON.stringify(errors)}`);
});

test('②c read-only 标记缺非空理由 ⇒ 仍红（畸形标记不受降级保护）', () => {
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  if (m && req.method === 'GET') { // audit: read-only",
    '    return sendJson(res, 200, {});',
    '  }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /read-only/.test(e) && /缺非空理由/.test(e)),
    `缺理由的 read-only 标记应红，实际：${JSON.stringify(errors)}`);
});

test('⑤ 三元写分支⇒红（不支持非 if 写分支）', () => {
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\\/api\\/admin\\/things$/);",
    "  const done = m && req.method === 'POST' ? handlePost(req, res) : null;",
    '  return done;',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /http\.js:3:/.test(e) && (/三元/.test(e) || /非 `if`/.test(e))),
    `三元写分支应被显式拒绝，实际：${JSON.stringify(errors)}`);
});

// ── 三轮必修2（fail-closed）：无法安全解析的源码必须判红，绝不猜一个结果继续跑 ─────

test('⑥ 模板里嵌套模板（${} 内再套模板）⇒ 无法安全解析 ⇒ 红', () => {
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\/api\/admin\/things$/);",
    '  if (m) {',
    '    const t = `outer ${`inner } text`} tail`;',
    '    return sendJson(res, 200, {});',
    '  }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /无法安全解析/.test(e) && /模板/.test(e)),
    `嵌套模板应报「无法安全解析」，实际：${JSON.stringify(errors)}`);
});

test('⑧ 归一化文本里花括号不配平（多余的 `}`）⇒ 无法安全解析 ⇒ 红', () => {
  // 一个结构上多一个 `}` 的小文件（归一化后收尾深度不为 0）。
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\/api\/admin\/things$/);",
    '  if (m) { return sendJson(res, 200, {}); } }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /无法安全解析/.test(e)),
    `花括号不配平应报「无法安全解析」，实际：${JSON.stringify(errors)}`);
});

// ── 四轮必修3（fail-closed 补口）：`)` 后 `/` 的歧义与未闭合串/块注释必须判红 ─────

test('⑨ `)` 后跟正则且括号配对异常（歧义无法判定）⇒ 无法安全解析 ⇒ 红', () => {
  // 旧规则把 `)` 后的 `/` 一律当除号：`if (ok) /[//]/.test(x)` 里的 `//` 被当行注释，同一行写分支被藏掉。
  //   四轮必修3：调用/值括号后⇒除号、控制流括号后⇒正则都可定；仅括号配对异常（多余的 `)`）才是真歧义 ⇒ 红。
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\/api\/admin\/things$/);",
    '  const half = (n)) / 2;',
    '  if (m) { return sendJson(res, 200, {}); }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /无法安全解析/.test(e) && /无法确定 `\)` 后的 `\/`/.test(e) && /http\.js:3:/.test(e)),
    '`)` 后 `/` 配对歧义应报「无法安全解析」并点名行，实际：' + JSON.stringify(errors));
});

test('⑨b `)` 后正则里的 `//` 不再被当行注释：同行写信号被看到 ⇒ 写分支假只读仍红', () => {
  // 反例回归：旧规范化把 `if (ok) /[//]/.test(x); svc.deleteThing(…);` 里 `//` 之后整段当注释吞掉，
  //   deleteThing 被藏 ⇒ 假绿。新规范化把语句位 `/` 判为正则：deleteThing 可见 ⇒ read-only 假声明仍红。
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\/api\/admin\/things$/);",
    "  if (m && req.method === 'POST') { // audit: read-only — 假装只读",
    '    if (ok) /[//]/.test(x); svc.deleteThing(ctx.pool);',
    '    return sendJson(res, 200, {});',
    '  }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /http\.js:3:/.test(e) && /不能靠 `read-only` 豁免/.test(e)),
    `同行写信号不应被正则里的 // 藏掉，实际：${JSON.stringify(errors)}`);
});

test('⑩ 块注释未闭合（到文件尾没等到 `*/`）⇒ 无法安全解析 ⇒ 整份判红', () => {
  const http = [
    'async function handleAdminApi() {',
    '  /* 这条块注释忘了闭合',
    '  return sendJson(res, 200, {});',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /无法安全解析/.test(e) && /块注释未闭合/.test(e)),
    `未闭合块注释应整份判红，实际：${JSON.stringify(errors)}`);
});

test('⑪ 字符串未闭合（到文件尾没等到引号）⇒ 无法安全解析 ⇒ 整份判红', () => {
  const http = [
    'async function handleAdminApi() {',
    "  const m = pathname.match(/^\/api\/admin\/things$/);",
    "  const s = '忘了闭合的字符串;,",
    '  if (m) { return sendJson(res, 200, {}); }',
    '}',
  ].join('\n');
  const { errors } = withTree({ 'http.js': http }, [entry('admin.thing_done')], {}, runChecks);
  assert.ok(errors.some((e) => /无法安全解析/.test(e) && /字符串未闭合/.test(e)),
    `未闭合字符串应整份判红，实际：${JSON.stringify(errors)}`);
});
