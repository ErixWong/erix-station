import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ─────────────────────────────────────────────────────────────────────────────
// issue #1303 T10（评审二轮 HIGH-1）：**SQL 里引用的列必须真的在库里**。
//
// 为什么需要这么一条闸：T10 的投递器曾在「用户输入优先」那道闸门里写 `queued_inputs.delivered_run_id`，
// 而那一列**不存在**——`delivered_run_id` 是**推送帧**里的字段名（`notifyQueueUpdate` 的参数），库里那一列
// 叫 `queued_inputs.run_id`（`deploy/migrations/0024-queued-inputs.sql`）。真库里 Postgres 报
// `42703 column ... does not exist`，而投递是 best-effort（异常被 catch 成 `{blocked:'deliver_error'}`）
// ⇒ 通知从此**永远投不出去**，界面与日志都毫无线索：单测用假池，假池不会拒绝一个不存在的列。
// 同类的还有一处 `runs.finished_at`（库里是 `ended_at`）——同一个错误形状，两个实例。
//
// 为什么静态判而不是连真库：本仓单测不依赖 Postgres（连库要 docker + 迁移头），而这条判据要**每次改
// SQL 都跑到**。可静态判定的部分正好覆盖这一型：限定名 `别名.列`（别名从同一条语句里的
// `FROM/JOIN/UPDATE <表> [AS] <别名>` 绑定，且该表必须在库里存在）与 `INSERT INTO <表> (列…)` 的清单。
// 逐语句取别名（不是逐文件）：同一个字母在不同语句里指不同表（`c` 在丢弃语句里是 chat_sessions、
// 在容器闸里是 containers），按文件绑定会自己骗自己。
// ─────────────────────────────────────────────────────────────────────────────
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const MIG_DIR = path.join(REPO, 'deploy/migrations');

const CONSTRAINT_START = /^(CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE|LIKE|EXCLUSION)\b/i;

const stripComments = (sql) => sql
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/(^|\s)--[^\n]*/g, '$1');          // 行注释：只在行首或空白后剥（`'--x'` 这种串里的不动）

/** 顶层逗号切分（括号内、引号内的逗号不算）。 */
function splitTopLevel(body) {
  const parts = [];
  let depth = 0; let quote = null; let cur = '';
  for (const ch of body) {
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

function columnsOfCreate(body) {
  const cols = new Set();
  for (const piece of splitTopLevel(body)) {
    const m = piece.trim().match(/^["`]?(\w+)["`]?\s/);
    if (!m || CONSTRAINT_START.test(m[1] + ' ')) continue;
    cols.add(m[1]);
  }
  return cols;
}

/** schema.sql（冻结 baseline）+ 全部迁移 ⇒ 每张表的列集合（迁移加的列也算，按文件顺序叠加）。 */
function buildColumnMap() {
  const map = new Map();
  const sources = [path.join(REPO, 'docs/data/schema.sql'),
    ...fs.readdirSync(MIG_DIR).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort().map((f) => path.join(MIG_DIR, f))];
  for (const file of sources) {
    const sql = stripComments(fs.readFileSync(file, 'utf8'));
    const create = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([\w.]+)["`]?\s*\(/gi;
    let m;
    const bodies = [];
    while ((m = create.exec(sql))) {
      const open = m.index + m[0].length - 1;
      let depth = 0; let i = open;
      for (; i < sql.length; i += 1) {
        if (sql[i] === '(') depth += 1;
        else if (sql[i] === ')') { depth -= 1; if (depth === 0) break; }
      }
      bodies.push([m[1], sql.slice(open + 1, i)]);
    }
    for (const [table, body] of bodies) {
      const key = table.includes('.') ? table.slice(table.indexOf('.') + 1) : table;
      if (!map.has(key)) map.set(key, new Set());
      for (const c of columnsOfCreate(body)) map.get(key).add(c);
    }
    let lastAlter = null;
    for (const line of sql.split('\n')) {
      const at = line.match(/\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?([\w.]+)["`]?/i);
      if (at) lastAlter = at[1].includes('.') ? at[1].slice(at[1].indexOf('.') + 1) : at[1];
      const ac = line.match(/\bADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?/i);
      if (ac && lastAlter) {
        if (!map.has(lastAlter)) map.set(lastAlter, new Set());
        map.get(lastAlter).add(ac[1]);
      }
    }
  }
  return map;
}

const COLUMNS = buildColumnMap();

/** 把语句里的 `${CONST}` 换成模块内常量值（本仓的表名都是 `const X = 'table'` 字面量）。 */
function makeInterpolator(src) {
  const consts = {};
  for (const m of src.matchAll(/(?:^|\n)\s*(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*=\s*'([\w.]+)'/g)) consts[m[1]] = m[2];
  return (text) => text.replace(/\$\{(\w+)\s*\}/g, (all, name) => (consts[name] ?? all));
}

const SQL_KEYWORDS = new Set(['where', 'on', 'join', 'set', 'limit', 'order', 'group', 'values', 'select',
  'from', 'inner', 'left', 'right', 'full', 'outer', 'cross', 'using', 'as', 'and', 'or', 'not', 'returning',
  'into', 'update', 'insert', 'delete', 'having', 'union', 'distinct', 'case', 'when', 'then', 'else', 'end',
  'exists', 'in', 'is', 'null', 'asc', 'desc', 'offset', 'fetch', 'with', 'recursive', 'conflict', 'nothing',
  'do', 'nothing', 'begin', 'commit']);

/** 一条语句内的「别名 → 真表」绑定（表必须在库里，否则是 CTE/子查询别名 ⇒ 不判）。 */
function aliasBindings(text) {
  const bindings = new Map();
  const re = /\b(?:FROM|JOIN|UPDATE)\s+["`]?(\w+)["`]?(?:\s+(?:AS\s+)?([a-z_][\w]*))?/gi;
  for (const m of text.matchAll(re)) {
    const table = m[1];
    if (!COLUMNS.has(table)) continue;
    bindings.set(table, table);
    if (m[2] && !SQL_KEYWORDS.has(m[2].toLowerCase())) bindings.set(m[2].toLowerCase(), table);
  }
  return bindings;
}

/** 抽出源码里「看起来是 SQL」的模板字面量（逐条语句，不跨语句混别名）。 */
function sqlStatements(src) {
  const interpolate = makeInterpolator(src);
  const out = [];
  for (const m of src.matchAll(/`([\s\S]*?)`/g)) {
    const raw = m[1];
    if (!/\b(SELECT|UPDATE|INSERT\s+INTO|DELETE\s+FROM)\b/i.test(raw)) continue;
    out.push({ text: interpolate(raw), at: m.index });
  }
  return out;
}

function findViolations(src, label) {
  const bad = [];
  for (const stmt of sqlStatements(src)) {
    const bindings = aliasBindings(stmt.text);
    for (const m of stmt.text.matchAll(/\b([a-z_][\w]*)\.([a-z_][\w]*)(\s*\()?/gi)) {
      if (m[3]) continue;                                  // `x.y(` 是函数调用，不是列
      const table = bindings.get(m[1].toLowerCase());
      if (!table) continue;
      const col = m[2].toLowerCase();
      if (COLUMNS.get(table).has(col)) continue;
      const near = [...COLUMNS.get(table)].filter((c) => c.slice(0, 4) === col.slice(0, 4)).join(', ') || '无';
      bad.push(`${label}: ${m[1]}.${col} —— 库里 ${table} 没有这一列（同前缀的列：${near}）`
        + ` ⟵ …${stmt.text.slice(Math.max(0, m.index - 70), m.index + 30).replace(/\s+/g, ' ')}…`);
    }
    for (const ins of stmt.text.matchAll(/\bINSERT\s+INTO\s+["`]?(\w+)["`]?\s*\(([^)]*)\)/gi)) {
      if (!COLUMNS.has(ins[1])) continue;
      for (const c of ins[2].split(',').map((x) => x.trim().replace(/["`]/g, '')).filter((x) => /^\w+$/.test(x))) {
        if (!COLUMNS.get(ins[1]).has(c)) bad.push(`${label}: INSERT INTO ${ins[1]} 写了不存在的列 ${c}`);
      }
    }
  }
  return bad;
}

const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
/** 只取某个函数的源码（internal.js 太大，整文件扫会把别人的语句拖进来）。 */
function fnSource(src, name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) return '';
  const j = src.indexOf('\n}', i);
  return src.slice(i, j < 0 ? src.length : j);
}

test('前置：列集合真的建起来了（关键表与迁移加的列都在，否则这条闸是空转）', () => {
  assert.ok(COLUMNS.get('queued_inputs')?.has('run_id'), 'queued_inputs.run_id 必须被登记（0024）');
  assert.ok(!COLUMNS.get('queued_inputs')?.has('delivered_run_id'),
    'queued_inputs **没有** delivered_run_id —— 那只是推送帧里的字段名，本条闸要抓的就是它');
  assert.ok(COLUMNS.get('runs')?.has('ended_at'), 'runs.ended_at（没有 finished_at）');
  assert.ok(!COLUMNS.get('runs')?.has('finished_at'));
  assert.ok(COLUMNS.get('runs')?.has('trigger_kind') && COLUMNS.get('runs')?.has('termination'));
  assert.ok(COLUMNS.get('runs')?.has('background'), '0073 加的 runs.background 必须被登记');
  assert.ok(COLUMNS.get('chat_sessions')?.has('notify_blocked_at'), '0073 加的 notify_blocked_at 必须被登记');
  assert.ok(COLUMNS.get('chat_sessions')?.has('parent_session_id') && COLUMNS.get('chat_sessions')?.has('user_id'));
  assert.ok(COLUMNS.get('subagent_run_notifications')?.has('delivery_nonce'), '0073 的 delivery_nonce 必须被登记');
  assert.ok(COLUMNS.get('containers')?.has('revoked_at') && COLUMNS.get('queued_inputs')?.has('interrupted_run_id'));
  assert.ok(COLUMNS.get('users')?.has('status') && COLUMNS.get('messages')?.has('synthetic'));
});

test('T10 的 SQL 里每一个限定名都指向库里真存在的列（HIGH-1 是永久静默，只能这样钉）', () => {
  const files = [
    'portal/src/subagent-notify.js',
    'portal/src/sessions.js',
    'portal/src/queued-inputs.js',
    'portal/src/offboarding.js',
  ];
  const bad = [];
  for (const f of files) bad.push(...findViolations(read(f), f));
  const internal = read('portal/src/internal.js');
  for (const fn of ['retryUserQueueForNoticeSession', 'deliverSubagentNotificationsAfterRun']) {
    const src = fnSource(internal, fn);
    assert.ok(src.length > 50, `${fn} 没取到源码`);
    bad.push(...findViolations(src, `internal.js#${fn}`));
  }
  assert.deepEqual(bad, [], bad.join('\n'));
});

test('反向自证：把 delivered_run_id 塞回投递器，这条闸必须报（否则上面的绿是空的）', () => {
  const src = read('portal/src/subagent-notify.js');
  const mutated = src.replace(
    "ORDER BY CASE q.kind WHEN 'steer' THEN 0 ELSE 1 END, q.position",
    "ORDER BY CASE q.kind WHEN 'steer' THEN 0 ELSE 1 END, q.delivered_run_id");
  assert.notEqual(mutated, src, '变异锚点必须命中');
  const bad = findViolations(mutated, 'mutant');
  assert.equal(bad.length, 1, bad.join('\n'));
  assert.match(bad[0], /q\.delivered_run_id/);
  assert.match(bad[0], /queued_inputs 没有这一列/);
});

test('反向自证 2：逐语句绑别名——同一个字母在不同语句里指不同表不许互相顶包', () => {
  // `c` 在丢弃语句里是 chat_sessions，在容器闸里是 containers。按文件绑别名会把两种引用搅在一起，
  // 于是「真库里根本不成立的那一型」反而被判成合法（自证：这条报出的是 containers 没有 parent_session_id）。
  const synthetic = 'const q = `SELECT 1 FROM containers c WHERE c.parent_session_id = $1`;';
  const bad = findViolations(synthetic, 'synthetic');
  assert.equal(bad.length, 1, bad.join('\n'));
  assert.match(bad[0], /containers 没有这一列/);
});
