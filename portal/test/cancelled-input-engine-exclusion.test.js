// issue #346 跨文件接线护栏：「引擎侧隐藏被取消的用户输入」这一条谓词必须有**两个读面、一份文本**。
//
// 为什么必须钉跨文件（真机现验过的漏法）：只给站内 store 适配器 `readRoundRows()` 加过滤时，
// `load()` 已经看不到那句了，真机第二个 run 却**照样跑了 `sleep 60`**——因为 erix-agent 0.23+ 的
// runner 在 FDE 容器里经 `agentd` 打内部端点 `internal.js#getSessionTranscript()` 取 resume 上下文，
// 那条 SQL 根本不经过 store。「探针看到的账本 ≠ 引擎实际看到的上文」正是本单最容易假绿的形状。
// 所以：① 谓词只允许有一份（导出常量）；② 两个读面都必须引用它；③ 界面投影面必须**不**引用它。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CANCELLED_INPUT_ENGINE_EXCLUSION } from '../src/transcript-store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (rel) => fs.readFileSync(path.join(HERE, '../src', rel), 'utf8');
function functionBody(src, header, file) {
  const index = src.indexOf(header);
  assert.ok(index >= 0, `${file} 应包含「${header}」`);
  const rest = src.slice(index + header.length);
  const nextExport = rest.search(/\nexport /);
  return nextExport < 0 ? rest : rest.slice(0, nextExport);
}

test('#346 ①：谓词是导出的单一真相源（只认被标记的 :input: 行，保守到存量会话逐字不变）', () => {
  assert.equal(typeof CANCELLED_INPUT_ENGINE_EXCLUSION, 'string');
  const sql = CANCELLED_INPUT_ENGINE_EXCLUSION;
  assert.match(sql, /AND NOT EXISTS/, '必须是 NOT EXISTS 白名单式排除（而不是 JOIN 掉行，JOIN 会放大行数）');
  assert.match(sql, /m\.cancelled_at IS NOT NULL/, '只认删除标记非空的行');
  assert.match(sql, /split_part\(transcript_rounds\.dedup_key, ':input:', 2\)/,
    '只能从 dedupKey 的 `:input:` 段取 messageId（非 :input: 行 split_part 返回空串 ⇒ 永不误伤）');
  assert.match(sql, /m\.id::text/, 'uuid 与文本比较必须显式 ::text');
  // 谓词不得引用具体表别名以外的排序/分页列（否则两个读面的分页语义会被搅浑）
  assert.doesNotMatch(sql, /append_seq|ORDER BY|LIMIT/, '谓词只管排除行，不得夹带排序/分页');
});

test('#346 ②：站内 store 适配器 `readRoundRows` 引用常量（`load()` 与 `loadRawRows()` 因此同一本账）', () => {
  const body = functionBody(readSrc('transcript-store.js'), 'async function readRoundRows(', 'transcript-store.js');
  assert.match(body, /\$\{CANCELLED_INPUT_ENGINE_EXCLUSION\}/,
    'readRoundRows 必须插值引用导出常量（写死第二份文本迟早漂）');
  assert.doesNotMatch(body, /AND NOT EXISTS \(/, 'SQL 里不许再出现第二份硬编码 NOT EXISTS');
});

test('#346 ③（#1350 finding 1 改口径）：第二个读面 `getSessionTranscript` 直接复用 `readLedgerRows`（不重写谓词）', () => {
  const src = readSrc('internal.js');
  const body = functionBody(src, 'export async function getSessionTranscript(', 'internal.js');
  // 旧口径：本端点自己写一条 UNION SQL 并插值 `${CANCELLED_INPUT_ENGINE_EXCLUSION}`。
  // 新口径：整个读面（轮腿 + messages 腿 + 合并）就是 `transcript-store.js#readLedgerRows`，
  // 谓词只存在一处（`readRoundRows` 里）⇒ 本端点连「忘记插谓词」这个可能性都没了，
  // 也不可能这里插了、那里没插（两面同一本账，#501 的不变式多了一个消费者）。
  assert.match(src, /import \{ readLedgerRows \} from '\.\/transcript-store\.js'/,
    'internal.js 必须从 transcript-store 导入共用合并读面（不许本地重写一份）');
  assert.match(body, /await readLedgerRows\(pool, key\)/,
    'getSessionTranscript 必须走那一条读面——漏了它，真机第二个 run 会重做被取消的输入');
  // 反方向：这里不得出现第二份硬编码谓词，也不得回到旧的那条 UNION SQL。
  assert.doesNotMatch(body, /AND NOT EXISTS \(|CANCELLED_INPUT_ENGINE_EXCLUSION/,
    '端点里不许出现第二份取消谓词（无论是硬编码还是插常量）');
  assert.doesNotMatch(body, /LIMIT \$4/, '分页已移到 JS 侧，不得遗留旧 SQL 的 LIMIT 参数位');
});

test('#346 ④：界面投影面**故意不过滤**（人要看得见自己说过什么，删除线由 DTO 的 cancelled 承载）', () => {
  const sessions = readSrc('sessions.js');
  const view = readSrc('session-view.js');
  assert.doesNotMatch(sessions, /CANCELLED_INPUT_ENGINE_EXCLUSION/,
    '对话流投影（sessions.js）不得引用引擎侧排除谓词，否则被取消的那句在 UI 上消失');
  assert.doesNotMatch(view, /CANCELLED_INPUT_ENGINE_EXCLUSION/, '投影层同样不得引用');
  assert.match(view, /cancelled/, '投影层必须仍把标记带给 DTO');
});
