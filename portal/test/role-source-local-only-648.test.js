// 裁决 `2026-11-30`：**`role` 由平台本地指派，OIDC 不从 claim 同步**。
//
// 背景：规格 §7.1 与 `docs/data/schema.sql` 早先写着「OIDC 后 role 来自 group claim，不在 UI 手点」，
// 而实现一直是管理台本地指派。用户裁决为**本地指派**（IdP 只回答「你是谁」，「你能做什么」只在
// portal 本地表里决定），文档已同步。
//
// 这道闸只管**可机械判定的事实**：`portal/src/` 里写 `users.role` 的地方**只有** admin 的那条
// UPDATE。将来谁要实现 claim → role 同步，会先撞上这条红，被迫回来改裁决，而不是顺手写进去。
//
// ⚠ 它**不**校验语义（不判断「同步逻辑写得对不对」）——那种事归测试与评审，不归脚本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(abs));
    else if (entry.name.endsWith('.js')) out.push(abs);
  }
  return out;
}

/** 剥掉注释（只剥整行 `//` 与块注释，够用：这里找的是 SQL 语句，不是散文）。 */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/(^|\s)\/\/.*$/, '$1'))
    .join('\n');
}

/**
 * 找「这一处会写 `users.role`」的证据。
 *
 * ⚠ 不能用「搜 `SET role =`」：admin.js 的 SET 子句是**动态拼**的（`setField('role', …)` 往
 * `sets[]` 里塞 `role = $n`）。所以判据取**写面的入口**：
 *   - `'role'` 作为**可更新字段名**出现（白名单 / `setField('role'` / `Object.hasOwn(updates,'role')`）；
 *   - 或字面量 SQL `SET … role =`（万一将来有人改成静态 SQL，也能抓到）。
 * 读侧（`SELECT … role`、`WHERE role = 'admin'`）不算写面，用 `^\s*(SELECT|FROM|WHERE|AND)` 上下文排除。
 */
function roleWriteSitesIn(rel, raw) {
  const code = stripComments(raw);
  const hits = [];
  const lines = code.split('\n');
  lines.forEach((line, i) => {
    const isStaticSet = /\bSET\b[^;]*\brole\s*=/.test(line);
    const isFieldName = /'role'/.test(line) || /"role"/.test(line);
    if (!isStaticSet && !isFieldName) return;
    // 读侧：`SELECT … role` / `WHERE role = …` / `count(*) … role = 'admin'`
    if (!isStaticSet && /\b(SELECT|FROM|WHERE|AND|OR)\b[^']*'role'/.test(line)) return;
    if (!isStaticSet && /\brole\s*=\s*'admin'/.test(line)) return;
    hits.push(`${rel}:${i + 1}`);
  });
  return hits;
}

test('#648-D 裁决：写 `users.role` 的地方只有 admin 那条 UPDATE（OIDC 不同步 role）', () => {
  const files = walk(SRC);
  const hits = files.flatMap((abs) => roleWriteSitesIn(path.relative(SRC, abs).split(path.sep).join('/'), fs.readFileSync(abs, 'utf8')));

  const nonAdmin = hits.filter((h) => !h.startsWith('admin.js:'));
  assert.deepEqual(nonAdmin, [],
    `除 admin.js 外不得有任何文件写 users.role（裁决 2026-11-30：role 本地指派，不从 OIDC claim 同步）。`
    + ` 实际命中：${JSON.stringify(nonAdmin)}`);

  // 「本地指派这条路还在」要钉**具体入口**，不能只钉「admin.js 里还有命中」。
  // 切片 1（迁移 0064）后 SET 子句写的是真列 `role_id`（不是角色名），审计继续记角色名（`auditAfter.role`）
  // ⇒ 这里钉的两处：① `role_id` 进 SET 子句的那一步；② `auditAfter.role` 写角色名（台账口径不变）。
  const adminSrc = fs.readFileSync(path.join(SRC, 'admin.js'), 'utf8');
  assert.match(adminSrc, /assignments\.push\(`role_id = \$\$\{params\.length\}`\)/,
    'admin.js 必须保留 `assignments.push(`role_id = $n`)`——那是「role 由平台本地指派」的唯一写入动作');
  assert.match(adminSrc, /auditAfter\.role = nextRole\.name/,
    'admin.js 的审计必须继续记角色名（`auditAfter.role = nextRole.name`）');
  assert.ok(hits.some((h) => h.startsWith('admin.js:')),
    `admin.js 里必须有 role 的写面命中（判据自检）。实际命中：${JSON.stringify(hits)}`);
});

test('#648-D 反向格：`auth.js`（登录/JIT 那条路）里不得出现写 role 的语句', () => {
  const raw = fs.readFileSync(path.join(SRC, 'auth.js'), 'utf8');
  assert.deepEqual(roleWriteSitesIn('auth.js', raw), [],
    'auth.js 是认证面：它只回答「你是谁」。写 role 意味着角色来源变成了 IdP/登录流程 —— 与裁决冲突');
});
