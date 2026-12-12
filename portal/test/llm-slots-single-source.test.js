/**
 * 防漂移闸：「槽位 → 允许的模型类型」这张表**只有一个真源**（issue #1091）。
 *
 * 背景：这条判据（对话类 = `text` 或 `vision`，口径来自 issue #1048 / PR #1040）在仓库里曾有
 * **4 份独立字面量副本 / 7 个判定点**（后端 `src/llm.js` 的开户路径与改配路径、
 * `frontend/src/components/UserLlmPane.vue`、`frontend/src/views/AdminUsersView.vue`、
 * `integration/login-case-e2e.mjs`），#1048 那一单就漏过 e2e 那份。现在四处全部 import
 * `portal/shared/llm-slots.js`，本文件钉住它不再漂。
 *
 * 三件事，全部是**可机械判定的事实**（全局规矩：不写脚本去审文本语义）：
 *   1. 单源的字面取值与两个谓词函数的返回值；
 *   2. 那个「text + vision 的数组字面量」在全仓源码里只出现在单源文件一次（其余文件计数为 0）；
 *   3. 四个消费点文件里确实各有一行 import 了单源（后端/e2e 走 `../shared/llm-slots.js`，
 *      前端走 `@shared/llm-slots` 别名），并且 `llm.js` 的 `MAIN_SLOT_MODEL_TYPES` 与单源
 *      是**同一个引用**（引用相等，不是「又抄了一份取值相同的」）。
 *
 * ⚠ 本文件里出现的 `text` / `vision` 都以**常量插值**参与拼接，绝不打成那个数组字面量——
 * 否则第 2 条会把自己算进命中数（这正是范本 `macro-kinds-single-source.test.js` 用正则拼接的原因）。
 * 写法照 `portal/test/macro-kinds-single-source.test.js`：纯静态、不需要 DB。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORTAL = resolve(HERE, '..');
const REPO = resolve(PORTAL, '..');
const SHARED_REL = 'shared/llm-slots.js';
const read = (rel) => readFileSync(resolve(PORTAL, rel), 'utf8');

// 判据取值在本文件里只以这两个常量出现（见文件头 ⚠）。
const TYPE_TEXT = 'text';
const TYPE_VISION = 'vision';
const TYPE_EMBEDDING = 'embedding';

/** 要禁止外泄的数组字面量（由常量插值拼出，所以本文件自身不含这个串）。 */
const ENUM_ARRAY_NEEDLE = `['${TYPE_TEXT}', '${TYPE_VISION}']`;
const esc = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 宽松版：空格可有可无、引号单双反引号都算——把那份判据换个写法再复制一份出去，也照样抓到。 */
const ENUM_ARRAY_RE = `\\[\\s*['"\`]${esc(TYPE_TEXT)}['"\`]\\s*,\\s*['"\`]${esc(TYPE_VISION)}['"\`]\\s*\\]`;

/** 消费点：四个文件各自 import 单源的写法（前端是 vite/tsconfig 别名，后端与 e2e 是相对路径）。 */
const CONSUMERS = Object.freeze([
  { rel: 'src/llm.js', names: 'SLOT_MODEL_TYPES, slotAcceptsType, slotRequiresToolCalling' },
  { rel: 'frontend/src/components/UserLlmPane.vue', names: 'SLOT_MODEL_TYPES' },
  { rel: 'frontend/src/views/AdminUsersView.vue', names: 'SLOT_MODEL_TYPES' },
  { rel: 'integration/login-case-e2e.mjs', names: 'SLOT_MODEL_TYPES' },
]);
const CONSUMER_IMPORT_RE = /import\s*\{([^}]*)\}\s*from\s*['"](?:@shared\/llm-slots|\.{1,2}\/(?:\.\.\/)*shared\/llm-slots\.js)['"]/;

/** 旧副本名：这些声明除 `llm.js` 的 re-export 外不许在任何文件里重新出现（捕获右侧取值以便钉死）。 */
const OLD_LOCAL_DECL_RE = /\b(?:const|let|var)\s+(?:MAIN_MODEL_TYPES|MAIN_SLOT_MODEL_TYPES|mainTypes)\b\s*=\s*([^;]{0,60})/g;

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'target', 'vendor', 'out']);
const SOURCE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.tsx', '.vue']);

/** 扫全仓源码文件：点目录（`.git`/`.runs` 等运行产物）与 vendor 类目录一律跳过。 */
function collectSourceFiles(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      collectSourceFiles(full, acc);
    } else if (entry.isFile() && SOURCE_EXT.has(extname(entry.name).toLowerCase())) {
      acc.push(full);
    }
  }
  return acc;
}

const countNeedle = (text, needle) => text.split(needle).length - 1;

const slots = await import(resolve(PORTAL, SHARED_REL));
const { SLOT_MODEL_TYPES, slotAcceptsType, slotRequiresToolCalling } = slots;
const llm = await import(resolve(PORTAL, 'src/llm.js'));

test('单源的字面取值：main=text/vision，embedding=embedding，vision=vision', () => {
  assert.deepEqual(
    SLOT_MODEL_TYPES,
    { main: [TYPE_TEXT, TYPE_VISION], embedding: [TYPE_EMBEDDING], vision: [TYPE_VISION] },
    '槽位取值表漂了（口径来自 issue #1048 / PR #1040）',
  );
  assert.deepEqual(Object.keys(SLOT_MODEL_TYPES).sort(), [TYPE_EMBEDDING, 'main', 'vision'], '槽位集合只能有 main/embedding/vision');
  assert.ok(Object.isFrozen(SLOT_MODEL_TYPES), 'SLOT_MODEL_TYPES 必须 Object.freeze（shared 纪律）');
  for (const [slot, types] of Object.entries(SLOT_MODEL_TYPES)) {
    assert.ok(Object.isFrozen(types), `SLOT_MODEL_TYPES.${slot} 必须也冻结，否则消费点能就地改它`);
    assert.ok(Array.isArray(types) && types.length > 0, `SLOT_MODEL_TYPES.${slot} 必须是非空数组`);
  }
});

test('谓词的取值：slotAcceptsType / slotRequiresToolCalling', () => {
  assert.equal(slotAcceptsType('main', TYPE_VISION), true, 'main 槽必须接受 vision（#1048 的产品口径）');
  assert.equal(slotAcceptsType('main', TYPE_TEXT), true);
  assert.equal(slotAcceptsType('embedding', TYPE_TEXT), false, 'embedding 槽不接受 text');
  assert.equal(slotAcceptsType('embedding', TYPE_EMBEDDING), true);
  assert.equal(slotAcceptsType('vision', TYPE_VISION), true);
  assert.equal(slotAcceptsType('vision', TYPE_TEXT), false, 'vision 专用槽不接受 text');
  assert.equal(slotAcceptsType('main', TYPE_EMBEDDING), false, 'main 槽不接受 embedding（改配路径要拒）');
  assert.equal(slotRequiresToolCalling('main'), true);
  assert.equal(slotRequiresToolCalling('vision'), false);
  assert.equal(slotRequiresToolCalling(TYPE_EMBEDDING), false);
});

test('数组字面量全仓只在 portal/shared/llm-slots.js 出现一次（其余文件计数为 0）', () => {
  const files = collectSourceFiles(REPO);
  assert.ok(files.length > 50, `扫描没拿到足够的源码文件（拿到 ${files.length}），扫描根或跳过规则有问题`);
  const sharedAbs = resolve(PORTAL, SHARED_REL);
  const looseRe = new RegExp(ENUM_ARRAY_RE, 'g');
  const offenders = [];
  let sharedHits = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const strict = countNeedle(text, ENUM_ARRAY_NEEDLE);
    const loose = (text.match(looseRe) ?? []).length;
    if (file === sharedAbs) {
      sharedHits = strict;
      // 宽松版必须与严格版同数：否则存在「换个空格/引号写法」的第二份副本。
      assert.equal(loose, strict, `${SHARED_REL}: 宽松匹配（${loose}）与严格匹配（${strict}）不同数，说明有第二份写法变体`);
    } else if (strict !== 0 || loose !== 0) {
      offenders.push(`${file.slice(REPO.length + 1)}: 严格 ${strict} / 宽松 ${loose}`);
    }
  }
  assert.equal(sharedHits, 1, `${SHARED_REL} 里那个数组字面量必须恰好出现一次（实际 ${sharedHits}）`);
  assert.deepEqual(offenders, [], '这些地方又抄了一份判据字面量，应当 import 单源');
});

test('四个消费点文件各自 import 了单源，并且没有再声明本地副本', () => {
  for (const { rel, names } of CONSUMERS) {
    const source = read(rel);
    const matched = source.match(CONSUMER_IMPORT_RE);
    assert.ok(matched, `${rel}: 没找到 import 单源的那一行（@shared/llm-slots 或 ../shared/llm-slots.js）`);
    for (const name of names.split(',').map((x) => x.trim())) {
      assert.ok(matched[1].includes(name), `${rel}: import 的说明符里缺 ${name}`);
    }
    const decls = [...source.matchAll(OLD_LOCAL_DECL_RE)].map((m) => m[1].trim());
    if (rel === 'src/llm.js') {
      // 唯一允许的例外：保留导出名的 re-export，取值必须来自单源本身。
      assert.deepEqual(decls, ['SLOT_MODEL_TYPES.main'],
        'llm.js: 只允许 `export const MAIN_SLOT_MODEL_TYPES = SLOT_MODEL_TYPES.main;` 这一处声明（导出名保留，但取值必须来自单源）');
    } else {
      assert.deepEqual(decls, [], `${rel}: 又出现本地副本声明 ${JSON.stringify(decls)}，判据只能来自单源`);
    }
  }
});

test('llm.js 的 MAIN_SLOT_MODEL_TYPES 与单源是同一个引用（不是又抄了一份相同取值）', () => {
  assert.equal(llm.MAIN_SLOT_MODEL_TYPES, SLOT_MODEL_TYPES.main);
  assert.deepEqual(llm.MAIN_SLOT_MODEL_TYPES, [TYPE_TEXT, TYPE_VISION]);
});

test('单源保持零依赖：文件里不许出现任何 import（vite 要原样打进浏览器包）', () => {
  assert.equal(/^\s*import\s/m.test(read(SHARED_REL)), false, `${SHARED_REL} 不许 import 任何东西`);
});
