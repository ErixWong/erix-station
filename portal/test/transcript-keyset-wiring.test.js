// issue #338 P4：session transcript 分页游标的**源码级护栏**（三个方向都钉）。
//
// 为什么行为用例不够：这条缺陷的三种回退形态都能让「只看条数/只看集合」的用例假绿，而且
// 三种回退分散在三个文件里（SQL 谓词 / http 透传 / agentd 回传）——改任何一处都只有**跨文件**
// 的端到端用例才红，本地跑单文件时看不见。所以照 `transcript-fold-wiring.test.js` 的先例，
// 对源码本身下断言：
//   ① `internal.js#getSessionTranscript`：必须走与引擎 `load()` **同一条**合并读面
//      （`readLedgerRows`），游标由 **两段** 拼成（`<round>:<append_seq>`，= 行身份），
//      且 `append_seq` 不得漏进返回集；
//   ② `http.js`：游标必须**原样字符串透传** + 形态校验（`Number(...)` = NaN = 第二页从头重读 = 死循环）；
//   ③ `agentd.js`：回传必须 `encodeURIComponent`，且分页循环不能被改成单页。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../src');
const readSrc = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');
const readRunner = (rel) => fs.readFileSync(path.join(HERE, '../../runner', rel), 'utf8');

/** 取出某个顶层声明的函数体（到下一个顶层 `export` 为止）；取不到就红，避免护栏空转。 */
function functionBody(src, header, file) {
  const index = src.indexOf(header);
  assert.ok(index >= 0, `${file} 应包含「${header}」`);
  const rest = src.slice(index + header.length);
  const nextExport = rest.search(/\nexport /);
  return nextExport < 0 ? rest : rest.slice(0, nextExport);
}

test('#338 ①（#1350 finding 1 改口径）：`getSessionTranscript` 走共用合并读面，分页在 JS 侧按行身份切', () => {
  const body = functionBody(readSrc('internal.js'), 'export async function getSessionTranscript(', 'internal.js');

  // 旧口径（一条 `UNION ALL … ORDER BY round, append_seq`）已退役：按 `(round, append_seq)` 排序在
  // **崩溃窗口里与上游 0.44 不一致**（崩溃轮的正文行落盘最早、但宿主随后补写的 `:input:`/`:settle:`
  // /cancel 行轮号更小 ⇒ 排到正文之前 ⇒ 引擎看到尾部悬空 `tool_use` 会重跑）。
  // 现在两个读面共用 `transcript-store.js#readLedgerRows`（= `readRoundRows` + `selectMessageRows`
  // + `transcript-channels.js#mergeChannelRows` 的上游插值口径）。
  assert.match(body, /await readLedgerRows\(pool, key\)/,
    '本端点必须走与引擎 `load()` 同一条合并读面（自己写一份 UNION = 第二把尺，#1350 finding 1）');
  assert.match(body, /paginateLedgerRows\(ledger, \{ limit: lim, cursor \}\)/,
    '分页必须合并在**同一件**里（`paginateLedgerRows`）：合并后的行序不是 `(round, append_seq)` 单调');
  // 反方向：本端点不许再自己开一份读面 / 投影（评审 finding 3 把 `jsonb_strip_nulls` 一并带掉了）。
  assert.doesNotMatch(body, /UNION ALL|FROM transcript_messages|jsonb_strip_nulls|ORDER BY round ASC/,
    '端点里不得再开第二条通道 SQL 或第二份物化投影（递归剥 null 会碎 `message` 内嵌的 null）');
  assert.doesNotMatch(body, /AND round > \$2\b/, '旧谓词 `AND round > $2` 已退役（严格大于 ⇒ 丢同 round 后继行）');
  // 评审 #1350 复审新增 should-fix：两条通道读必须在同一个只读快照里（两条 autocommit SELECT 会读到混合快照）。
  assert.match(body, /BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY/,
    'getSessionTranscript 必须在单一 REPEATABLE READ 只读事务里读轮通道与 messages 通道');
  assert.match(body, /client\.release\?\.\(\)/, '连接必须归还（finally release）');
});

test('#338 ①：`next_cursor` 由 round 与 append_seq 两段拼成（游标 = 行身份），且 append_seq 不进返回集', () => {
  const cursorBody = functionBody(readSrc('internal.js'), 'function ledgerRowCursor(row) {', 'internal.js');
  const body = functionBody(readSrc('internal.js'), 'export async function getSessionTranscript(', 'internal.js');

  // 两段拼接：模板串 `${round}:${String(seq)}`（形态 `<round>:<append_seq>`，http.js 的正则与
  // agentd 的翻页循环都不靠这个形状）。
  assert.match(cursorBody, /`\$\{round\}:\$\{String\(seq\)\}`/,
    '游标必须由 (round, append_seq) 两段拼成——只回 round 会让同 round 行被重读');
  // 行定位 + 游标行缺席时按**合并后顺序**取第一条 append_seq 严格大于游标 seq 的行（BigInt 比较；
  // 评审 #1350 复审：不再退回 `(round, seq)` keyset —— 合并顺序不是 (round, append_seq) 单调）。
  const pageBody = functionBody(readSrc('internal.js'), 'function paginateLedgerRows(rows,', 'internal.js');
  assert.match(pageBody, /ledgerRowCursor\(row\) === needle/, '游标命中行身份 ⇒ 从下一行接着切（不重行）');
  assert.match(pageBody, /compareAppendSeq\(seq, curSeq\)/,
    '游标行不在账本里时按合并顺序比较 append_seq（BigInt，防 >2^53 精度折叠；不静默从头）');
  assert.doesNotMatch(pageBody, /round > roundC/,
    '旧的 (round, append_seq) keyset 比较已退役（合并顺序不是该序单调）');
  // 终止性：只有「本页没取到行」才 null（取到行就给游标，允许一轮跳页）。
  assert.match(pageBody, /nextCursor: page\.length === 0 \? null : ledgerRowCursor\(last\)/,
    '空页才 null；非空页必须给游标');
  // 0.23 契约：append_seq 是分页内部列（非可枚举挂在行上），绝不进 record。
  assert.match(body, /return \{ records: page, next_cursor: nextCursor \};/, '返回集就是分页后的行');
  assert.doesNotMatch(body, /\.\.\.r\.append_seq|append_seq:.*record/, 'records 不得展开/附上 append_seq');
});

test('#338 ②：`http.js` 原样透传游标 + 形态校验（绝不 Number()）', () => {
  const src = readSrc('http.js');
  const idx = src.indexOf('internal.getSessionTranscript(ctx.pool');
  assert.ok(idx >= 0, 'http.js 应仍调用 internal.getSessionTranscript');
  const window = src.slice(Math.max(0, idx - 900), idx + 200);

  assert.match(window, /\/\^\[0-9\]\+:\[0-9\]\+\$\//,
    '游标形态校验 `^[0-9]+:[0-9]+$` 必须在（非法 ⇒ 400 validation_failed + details.field=cursor）');
  assert.match(window, /details:\s*\{\s*field:\s*'cursor'\s*\}/, '400 必须带 details.field=cursor');
  assert.doesNotMatch(window, /Number\([^)]*cursor[^)]*\)/,
    '绝不 Number(cursor)——`"1:1070"` → NaN ⇒ 第二页从头重读 ⇒ agentd 死循环');
  assert.doesNotMatch(window, /cursor\s*\?\s*Number/, '同上：旧的 `cursor ? Number(cursor) : null` 已退役');
});

test('#338 ③：`agentd.js` 的 load 回传 encodeURIComponent，且分页循环仍在（不是单页）', () => {
  const src = readRunner('agentd.js');
  // #501：分页循环从 `case 'load'` 抽到了 `fetchAllTranscriptRecords`（`load` 与 `loadRawRows` 共用
  // 同一条读路径）⇒ 锚点改指 helper；下面「翻页不得退化成单页 / 游标不许 Number()」的断言一条不少。
  const idx = src.indexOf('async function fetchAllTranscriptRecords(');
  assert.ok(idx >= 0, 'agentd.js 应仍有 fetchAllTranscriptRecords（#501 后分页读的唯一实现点）');
  const body = src.slice(idx, idx + 2400);

  assert.match(body, /cursor=\$\{encodeURIComponent\(cursor\)\}/,
    '回传游标必须 encodeURIComponent（`:` 在 query 里要编码成 %3A）');
  assert.doesNotMatch(body, /cursor=\$\{cursor\}/, '裸插值已退役（encodeURIComponent 是契约的一部分）');
  assert.doesNotMatch(body, /Number\(cursor\)/, '绝不 Number(cursor)');
  assert.match(body, /for \(;;\)/, '分页循环必须还在（只取一页 ⇒ 大账本丢页）');
  assert.match(body, /if \(cursor == null\) break;/, '循环的终止条件仍是 next_cursor == null');
  // 纯可观测日志：分页真的发生过才记一条（不是 run event）。
  assert.match(body, /log\('warn', 'transcript load paged'/, 'pages > 1 的 warn 日志（纯可观测，零新事件类型）');

  // #501：两根探针共用这一条读路径 ⇒ 两边都必须委派给 helper，不许各自留一份翻页实现。
  for (const method of ['load', 'loadRawRows']) {
    const at = src.indexOf(`case '${method}': {`);
    assert.ok(at >= 0, `agentd.js 应仍有 case '${method}'`);
    const next = src.indexOf("case '", at + `case '${method}': {`.length);
    const branch = src.slice(at, next > at ? next : at + 2400);
    // issue #1288 评审 #2：第一参是**写者身份** `w` 而不是 `ctx`。传 ctx 时子读到的是父的账本
    // （`fetchAllTranscriptRecords` 用它算 session key、`?run_id=` 与 claimToken）。
    // 「委派同一个 helper」这条原意一个字没松，只是把「带谁的身份」也钉住了。
    assert.match(branch, /return fetchAllTranscriptRecords\(w, args, \{ request \}\);/,
      `case '${method}' 必须委派 fetchAllTranscriptRecords，且第一参是写者身份 w（同源 = 同一段代码，不是两份抄写）`);
  }
});
