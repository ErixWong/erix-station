/**
 * 防漂移闸：「槽位 → 允许的模型类型」这张表**只有一个真源**（issue #1091，PR #1093 评审修复轮）。
 *
 * 背景：这条判据（对话类 = `text` 或 `vision`，口径来自 issue #1048 / PR #1040）在仓库里曾有
 * **4 份独立字面量副本 / 7 个判定点**（后端 `src/llm.js` 的开户路径与改配路径、
 * `frontend/src/components/UserLlmPane.vue`、`frontend/src/views/AdminUsersView.vue`、
 * `integration/login-case-e2e.mjs`），#1048 那一单就漏过 e2e 那份。
 *
 * 上一版只钉「import 在不在」与「死导出名在不在」，实测会被**语义副本**绕过：把判据改写成
 * `m.type === 'text' || m.type === 'vision'` 后 import 行仍在、本地常量声明也没有，本闸仍然全绿
 * ——即「import 了但没用」。所以本闸钉的是下面这些**可机械判定的事实**（全局规矩：闸只配管
 * 形状，不写脚本去审文本语义）：
 *   1. 单源的字面取值与两个谓词的返回值；
 *   2. 那个「text 与 vision 配对的数组字面量」全仓只在单源出现一次，且**正反两种顺序**都抓
 *      （把顺序打平也是一种副本）；
 *   3. 四个消费点文件各自 import 了单源（写法放宽：`@shared/llm-slots`、`@shared/llm-slots.js`、
 *      `../shared/llm-slots.js` 都算，花括号可跨行，也支持 `import * as ns` 命名空间写法）；
 *   4. 判据里**真的调用了**单源谓词：消费点不得再自己比 `model.type`（**比字面量、比变量都算**，
 *      只有 `=== undefined` 那种判存在的写法放行），且每个该处理的槽位都找得到一次
 *      `slotAcceptsType(`、总调用次数不低于该文件的下限；
 *   5. `DEDICATED_SLOT_KEYS` 是从表本身派生的（不是又抄一份专用槽名单），且未知槽位名一律
 *      显式抛错（不许退化成静默 false 或裸的 `Cannot read properties`）；
 *   6. `llm.js` 的死导出 `MAIN_SLOT_MODEL_TYPES` 已从导出面消失，且全仓没有任何旧本地声明；
 *   7. 单源保持零 import（vite 要原样打进浏览器包）。
 *
 * ⚠ 本文件里出现的 `text` / `vision` 都以**常量插值**参与拼接，绝不打成那个数组字面量——
 * 否则第 2 条会把自己算进命中数（这正是范本 `macro-kinds-single-source.test.js` 用正则拼接的原因）。
 * 同理，第 4 条的字面量类型清单也由常量拼出；写注释/报错文案时不要在 `MAIN_SLOT_MODEL_TYPES`
 * 这类旧名前面紧挨着写 `const `/`let `/`var `，否则会被第 6 条的声明扫描算成副本。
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

// 判据取值在本文件里只以这几个常量出现（见文件头 ⚠）。
const TYPE_TEXT = 'text';
const TYPE_VISION = 'vision';
const TYPE_EMBEDDING = 'embedding';
const SLOT_MAIN = 'main';
const SLOT_EMBEDDING = TYPE_EMBEDDING;
const SLOT_VISION = TYPE_VISION;
const MAIN_SLOTS = Object.freeze([SLOT_MAIN, SLOT_EMBEDDING, SLOT_VISION]);

/** 网关目录里出现过的全部模型类型（第 4 条禁「字面量比类型」时要用它拼候选清单）。 */
/** 网关目录里出现过的全部模型类型（第 4 条的形状禁比较之外，第 1 条还用它们钉「表不许溢出目录类型」）。 */
const ALL_GATEWAY_TYPES = [TYPE_TEXT, TYPE_EMBEDDING, TYPE_VISION, 'rerank', 'audio-tts', 'audio-stt', 'image-gen'];

const esc = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 要禁止外泄的数组字面量（由常量插值拼出，所以本文件自身不含这个串）。 */
const ENUM_ARRAY_NEEDLE = `['${TYPE_TEXT}', '${TYPE_VISION}']`;
/** 宽松版：空格可有可无、引号单双反引号都算——把那份判据换个写法再复制一份出去，也照样抓到。 */
const enumArraySource = (first, second) => `\\[\\s*['"\`]${esc(first)}['"\`]\\s*,\\s*['"\`]${esc(second)}['"\`]\\s*\\]`;
/** 顺序反过来也是一种副本：`vision` 在前、`text` 在后同样是那份主槽判据。 */
const ENUM_ARRAY_RE = enumArraySource(TYPE_TEXT, TYPE_VISION);
const ENUM_ARRAY_REVERSED_RE = enumArraySource(TYPE_VISION, TYPE_TEXT);

/** 消费点：四个文件各自 import 单源并使用谓词的义务（前端是 vite/tsconfig 别名，后端与 e2e 是相对路径）。 */
const CONSUMERS = Object.freeze([
  {
    // 后端：槽位是形参（开户与改配两条路径都把槽位名传进 validateSlotModel），所以 slots 留空，
    // 由单独一条断言钉形参式调用；SLOT_MODEL_TYPES 仍在 import 里——拼错误文案要用它的期望列表。
    rel: 'src/llm.js',
    names: 'SLOT_MODEL_TYPES, slotAcceptsType, slotRequiresToolCalling',
    slots: [],
    minCalls: 1,
  },
  {
    rel: 'frontend/src/components/UserLlmPane.vue',
    names: 'DEDICATED_SLOT_KEYS, slotAcceptsType',
    slots: MAIN_SLOTS,
    minCalls: 4, // 三个下拉 + 主模型回填（回填这一处最容易只改下拉漏掉）
  },
  {
    rel: 'frontend/src/views/AdminUsersView.vue',
    names: 'slotAcceptsType',
    slots: MAIN_SLOTS,
    minCalls: 4, // 开户 provider 过滤 + 主/embedding/vision 三个下拉
  },
  {
    rel: 'integration/login-case-e2e.mjs',
    names: 'slotAcceptsType',
    slots: Object.freeze([SLOT_MAIN]), // e2e 只挑主模型候选
    minCalls: 2, // provider 过滤 + model 挑选
  },
]);

/** 单源的合法说明符：前端别名（带不带 `.js` 都算）+ 后端/e2e 的相对路径（一层或多层 `../`）。 */
const SPECIFIER = '(?:@shared/llm-slots(?:\\.js)?|(?:\\.\\./)+shared/llm-slots\\.js|\\./shared/llm-slots\\.js)';
/** 具名 import：花括号允许跨行（prettier / eslint 会把长清单折成多行）。 */
const NAMED_IMPORT_RE = new RegExp(`import\\s*\\{([\\s\\S]*?)\\}\\s*from\\s*['"\`]${SPECIFIER}['"\`]`);
/** 命名空间 import：`import * as ns from '…llm-slots'`，此时改为要求文件里真的用到 `ns.xxx`。 */
const NS_IMPORT_RE = new RegExp(`import\\s*\\*\\s*as\\s+(\\w+)\\s+from\\s*['"\`]${SPECIFIER}['"\`]`);
/** 谓词调用的两种写法：字面量槽位，或把槽位当形参传进来（`src/llm.js` 就是这一种）。 */
const slotCallRe = (slot) => new RegExp(`slotAcceptsType\\(\\s*['"\`]${esc(slot)}['"\`]`);
const PARAM_CALL_RE = /slotAcceptsType\(\s*slot\b/;

/**
 * 消费点不得再自己比 `model.type`——判据只能来自单源谓词（第 4 条）。
 *
 * 为什么连「比到变量」也禁：`m.type === slot`（比到循环变量）这种写法只抓字面量的正则放得过，
 * 而它正是「槽名 == 类型名」那个假设的载体——在两个专用槽上它与谓词**今天等价**，
 * 所以行为测也照不出它，只有这条形状规则能挡住它回来（#1091 二轮评审的 blocking 项）。
 * 例外：`=== undefined` 这类判存在（`llm.js` 拼 provider 载荷在用），不是槽位判据。
 * 已知边界（宁可少咬也不误红）：`switch (model.type)`、`model['type'] === …`、以及拆成两行的比较，
 * 都在本正则之外；扫不到 `.jsx`/`.svelte` 以外的新文件类型时也得同步 `SOURCE_EXT`。
 *
 * ⚠ 不要改回 lookahead 写法：`[!=]==?` 会回溯——`===` 可以只吃掉 `==`，剩下的 `=`
 * 让 `(?!undefined)` 直接成立，于是 `=== undefined` 那个例外会被静默失效（实测过）。
 * 所以这里拓出右值再判。
 */
const TYPE_COMPARE_RE = /\.type\s*[!=]==?\s*([^\s)&|,;]+)/g;
/** 豁免的右值：判存在（`llm.js` 拼 provider 载荷在用），不是槽位判据。 */
const isExemptCompareRhs = (rhs) => rhs === 'undefined' || rhs === 'void';

/** 旧副本名：这些声明在全仓一律为 0（含 `llm.js`——它的 re-export 已在 #1091 修复轮删成死码）。 */
const OLD_LOCAL_DECL_RE = /\b(?:const|let|var)\s+(?:MAIN_MODEL_TYPES|MAIN_SLOT_MODEL_TYPES|mainTypes)\b\s*=\s*([^;]{0,60})/g;

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'target', 'vendor', 'out']);
const SOURCE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.tsx', '.jsx', '.vue']);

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
const relToRepo = (file) => file.slice(REPO.length + 1);
/**
 * 按行抓消费点的 `.type` 比较，报错要点名 `文件:行号 (那一段写法)`，而不是只说「这个文件有副本」。
 * 右值拓出来交给 isExemptCompareRhs 判豁免（见 TYPE_COMPARE_RE 上方的回溯陷阱说明）。
 */
function typeCompareHits(file, source = readFileSync(file, 'utf8')) {
  const hits = [];
  source.split(/\r?\n/).forEach((line, index) => {
    for (const match of line.matchAll(TYPE_COMPARE_RE)) {
      if (!isExemptCompareRhs(match[1])) hits.push(`${relToRepo(file)}:${index + 1}（${match[0].trim()}）`);
    }
  });
  return hits;
}

const slots = await import(resolve(PORTAL, SHARED_REL));
const { SLOT_MODEL_TYPES, DEDICATED_SLOT_KEYS, slotAcceptsType, slotRequiresToolCalling } = slots;
const llm = await import(resolve(PORTAL, 'src/llm.js'));

test('单源的字面取值：main=text/vision，embedding=embedding，vision=vision', () => {
  // 表里只准出现网关目录里真有的类型（拼错一个字母会让那个槽永远选不到模型，而行为测看不出来）。
  for (const [slot, types] of Object.entries(SLOT_MODEL_TYPES)) {
    for (const type of types) {
      assert.ok(
        ALL_GATEWAY_TYPES.includes(type),
        `SLOT_MODEL_TYPES.${slot} 收了目录外的类型「${type}」——要么拼错，要么忘了同步网关类型清单`,
      );
    }
  }
  assert.deepEqual(
    SLOT_MODEL_TYPES,
    { main: [TYPE_TEXT, TYPE_VISION], embedding: [TYPE_EMBEDDING], vision: [TYPE_VISION] },
    '槽位取值表漂了（口径来自 issue #1048 / PR #1040）',
  );
  assert.deepEqual(Object.keys(SLOT_MODEL_TYPES).sort(), [TYPE_EMBEDDING, SLOT_MAIN, 'vision'], '槽位集合只能有 main/embedding/vision');
  assert.ok(Object.isFrozen(SLOT_MODEL_TYPES), 'SLOT_MODEL_TYPES 必须 Object.freeze（shared 纪律）');
  for (const [slot, types] of Object.entries(SLOT_MODEL_TYPES)) {
    assert.ok(Object.isFrozen(types), `SLOT_MODEL_TYPES.${slot} 必须也冻结，否则消费点能就地改它`);
    assert.ok(Array.isArray(types) && types.length > 0, `SLOT_MODEL_TYPES.${slot} 必须是非空数组`);
  }
});

test('谓词的取值：slotAcceptsType / slotRequiresToolCalling', () => {
  assert.equal(slotAcceptsType(SLOT_MAIN, TYPE_VISION), true, 'main 槽必须接受 vision（#1048 的产品口径）');
  assert.equal(slotAcceptsType(SLOT_MAIN, TYPE_TEXT), true);
  assert.equal(slotAcceptsType(SLOT_EMBEDDING, TYPE_TEXT), false, 'embedding 槽不接受 text');
  assert.equal(slotAcceptsType(SLOT_EMBEDDING, TYPE_EMBEDDING), true);
  assert.equal(slotAcceptsType(SLOT_VISION, TYPE_VISION), true);
  assert.equal(slotAcceptsType(SLOT_VISION, TYPE_TEXT), false, 'vision 专用槽不接受 text');
  assert.equal(slotAcceptsType(SLOT_MAIN, TYPE_EMBEDDING), false, 'main 槽不接受 embedding（改配路径要拒）');
  assert.equal(slotRequiresToolCalling(SLOT_MAIN), true);
  assert.equal(slotRequiresToolCalling(SLOT_VISION), false);
  assert.equal(slotRequiresToolCalling(SLOT_EMBEDDING), false);
});

test('数组字面量全仓只在 portal/shared/llm-slots.js 出现一次，两种顺序都抓（其余文件计数为 0）', () => {
  const files = collectSourceFiles(REPO);
  assert.ok(files.length > 50, `扫描没拿到足够的源码文件（拿到 ${files.length}），扫描根或跳过规则有问题`);
  const sharedAbs = resolve(PORTAL, SHARED_REL);
  const forwardRe = new RegExp(ENUM_ARRAY_RE, 'g');
  const reverseRe = new RegExp(ENUM_ARRAY_REVERSED_RE, 'g');
  const offenders = [];
  let sharedHits = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const strict = countNeedle(text, ENUM_ARRAY_NEEDLE);
    const loose = (text.match(forwardRe) ?? []).length;
    const reversed = (text.match(reverseRe) ?? []).length;
    if (file === sharedAbs) {
      sharedHits = strict;
      // 宽松版必须与严格版同数：否则存在「换个空格/引号写法」的第二份副本。
      assert.equal(loose, strict, `${SHARED_REL}: 宽松匹配（${loose}）与严格匹配（${strict}）不同数，说明有第二份写法变体`);
      // 单源里也不许同时存在反序写法（那等于「同一张表里两份主槽判据」）。
      assert.equal(reversed, 0, `${SHARED_REL}: 主槽判据只有一种写法，反序数组字面量出现 ${reversed} 次`);
    } else if (strict !== 0 || loose !== 0 || reversed !== 0) {
      offenders.push(`${relToRepo(file)}: 正序 ${loose} / 反序 ${reversed} / 严格 ${strict}`);
    }
  }
  assert.equal(sharedHits, 1, `${SHARED_REL} 里那个数组字面量必须恰好出现一次（实际 ${sharedHits}）`);
  assert.deepEqual(offenders, [], '这些地方又抄了一份判据字面量（顺序打平也算），应当 import 单源并调谓词');
});

test('消费点不得再自己比 model.type（比字面量、比变量都算；`=== undefined` 除外）', () => {
  const offenders = [];
  for (const { rel } of CONSUMERS) {
    const file = resolve(PORTAL, rel);
    offenders.push(...typeCompareHits(file, read(rel)));
  }
  assert.deepEqual(
    offenders,
    [],
    '这些行把判据又写回了本地比较——判据只能调单源谓词 slotAcceptsType(slot, type)；'
    + '尤其 `m.type === slot` 这种比到变量的写法，在两个专用槽上与谓词今天等价、行为测照不出，只能靠本条拦',
  );
});

test('四个消费点文件各自 import 了单源（写法放宽：别名/相对路径/跨行花括号/命名空间都认）', () => {
  for (const { rel, names } of CONSUMERS) {
    const source = read(rel);
    const named = source.match(NAMED_IMPORT_RE);
    if (named) {
      const clause = named[1];
      for (const name of names.split(',').map((x) => x.trim())) {
        assert.ok(clause.includes(name), `${rel}: import 的说明符清单里缺 ${name}（判据与派生常量都要从单源取）`);
      }
      continue;
    }
    // 命名空间写法：不查清单，改为要求文件里真的用到了 `ns.SLOT_MODEL_TYPES` / `ns.slotAcceptsType`。
    const ns = source.match(NS_IMPORT_RE);
    assert.ok(ns, `${rel}: 没找到 import 单源的那一行（@shared/llm-slots、@shared/llm-slots.js 或 ../shared/llm-slots.js）`);
    const usage = new RegExp(`\\b${esc(ns[1])}\\.(?:SLOT_MODEL_TYPES|slotAcceptsType)\\b`);
    assert.ok(usage.test(source), `${rel}: 命名空间 import 之后必须有 ${ns[1]}.SLOT_MODEL_TYPES 或 ${ns[1]}.slotAcceptsType 的实际使用`);
  }
});

test('单源必须被用在判据里：每个槽位都有一次 slotAcceptsType( 调用，且总次数不低于下限', () => {
  for (const { rel, slots: ownedSlots, minCalls } of CONSUMERS) {
    const source = read(rel);
    const calls = (source.match(/slotAcceptsType\(/g) ?? []).length;
    assert.ok(calls >= minCalls, `${rel}: 只找到 ${calls} 次 slotAcceptsType( 调用，少于下限 ${minCalls}——判据可能仍走本地写法（import 了但没用）`);
    const hasParamForm = PARAM_CALL_RE.test(source);
    for (const slot of ownedSlots) {
      assert.ok(
        hasParamForm || slotCallRe(slot).test(source),
        `${rel}: 该文件要处理 ${slot} 槽，但没找到 slotAcceptsType( 后跟该槽位（字面量 '${slot}' 或形参 slot 两种写法之一），该槽的判据可能还是硬编码`,
      );
    }
  }
});

test('src/llm.js 走形参式判据：slotAcceptsType(slot, type) + slotRequiresToolCalling(slot)', () => {
  const source = read('src/llm.js');
  assert.match(source, /slotAcceptsType\(\s*slot\s*,/, 'llm.js: validateSlotModel 必须用 slotAcceptsType(slot, ...) 判类型（不许退回本地字面量或 SLOT_MODEL_TYPES[slot].includes）');
  assert.match(source, /slotRequiresToolCalling\(\s*slot\s*\)/, 'llm.js: tool_calling 要求必须走 slotRequiresToolCalling(slot)（只有主槽要，判据住在单源）');
});

test('DEDICATED_SLOT_KEYS 是从表本身派生的（不是另抄一份专用槽名单）', () => {
  assert.deepEqual(DEDICATED_SLOT_KEYS, [TYPE_EMBEDDING, TYPE_VISION], '专用槽清单漂了');
  assert.ok(Object.isFrozen(DEDICATED_SLOT_KEYS), 'DEDICATED_SLOT_KEYS 必须 Object.freeze（shared 纪律）');
  assert.equal(DEDICATED_SLOT_KEYS.includes(SLOT_MAIN), false, '专用槽清单里不许出现主模型槽');
  assert.deepEqual(
    DEDICATED_SLOT_KEYS,
    Object.keys(SLOT_MODEL_TYPES).filter((slot) => slot !== SLOT_MAIN),
    'DEDICATED_SLOT_KEYS 必须由 SLOT_MODEL_TYPES 派生：再写一份字面量就等于新增第三处要同步的地方',
  );
});

test('未知或漏传槽位名一律显式抛错（不退化成静默 false，也不留裸 TypeError）', () => {
  for (const [label, invoke] of [
    ["slotAcceptsType('bogus', …)", () => slotAcceptsType('bogus', TYPE_TEXT)],
    ['slotAcceptsType(undefined, …)', () => slotAcceptsType(undefined, TYPE_TEXT)],
    ["slotRequiresToolCalling('bogus')", () => slotRequiresToolCalling('bogus')],
  ]) {
    assert.throws(invoke, TypeError, `${label} 必须抛错：槽位名是手打的字符串，打错不许静默当成「不接受 / 不要求」`);
    assert.throws(
      invoke,
      (err) => {
        assert.match(err.message, /unknown llm slot/, `${label} 的报错必须点名 unknown llm slot，不许退化成裸的 Cannot read properties`);
        assert.match(err.message, /main/, `${label} 的报错要列出可用槽位，便于定位打错的那一个`);
        return true;
      },
    );
  }
});

test('继承来的属性名也算未知槽位（不许绕过 requireSlot）', () => {
  // 单源是普通对象，`SLOT_MODEL_TYPES['constructor']` 这类继承属性也 truthy；
  // 守卫若只判 falsy，它们就会绕过显式报错（变成「不是数组」的裸 TypeError 或静默 false）。
  for (const slot of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    assert.throws(
      () => slotAcceptsType(slot, TYPE_TEXT),
      TypeError,
      `slotAcceptsType('${slot}') 必须报 unknown llm slot，不许当「不接受」静默混过去`,
    );
    assert.throws(
      () => slotRequiresToolCalling(slot),
      TypeError,
      `slotRequiresToolCalling('${slot}') 同上（不许静默返 false）`,
    );
  }
});

test('死导出已清：llm.js 导出面没有 MAIN_SLOT_MODEL_TYPES，全仓旧本地声明数为 0', () => {
  assert.equal(typeof llm.MAIN_SLOT_MODEL_TYPES, 'undefined', 'llm.js 的 MAIN_SLOT_MODEL_TYPES 是零消费者的死码，已从导出面删除（留着就是一处指向冻结数组的可观察兼容差异）');
  const offenders = [];
  for (const file of collectSourceFiles(REPO)) {
    const text = readFileSync(file, 'utf8');
    for (const matched of text.matchAll(OLD_LOCAL_DECL_RE)) {
      offenders.push(`${relToRepo(file)}: ${matched[0].trim().slice(0, 80)}`);
    }
  }
  assert.deepEqual(offenders, [], '这些地方又声明了旧的本地判据副本（含 llm.js 的 re-export 例外，本轮已取消）');
});

test('单源保持零依赖：文件里不许出现任何 import（vite 要原样打进浏览器包）', () => {
  assert.equal(/^\s*import\s/m.test(read(SHARED_REL)), false, `${SHARED_REL} 不许 import 任何东西`);
});
