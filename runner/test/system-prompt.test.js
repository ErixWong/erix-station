// SYSTEM_PROMPT 防漂移（2026-10-10，首次真实 http 部署前补票）
//
// 为什么要钉这个：issue #228 把文件工具换成上游 erix-agent 0.18.0 的 createFileTools 之后，
// 工具面变了（`rg` 退役 → `searchText`、新增 `edit`、readFile 有界读、遍历默认跳过 vendor），
// 但 worker 的 system prompt 还停在 fork 时代。真机已实例化的损失：模型不知道 `searchText` 的
// `mode` 必填、不知道默认跳过 node_modules/点目录，看到「（无命中）」就误判「代码里没有」，
// 甚至绕去跑 shell 命令——每一-条都是一轮白烧的 token。
//
// 断言口径（两条，都不允许硬编码第二份清单）：
//   ① 工具名集合取自**注册面**（createStationFileTools 的 schemas，即 worker 真正喂给
//      createToolRegistry 的那批名字），逐个名字必须在提示词里出现；
//   ② 关键语义（mode 必填无默认、默认跳过 vendor/点目录 + 撤销开关、edit 精确匹配且失败不落盘、
//      readFile 有界读与「下一步」marker、被遮蔽/越界的错误文本含义）必须写进提示词。
// 技法：worker.js 顶层有 fork 期副作用（umask / process.on('message') / WORKER_READY），单测进程里
// 不 import 它（沿用 termination.test.js / abort-signal.test.js 的源码级断言先例），改成把
// 模板字面量抠出来断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJail, createStationFileTools } from '../lib/file-tools.js';

const RUNNER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 从 worker.js 源码里抠出 SYSTEM_PROMPT 的模板字面量**内容**（不含首尾反引号）。
 * 扫描时跳过转义反引号（\`）——提示词正文里就有一处（项目目录那个）。
 */
function extractSystemPrompt(src) {
  const decl = 'const SYSTEM_PROMPT = `';
  const start = src.indexOf(decl);
  assert.notEqual(start, -1, 'worker.js 必须仍有 `const SYSTEM_PROMPT = \`` 声明');
  let i = start + decl.length;
  let end = -1;
  for (; i < src.length; i += 1) {
    if (src[i] === '\\') { i += 1; continue; }          // 跳过转义对（\\ \` \${ 等）
    if (src[i] === '`') { end = i; break; }
  }
  assert.notEqual(end, -1, 'SYSTEM_PROMPT 模板字面量没有收尾反引号');
  assert.equal(src.slice(end + 1, end + 2), ';', 'SYSTEM_PROMPT 声明必须紧跟分号（抠取器假设的形状变了要同步本文件）');
  return src.slice(start + decl.length, end).replace(/\\\//g, '/').replace(/\\`/g, '`').replace(/\\\$/g, '$');
}

/** 提示词里某个工具/关键词所在的那几行（用来断言语义与其主语同段）。 */
function linesMentioning(prompt, needle) {
  return prompt.split('\n').filter((line) => line.includes(needle));
}

/**
 * 讲「家目录里那两个平台文件怎么读」的那几句（#259 的作用域）。
 * ⚠ 反向断言必须收窄到这里：全文查「看不见」一类会打到「用户看不见你的内部动作」（#425 的正常
 * 句子），而「家目录」只在这几句里出现（现查：grep -c 家目录 于提示词 = 3 行）。
 */
function homeReadLines(prompt) {
  return prompt.split('\n').filter((line) => /家目录|~\/AGENTS\.md|~\/\.erix/.test(line));
}

/** 切句（正向断言要锚**整句意**，只锚短语会被同位置的否定式骗过去）。 */
function sentences(text) {
  return text.split(/[\n。；;]/).map((s) => s.trim()).filter(Boolean);
}

/**
 * 「家目录用文件工具**读不了**」这一族语义相反的说法（261116 返工，审计 LOW-2 实测：旧反向断言
 * 只禁了固定短语，把提示词改成「直接用文件工具读不了」 16/16 仍然 rc=0）。
 */
const HOME_READ_DENIED = Object.freeze([
  /读不/, /看不见/, /无法[\s\S]{0,8}?读/, /不能[\s\S]{0,8}?读/, /读不进/, /用不上文件工具/,
  /够不到/, /到不了/, /找不到/, /读不完/,
]);

/** 「能用文件工具读」的两种可接受写法（要么「(直接)用文件工具读」后面不许紧跟否定，要么明写「读得到」）。 */
const HOME_READ_CAN = /(?:直接用|用)[*＊\s]*文件工具[*＊\s]*读(?!不)|(?:文件工具|readFile)[^。\n]{0,12}读得到/;

async function withRegisteredFileTools(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'erix-prompt-test-')));
  try {
    const jail = createJail({ root: dir, writable: [dir] });
    // worker.js 里喂给 createToolRegistry 的就是 fileTools.schemas（同名 executor 一对一），
    // 所以这里的 schemas 就是「注册进 registry 的文件工具名」的正解来源。
    await fn(createStationFileTools({ jail, cwd: dir }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('SYSTEM_PROMPT 提到每一个注册进 registry 的文件工具名（名字取自注册面，不另立清单）', async () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  assert.ok(prompt.length > 200, 'SYSTEM_PROMPT 不该是空壳');

  await withRegisteredFileTools((fileTools) => {
    const registered = fileTools.schemas.map((schema) => schema.name);
    assert.ok(registered.length >= 5, `注册面至少 5 个文件工具，实际 ${registered.length}`);
    for (const name of registered) {
      assert.ok(
        linesMentioning(prompt, name).length > 0,
        `注册了 ${name} 却没在 SYSTEM_PROMPT 里解释用法——真机上模型只会凭旧先验乱调（issue #228 后已实例化过一次）`,
      );
    }
    // 注册面本身不许悄悄混进别名（别名出现在提示词里必须是否定语境，见下一条用例）
    assert.deepEqual(
      registered.filter((name) => name === 'rg' || name === 'grep'),
      [],
      'rg / grep 是退役别名，不得进 station 注册面',
    );
  });
});

test('SYSTEM_PROMPT 写清 searchText 的 mode 必填无默认，且默认跳过 vendor/点目录 + 给出撤销开关', () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  const searchLines = linesMentioning(prompt, 'searchText');
  assert.ok(searchLines.length > 0, '提示词必须讲 searchText');
  const searchText = searchLines.join('\n');

  // ① mode 必填、无默认、两个取值都要写出来（缺省猜值是上游 #195 明确否决的行为）
  assert.match(searchText, /mode/, '必须点名 mode 参数');
  assert.match(searchText, /必填|必须传/, '必须写明 mode 必填');
  assert.match(searchText, /没有默认值|无默认/, '必须写明 mode 无默认值（不猜）');
  assert.match(searchText, /mode="literal"/u, '必须给出字面量取值');
  assert.match(searchText, /mode="regex"/u, '必须给出正则取值');

  // ② 默认跳过 vendor 与点目录 + 排除账 + 撤销开关（模型不知道被排除了就无从发起取回）
  assert.match(searchText, /node_modules/, '必须点名默认跳过的 vendor 目录');
  assert.match(searchText, /默认跳过|默认.*跳过/, '必须写明这是默认行为');
  assert.match(searchText, /已跳过/u, '必须解释结果尾部的排除账文案');
  assert.match(searchText, /include_vendor=true/, '必须给出撤销 vendor 跳过的开关名与写法');
  assert.match(searchText, /include_hidden=true/, '必须给出撤销点目录跳过的开关名与写法');
  assert.match(searchText, /（无命中）/u, '必须解释无命中文案，且与错误文本区分开');
  assert.match(searchText, /无效正则/u, '必须解释无效正则文案（与无命中含义不同）');

  // ③ 名字过滤只匹配文件名（不跨 /）——真机上 "**/*.ts" 是常见的空结果来源
  assert.match(prompt, /不跨越|不跨 /, 'name_pattern 不跨 / 的口径必须写进提示词');
});

test('SYSTEM_PROMPT 写清 edit 只做逐字节精确匹配且失败整次不落盘、readFile 有界读带下一步', () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));

  const editLines = linesMentioning(prompt, 'edit').join('\n');
  assert.match(editLines, /edits:\[\{oldText, ?newText\}\]|edits: *\[\{oldText, ?newText\}\]/,
    '必须给出 edits 的入参形状（模型凭旧先验会传 old_string/new_string）');
  assert.match(editLines, /逐字节精确匹配|精确匹配/, '必须写明只做精确匹配');
  assert.match(editLines, /没有模糊兜底|没有?任何模糊兜底|无模糊兜底/, '必须写明没有模糊兜底');
  assert.match(editLines, /恰好命中一次|命中一次/, '必须写明每条必须唯一命中');
  assert.match(editLines, /0 处|0 次/, '必须写明 0 命中也是失败');
  assert.match(editLines, /多处|多个/, '必须写明多处命中也是失败');
  assert.match(editLines, /不落盘|一个字节都不落盘/, '必须写明失败时整次不落盘');
  assert.match(editLines, /readFile/, '必须要求 oldText 从 readFile 输出逐字取');

  const readLines = linesMentioning(prompt, 'readFile').join('\n');
  assert.match(readLines, /256KB/, '必须写明单次返回的字节上限（上游默认 262144）');
  assert.match(readLines, /下一步|offset=/, '必须写明截断 marker 给了下一步（offset 续读 / 提高 max_bytes）');
  assert.match(readLines, /max_bytes/, '必须点出提高 max_bytes 这条出路');

  // 被挡与越界是同一个错误前缀：不解释清楚，模型会在同一个遮蔽路径上反复重试
  assert.match(prompt, /被宿主边界拒绝/u, '必须解释「被宿主边界拒绝」错误文本');
});

test('SYSTEM_PROMPT 里出现的退役别名必须是否定语境（不得把 rg/grep 说成可用工具）', () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  const aliasLines = prompt
    .split('\n')
    .filter((line) => /(?<![A-Za-z0-9_])(rg|grep)(?![A-Za-z0-9_])/.test(line));
  // 别名可以提（模型旧先验里就是这两个名字），但只能以「没注册/退役」的面目出现
  for (const line of aliasLines) {
    assert.match(line, /退役|没注册|未注册|不存在|别名/,
      `别名出现在这里但不是否定语境：${line}`);
  }
});

test('SYSTEM_PROMPT 提醒「时间/日期用 date 现查」（不注入时间量 ⇒ 系统前缀里也不能有时间戳）', () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  const dateLines = linesMentioning(prompt, 'date');
  assert.ok(dateLines.length > 0, '提示词必须提醒用 date 现查（宿主不注入时间 ⇒ 模型只能现查）');
  const line = dateLines.find((l) => /现查/.test(l));
  assert.ok(line, `必须写明「现查」：${dateLines.join(' / ')}`);
  assert.match(line, /`date`/, '必须点名具体命令 date');
  assert.match(line, /date -Is/, '必须给出 ISO 写法（模型要的是可直接粘进文档的时间串）');
  assert.match(line, /凭记忆/, '必须禁「凭记忆推日期」');
  assert.match(line, /没有任何时间量/, '必须说明注入的上下文里没有时间量（否则模型会以为提示词里本该有）');
  assert.match(line, /时区/, '必须说清时区以 date 输出为准（不写死 UTC+8）');
  // 反向：提示词里不得出现具体日期字面量（写死一个日期 = 第二份必然过期的真相）。
  assert.doesNotMatch(prompt, /\b20\d{2}-\d{2}-\d{2}\b/, '提示词里不得出现日期字面量');
});

test('提示词里的 shell 仍是命令执行面（文件工具不执行命令，这条不能随工具面改版丢）', () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  assert.match(prompt, /shell/, '提示词必须点名 shell（issue #72 起它是唯一命令执行面）');
  // 「shell 有意不受文件遮蔽约束」那句不对称属于 maskedPaths 那一片（见 runner/test/masked-paths.test.js）；
  // 本文件不提前断言一个本片还没交付的性质，否则 B 片会依赖 C 片的改动才能绿。
});

// issue #240 引入、#246 交付①改口径：预览端口段由平台从全局号池**分配**，提示词必须复述
// 「`~/.erix/ports.json` 的清单是唯一真相」。
// 为什么比 #240 的写法更硬：这条提示词与 portal 侧常量是**两个包里的两份文案**，决策者拍的是
// 「告知 + 尽力」（容器侧不做端口管控，没有任何机制会替我们发现漂移）。#246 后每个 FDE 拿哪一段是
// **运行时决定**的（还会被管理员改段）⇒ 提示词里**不许出现任何端口数字**：抄一份号（无论是旧的
// 4000–4009 还是号池边界 22000–29999）就是埋下一份必然漂移的第二清单。
/** 抠出「预览域名与端口」整段（从标题行到下一个空行）——按段断言，避免靠关键词跨行凑齐语义。 */
function previewSection(prompt) {
  const lines = prompt.split('\n');
  const start = lines.findIndex((l) => l.startsWith('预览域名与端口'));
  assert.notEqual(start, -1, 'SYSTEM_PROMPT 必须有「预览域名与端口」这一段（#240/#246 的告知落点之一）');
  const rest = lines.slice(start);
  const end = rest.findIndex((l) => l.trim() === '');
  const section = (end === -1 ? rest : rest.slice(0, end)).join('\n');
  assert.ok(section.length > 80, '该段不该是空壳');
  return section;
}

test('SYSTEM_PROMPT 讲清「端口段由平台分配 + ports.json 是唯一真相」，且不拄任何端口数字', async () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  const { PREVIEW_PORT_POOL_START, PREVIEW_PORT_POOL_END, PREVIEW_PORT_COUNT } = await import('../../portal/src/previewpool.js');
  const section = previewSection(prompt);

  assert.equal(PREVIEW_PORT_COUNT, 10, '默认块大小仍是 10（条数可以写，**号码**不许写）');
  assert.match(section, /平台.*分配|由平台.*分配/, '必须写明端口段由平台分配（不再是人人同一段）');
  assert.match(section, new RegExp(`默认 ${PREVIEW_PORT_COUNT} 个`), '默认块大小必须与 portal 侧常量一致（不在测试里重打一遍）');
  assert.match(section, /唯一真相/, '必须把 ports.json 钉成唯一真相（#246）');
  assert.match(section, /~\/\.erix\/ports\.json/, '端口与 URL 的清单来源必须写出来');
  assert.match(section, /不要凭记忆|不要假设/, '必须阻止 agent 凭旧先验猜端口（#240 时代留下来的习惯）');

  // 端口数字一个都不许出现：旧的 4xxx 窗口已作废，号池边界也不许拄进提示词。
  assert.doesNotMatch(section, /\b4\d{3}\b/, `不得再出现 #240 时代的固定窗口（\`4000–4009\`）：${section}`);
  assert.doesNotMatch(section, new RegExp(`\\b${PREVIEW_PORT_POOL_START}\\b|\\b${PREVIEW_PORT_POOL_END}\\b`),
    `不得把号池边界 ${PREVIEW_PORT_POOL_START}–${PREVIEW_PORT_POOL_END} 拄进提示词（第二份清单必然漂移）`);
  assert.doesNotMatch(section, /\b\d{4,5}\s*[–—-]\s*\d{4,5}\b/, '不得出现任何端口区间字面量');

  // #257 的红线扩一条：域名也是**生成值**（docs/env.md §1：BASE_DOMAIN = 伞域，部署变量）。
  // 旧写法「把 `*.fde.localhost` / `fde.erix.vip` 写进提示词」与拄端口号是同一个病：换域名就漂。
  // 这里按**形状**禁（而不只禁现网那一个值）：任何带两个点的多段域名字面量都不许进提示词。
  assert.deepEqual(prompt.match(/\b[a-z0-9-]+\.[a-z0-9-]+\.[a-z]{2,}\b/g) || [], [],
    '提示词里不得出现多段域名（伞域 / 预览 host 都是生成值，要写也只写「清单里那一条的 url」）');
  assert.doesNotMatch(prompt, /\berix\.vip\b|\bfde\.localhost\b/i, '不得出现伞域字面量（现网 fde.erix.vip / 旧默认 fde.localhost）');
});

// ---------------------------------------------------------------------------
// issue #257 + #258（工单 feat-261012-01）：预览告知的**分工**本身也被钉死。
// 定稿（#258 `#issuecomment-6117800165`）：应用侧要求链（#262 起 7 条、#285 起 8 条）的单一真相 = materializer 下发的
// `~/AGENTS.md`，`SYSTEM_PROMPT` 只留一句强制指针。下面两条成对出现是有原因的：
//   ① 缺了 ⇒ 「下发了 ≠ 读了」（R-1 新增 P0：真机里 `AGENTS.md` 只在 2 轮出现，1 轮只是 `ls` 扫到，
//      因为旧提示词压根没提它）；
//   ② 破了 ⇒ 有人开始把具体规则抄进提示词 = 第二个会过期的真相源（同 §8.10「工具名从注册面取、
//      不手抄清单」）。抄规则在短期内看起来更“详细”，但它把 portal 文案与容器提示词绑成两份要同步的真相。
//
// **#451（2026-11-05）改口径**：告知面从「让模型自己 `cat`」改成「宿主在 run 启动时注入」。
// 真机 14 天实测 35 个 run 只有 5 个读过 `~/AGENTS.md`（14%，其中 4 个是验收探针），读过的 4/5 自带
// `head -50/60/80` 截断（「收工即提交」在 53–54 行，`head -50` 正好切掉）⇒ 指针再硬也挡不住。
// 所以下面这条用例的判据**反转**：不再要求「必须写先读」，而要求「必须明确告知已注入」——不告知，
// 模型会以为提示词末尾那段是它自己读到的，也可能再 `cat` 一遍白烧轮次。
//
// **#259（261116）又推了一步**：家目录开了**只读例外** ⇒ 「ports.json 只能 shell `cat`」这条口径也退场了
// （文件工具直接读得到）。保留的只是「ports.json 不注入、要自己读」这一半；读的手段从 shell 改成 readFile。
// 下面三条 shell 口径的断言已按 #259 换向，换向的理由与反向防漂移断言在「#259」那两条用例里。
// ---------------------------------------------------------------------------

test('SYSTEM_PROMPT 明确告知「平台约定已随本次 run 注入」，并保留 ports.json 的读法与复核手段（#451 + #259）', () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  const pointer = linesMentioning(prompt, '~/AGENTS.md');
  assert.ok(pointer.length > 0, 'SYSTEM_PROMPT 必须指向 ~/AGENTS.md（#258 定稿的强制指针）——缺了模型根本不知道有这份文件');
  // #451：判据从「先读」改成「已注入」。这是**等强度换向**，不是放宽：旧判据要求模型自己去读，
  // 新判据要求宿主已经把内容放进来且提示词说清这件事（真机证据见设计稿 §1.2）。
  assert.ok(pointer.some((l) => /已随本次 run 注入|注入到本提示词/.test(l)),
    `强制指针必须写明平台约定已注入本次 run，实际是：${pointer.join(' / ')}`);
  assert.doesNotMatch(pointer.join('\n'), /开工前先读/,
    '旧口径（让模型自己先读）必须退场：留着它会与「已注入」互相矛盾，模型会照旧 head -N 一遍');
  // 指针必须落在预览段里（agent 起服务给人访问时才会去翻这一段）。
  const section = previewSection(prompt);
  assert.match(section, /~\/AGENTS\.md/, '强制指针必须落在「预览域名与端口」段内（与它的消费时机同段）');
  assert.match(section, /不复述|不重抄/, '指针必须说明本节有意不复述那些规则（否则下一句就会被人当成可以拄规则）');
  assert.match(section, /不会立刻生效/, '必须写明本 run 内改约定文件不立刻生效（否则模型会以为改完就生效）');
  // ⚠ **#259 已落地**：家目录是 jail 的只读例外 ⇒ 手段从 shell `cat` 换成 `readFile`（等强度换向，
  //   不是放宽：仍然必须写明「怎么读到它」，只是不再教模型绕平台的缺口）。两个路径都要给到。
  // ⚠ 261116 返工（审计 LOW-2）：旧断言只锚 `/直接用文件工具读/` 这个**短语**，把文案改成
  //   「直接用文件工具**读不了**」（语义完全相反）它照样绿 ⇒ 正向必须锚**整句意**：
  //   「家目录 + 文件工具/readFile + 能读」三要素同一句，且那句话自己不得是否定式。
  const canReadSentence = sentences(section).find((s) => /家目录|~\/AGENTS\.md|~\/\.erix/.test(s)
    && /(文件工具|readFile)/.test(s)
    && HOME_READ_CAN.test(s));
  assert.ok(canReadSentence,
    '必须有一句同时说清「家目录 + 用文件工具/readFile + 读得到」三个要素（只出现工具名不算——'
    + `261116 审计：反向措辞能骗过只锁短语的旧断言）。实际段内句子：${sentences(section).join(' / ')}`);
  assert.ok(homeReadLines(prompt).some((line) => /(?:家目录|只读例外)[^\n]*读得到/.test(line)),
    '「能读」这个断言必须与「家目录 / 只读例外」同句出现（正向锚整句意，不是只钉一个工具名）');
  assert.ok(linesMentioning(section, '~/.erix/ports.json').some((line) => /readFile/.test(line)),
    'ports.json 的读取手段不得在改版时丢掉（它是动态清单，不注入）——#259 起必须是 readFile');
  // 工单 261214-21（用户 2026-12-14 拍板）：平台约定**不再物化成 `~/AGENTS.md`**——它随 run 启动
  // 直接注入本提示词，盘上没有那份文件可读。所以这里钉的是**反向**：不许再让模型去 readFile 它
  // （那是「教模型去读一个不存在的文件」），但平台约定确实已注入这句话必须留着。
  assert.ok(!linesMentioning(section, '~/AGENTS.md').some((line) => /readFile/.test(line)),
    '不得再让模型 readFile ~/AGENTS.md（平台已不再物化那个文件）');
  assert.ok(section.includes('平台约定已随本次 run 注入'), '平台约定已注入这句话必须在场');
});

// ---------------------------------------------------------------------------
// issue #259（工单 fix-261116-05）：告知面不得再教一个**已经不存在的病**。
// 旧提示词写着「`~/.erix/ports.json` 在家目录，文件工具读不到它（会回『被宿主边界拒绝』），用 shell 读」——
// 那是一条「教模型绕过平台缺口」的条款。缺口填了之后它还留着，就是让模型去跑一条比 `readFile` 更贵、
// 且把整文件灌进上下文的路径（issue 验收点名的反向防漂移，所以下面逐条钉住）。
// 同时钉**接线**：例外必须真的传给了 jail（只改提示词不改 jail = 提示词在说谎，比旧文案更坏）。
// ---------------------------------------------------------------------------

test('#259 反向防漂移：提示词不再声称「家目录用文件工具读不到」，也不再给家目录开 shell 读法', () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  // ① 旧句式整族退场（不只禁那一句原文：换皮说法同样在教一个不存在的病）
  for (const dead of [/文件工具读不到/, /读不到它/, /用 shell 读：`cat ~\/(\.erix\/ports\.json|AGENTS\.md)`/]) {
    assert.doesNotMatch(prompt, dead, `提示词里还残留家目录读不到的旧口径（/${dead.source}/）——#259 之后它是谎`);
  }
  // ② 261116 返工（审计 LOW-2）：只禁两个固定短语，**语义相反**的改写看不见（实测「直接用文件工具
  //   读不了」全绿）。所以反向要扩到一族，并且**作用域收在讲家目录读法的那几句**（全文查「看不见」
  //   会打到 #425「用户看不见你的内部动作」，那是止常句子）。
  const scoped = homeReadLines(prompt);
  assert.ok(scoped.length > 0, '提示词里必须还有讲家目录读法的句子（否则下面的反向断言是空转）');
  for (const line of scoped) {
    for (const dead of HOME_READ_DENIED) {
      assert.doesNotMatch(line, dead,
        `家目录读法的句子里出现了「读不了」一族（/${dead.source}/）——#259 之后它是谎，而且会教模型去绕一个不存在的缺口：${line}`);
    }
  }
  // ③ 家目录的读取手段必须是文件工具，且与 shell 不再同句出现（否则等于又给模型留了一条绕路）
  const homeLines = linesMentioning(prompt, '~/.erix/ports.json').filter((line) => /读/.test(line));
  assert.ok(homeLines.length > 0, '提示词必须告诉模型 ports.json 怎么读');
  assert.ok(homeLines.some((line) => /readFile/.test(line)), `必须给 readFile 这条路，实际：${homeLines.join(' / ')}`);
  for (const line of homeLines) {
    assert.doesNotMatch(line, /\bcat\b/, `家目录读法的句子里不该再出现 cat：${line}`);
  }
});

test('#259 接线锁：worker 把平台只读例外传给了 createJail，而 **写边界仍是 [cwd]**', () => {
  const src = fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8');
  // 断言必须钉在**调用点**上（不是全文关键词）：上一版写的是全文正则，结果它命中了注释里的
  // `readExceptions: platformReadExceptions()`——把接线撤掉仍然全绿（变异实验抓到的）。
  const jailCalls = src.match(/createJail\(\{[^\n]*\}\)/g) ?? [];
  assert.equal(jailCalls.length, 1, `worker 里 createJail 只能有一处装配（实际 ${jailCalls.length} 处）：两处 = 两份边界`);
  assert.match(jailCalls[0], /readExceptions: platformReadExceptions\(\)/,
    `装配点必须真的拿到例外清单（只改文案不改 jail = 告知面在说谎）：${jailCalls[0]}`);
  assert.match(jailCalls[0], /writable: \[cwd\]/, '写边界必须仍是 `[cwd]`（家目录只放宽读）');
  assert.doesNotMatch(jailCalls[0], /writable:[^\]]*(homedir|home\b)/i,
    '家目录不得进 writable：能改平台文件 = 下一轮对账覆盖回去，用户以为改掉了');
  // 清单本体不得在 worker 里再拄一份（两份清单必然漂移）
  assert.equal((src.match(/AGENTS\.md'\s*,?\s*\/\.erix|join\([^)]*'\.erix'/g) ?? []).length, 0,
    '例外清单的单一来源在 lib/file-tools.js，worker 里不许出现第二份');
});

// 清单内容本身（两项、不含运行期事实、fail-closed）在 runner/test/file-tools.test.js 的 #259 一节钉。

/**
 * #451 评审 M3：取 `startRun` 的**函数体边界**。旧锁只比文本位置（`indexOf('collectAgentsMd(') > indexOf('async function startRun(')`）
 * ⇒ 把采集整段搬到文件末尾（模块顶层）时旧锁全绿（主 agent 实测：agents-md 20/20 绿、system-prompt 与对照逐字相同）。
 * 定界口径：`startRun` 是 2 空格缩进的 `async function startRun(`，函数体以**行首** `}` 收尾
 * ⇒ 从 `startRunAt` 起找第一个 `\n}`。⚠ **不要用括号计数**：worker.js 里有模板字符串与正则字面量，`(` `)` 数不干净。
 * （与 `agents-md.test.js` 的同名 helper 故意各留一份：两边都是源码级锁，互相 import 会把测试绑住。）
 */
function startRunBodyRange(src) {
  const startRunAt = src.indexOf('async function startRun(');
  assert.notEqual(startRunAt, -1, 'worker.js 必须仍有 `async function startRun(`');
  const rel = src.slice(startRunAt).search(/\n\}/);
  assert.notEqual(rel, -1, 'startRun 必须以行首 `}` 收尾（找不到 = 缩进形态变了，这条锁要跟着改而不是放宽）');
  return { startRunAt, endAt: startRunAt + rel };
}

test('#451 接线锁①：collectAgentsMd( 恰好 1 次，且采集/渲染/拼接三点全部落在 startRun **函数体内**', () => {
  const src = fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8');
  const hits = src.match(/collectAgentsMd\(/g) ?? [];
  assert.equal(hits.length, 1, `采集点必须唯一（实际 ${hits.length} 处）：两处采集 = 两份真相，后写者静默胜`);
  const { startRunAt, endAt } = startRunBodyRange(src);
  for (const needle of ['collectAgentsMd(', 'renderAgentsMdSection(', 'renderRunContextSection(', 'system: SYSTEM_PROMPT + runContextSection']) {
    const at = src.indexOf(needle);
    assert.notEqual(at, -1, `worker.js 必须仍有「${needle}」`);
    assert.ok(at > startRunAt && at < endAt,
      `「${needle}」必须在 startRun **函数体内**（实际 index=${at}，体内区间=[${startRunAt}, ${endAt}]）：` +
      'worker 进程会被 agentd 复用给下一个 run，提到模块顶层 = 第二个 run 沿用第一个 run 的内容或启动时的空快照'
      + '（§8.64 steerArmed 同型老账，也正是本段注释里最强调的那条）');
  }
  // 语义锁（M3）：采集必须用的是**本 run** 的 cwd——用了 `msg.cwd` 才可能是 per-run 的。
  const msgAt = src.indexOf('const { task, cwd } = msg;');
  assert.notEqual(msgAt, -1, 'startRun 必须仍从 msg 解构 `{ task, cwd }`：采集的 cwd 就来自这里');
  assert.ok(src.indexOf('collectAgentsMd(') > msgAt,
    '采集必须在 `const { task, cwd } = msg;` **之后**：抢在解构之前就不可能拿到本 run 的 cwd');
});

test('#451 接线锁②：config.input.system 是 SYSTEM_PROMPT + runContextSection + agentsMdSection（不是裸 SYSTEM_PROMPT）', () => {
  const src = fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8');
  // #595：拼装形状从两段变三段（`capabilitySection` 为空时逐字节等于两段版 ⇒ 空容器零影响）。
  // #1031：再拼一段 localeSection（账号语言），必须是拼接式的末项。
  // 切片 3（docs/design/mcp-platform.md §4）：`agentsMdSection` 之后、`capabilitySection` 之前
  // 插入 `roleSection`（当前用户角色）与 `mcpCatalogSection`（平台分配的 MCP 目录）——两段都
  // 空时各自是 `''` ⇒ system 逐字节不变。顺序固定，本行与下两行是它的唯一防漂移锁。
  // 决策者 2026-12-14：`runContextSection`（本次 run 的位置）紧跟 SYSTEM_PROMPT——它讲「你在哪个目录」，
  // 必须排在按项目/按工位变化的内容之前，同一项目的每条 run 才共用同一段缓存前缀。
  assert.match(src, /system: SYSTEM_PROMPT \+ runContextSection \+ agentsMdSection \+ roleSection \+ mcpCatalogSection \+ capabilitySection \+ localeSection,/,
    '注入点必须同时拼上位置段、约定文件段、角色段、MCP 目录段、平台技能段与语言段；漏掉任一段等于那条功能整条死掉，而且不会有任何报错');
  assert.equal((src.match(/system: SYSTEM_PROMPT(?! \+ runContextSection \+ agentsMdSection \+ roleSection \+ mcpCatalogSection \+ capabilitySection)/g) ?? []).length, 0,
    '不得有任何「裸 SYSTEM_PROMPT」的 system 拼装点（设计稿 §6.2 W1）：第二处会让人以为注入生效了');
  assert.equal((src.match(/renderAgentsMdSection\(/g) ?? []).length, 1, '渲染调用点必须唯一（W1）');
  // 位置段这三条按**去掉整行注释**后的源码判（评审 MINOR：注释里写同样的字面就能把 `indexOf`/正则喂绿）。
  const codeOnly = src.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
  assert.equal((codeOnly.match(/renderRunContextSection\(/g) ?? []).length, 1,
    '位置段的渲染调用点在代码行里只能有一处（两处 = 两份位置声明）；写在注释里不算数');
  assert.ok(codeOnly.includes("import { renderRunContextSection } from './lib/run-context.js'"),
    '位置段必须真的被 import 进来（缺 import 时调用行会 ReferenceError）');
  assert.equal((codeOnly.match(/system: SYSTEM_PROMPT \+ runContextSection \+ agentsMdSection \+ roleSection \+ mcpCatalogSection \+ capabilitySection \+ localeSection,/g) ?? []).length, 1,
    '拼装行必须在**代码行**里（写在注释里不算拼上了）');
  // M3：拼接口不得漂到函数外（`agentsMdSection` 是 startRun 的局部变量，搬出去直接 ReferenceError）。
  const { startRunAt, endAt } = startRunBodyRange(src);
  const systemAt = src.indexOf('system: SYSTEM_PROMPT + runContextSection + agentsMdSection + roleSection');
  assert.ok(systemAt > startRunAt && systemAt < endAt,
    `拼装点必须在 startRun 函数体内（实际 index=${systemAt}，体内区间=[${startRunAt}, ${endAt}]）`);
});

test('单一来源防漂移：提示词里不得出现那八个具体规则词（allowedHosts / credentials / CORS / Set-Cookie / localStorage / Bearer / 打开预览 / markdown 链接）', async () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  // 名单里后三个英文词是 #262 第 7 条（应用登录态不要用 Cookie）带进来的；最后两个（打开预览 / markdown 链接）
  // 是 #285 第 8 条（报「服务已起」必须给出完整可点预览 URL）带进来的（已实测这两个词今天在 worker.js 的
  // SYSTEM_PROMPT 里出现 0 次）。规则只住 `~/AGENTS.md`，提示词抄一遍就是
  // 第二份会过期的真相——现网 #263 一改版（全剥 ↔ 半通），抄进提示词的版本立刻就是错的那一份。
  const RULE_WORDS = ['allowedHosts', 'credentials', 'CORS', 'Set-Cookie', 'localStorage', 'Bearer', '打开预览', 'markdown 链接'];
  for (const word of RULE_WORDS) {
    // 用环视做词界（而不是 \b）：allowedHosts 是小驼峰，前缀也可能是字母。
    assert.doesNotMatch(
      prompt,
      new RegExp(`(?<![A-Za-z0-9_])${word}(?![A-Za-z0-9_])`, 'i'),
      `提示词里出现了“${word}”——应用侧规则正在被抄进 SYSTEM_PROMPT（单一真相在 ~/AGENTS.md，由 materializer 下发）。` +
      '要加内容就改 portal/src/materializer.js 的 renderHomeAgentsMd()，不要把 8 条抄到提示词里。',
    );
  }
  // 反面兜底：这八个词在单一真相里必须真的存在（否则②只是把提示词清空，不是防漂移）。
  // 取 portal 侧同源实现而不是重抄一衍文案：单一真相被删时这条也要红。
  const agentsMd = await import('../../portal/src/materializer.js').then((m) => m.renderHomeAgentsMd({ fdeName: 'alice' }));
  for (const word of RULE_WORDS) {
    assert.match(agentsMd, new RegExp(word, 'i'), `单一真相里必须含“${word}”（提示词不抄，文件里必须写）`);
  }
});

test('SYSTEM_PROMPT 挡掉三种跑偏：自造域名/端口、找平台加端口、文件工具去读家目录', () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  const section = previewSection(prompt);
  // ① 自造：域名由平台按 <fde>-p-<port> 生成（与路由同源），agent 只能选不能用
  assert.match(section, /不要自造域名或端口|不要自造/, '必须禁止自造域名/端口');
  assert.match(section, /必须从清单里选/, '必须把选择范围钉在平台给的那一段里');
  // ② 索要：没有 port_quota_exceeded 这回事，也别去提工单
  assert.match(section, /不要要求平台再加|不要要求平台/, '必须写明不要要求平台加端口（配额语义已删除）');
  // ③ 可达性（#259 换了口径）：家目录是只读例外 ⇒ 手段必须是 readFile，而不是「文件工具够不到所以用 shell」
  assert.ok(linesMentioning(section, '~/.erix/ports.json').some((line) => /readFile/.test(line)),
    '必须给出读得到 ports.json 的实际手段（#259 起是文件工具，不再是 shell 绕路）');
  assert.match(prompt, /0\.0\.0\.0/, 'dev server 绑 0.0.0.0 的硬约定不能丢（fde-platform §8.4）');
});

// ---------------------------------------------------------------------------
// issue #425（用户体验）：**过程播报**。现场痛点是「agent 干活途中一个字都不说」：
// 界面上能看见的只有工具卡片和偶发的正文，而 transcript 里 `stop_reason=tool_use` 的轮次只有
// 164/973 带正文 ⇒ 一条十几分钟的 run 里用户可能只看到卡片在动。这不是引擎问题（流式通道本来就在），
// 是提示词里从来没要求过「把进展说出来」。本段只钉行为要点，不钉措辞。
// ---------------------------------------------------------------------------

/** 抠出「过程播报」整段（从标题行到下一个空行）。 */
function narrationSection(prompt) {
  const lines = prompt.split('\n');
  const start = lines.findIndex((l) => l.startsWith('过程播报'));
  assert.notEqual(start, -1, 'SYSTEM_PROMPT 必须有「过程播报」这一段（#425 的落点）');
  const rest = lines.slice(start);
  const end = rest.findIndex((l) => l.trim() === '');
  const section = (end === -1 ? rest : rest.slice(0, end)).join('\n');
  assert.ok(section.length > 100, '过程播报段不该是空壳');
  return section;
}

test('#425：SYSTEM_PROMPT 有「过程播报」段，并写清开工先回一句 / 阶段报结果 / 失败也要报', () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  const section = narrationSection(prompt);
  // ① 开工先回一句（否则从发送到第一个工具卡片之前用户看到的是完全空白）
  assert.match(section, /先回一句/, '必须要求收到任务先回一句再动手');
  assert.match(section, /工具调用|工具/, '必须把「用户看不见工具调用」这个因果写出来（否则这句会被当成客套）');
  // ② 阶段报结果：判据是「按阶段/里程碑」而不是「每轮」——每轮都播会烧 token 也遮信息
  assert.match(section, /每完成一个阶段|阶段/, '必须把播报节奏钉在阶段上，不是每轮刷屏');
  assert.match(section, /下一步/, '报结果同时要报下一步（用户要的是“到哪了”，不是流水账）');
  // ③ 不要拿工具报错去打断用户（否则播报会变成新的打扰源）
  assert.match(section, /自己的活|不许打断|不要拿它们打断/, '必须区分「需要用户参与」与「自己的活」，不要把播报变成插话');
  // ④ 失败不许咽下去（长时间静默后只给一句成功摘要 = 用户永远不知道绕过了什么）
  assert.match(section, /失败/, '必须要求失败也播报');
  // ⑤ 反向约束：播报不是第二段摘要（不钉这句，播报会膨胀成每次一段小作文）
  assert.match(section, /一句话|不是报告/, '必须钉住播报的长度约束');
});

test('#425：播报段不得把「多久没说话」这类展示层阈值拄进提示词（单一真相在前端常量）', () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  const section = narrationSection(prompt);
  // 状态条的等待阈值住在 portal/frontend/src/lib/runMomentum.ts；提示词里写「超过 60 秒没说话」
  // 就是埋下第二份必然漂移的阀值（改一个数要同时改两个包）。
  assert.doesNotMatch(section, /\d+\s*(秒|s)\b/, '播报段不得写具体秒数/阈值（展示层常量是唯一真相）');
});

test('#425：usage 事件不再被丢弃（旧代码把「不记账」做成了「不显示」）', () => {
  const src = fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8');
  const loop = extractOnEventBlock(src);
  assert.doesNotMatch(loop, /type === 'usage'\)\s*return/, 'onEvent 里不得再 `return` 掉 usage 帧');
  assert.match(loop, /loopEventPayload\(/, '接线处不得手拄第二份 payload');
  assert.match(src, /case 'usage': \{[\s\S]*?context_window/, 'usage payload 必须带宿主侧 context_window（没配则不写键）');
  // 记账那一侧的口径不得因为「要显示」而漂：onUsage 依旧不产事件，终态仍只吃 U2 载荷。
  assert.match(src, /onUsage: \(\) => \{\}/, 'onUsage 必须仍是空实现（记账单一来源 = runToolLoop 返回值）');
});

/** 抠出 `onEvent: (event) => ...` 那一小段源码（防「去重」在重构里静默回来）。 */
function extractOnEventBlock(src) {
  const start = src.indexOf('onEvent: (event)');
  assert.notEqual(start, -1, 'worker.js 必须仍有 `onEvent: (event) => …` 接线');
  const end = src.indexOf('onDelta:', start);
  assert.notEqual(end, -1, 'onEvent 与 onDelta 之间必须能划出一段（抠取器假设的形状变了要同步本文件）');
  return src.slice(start, end);
}

// ---------------------------------------------------------------------------
// issue #595（能力市场 P0）：「平台技能」段的接线与措辞。
// 这一段的成败形状与 #451 完全同构：**拼错不报错**，只是模型永远看不见技能，或看见了调不到的工具。
// 所以三条都做成源码级锁（不看运行期输出：worker 起不来时它们同样必须能判）。
// ---------------------------------------------------------------------------

test('#595 接线锁①：能力采集点唯一、在 startRun 体内，且 excludeSkillIds 真的传给了 buildSkillTools', () => {
  const src = fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8');
  const hits = src.match(/buildCapabilityIndex\(/g) ?? [];
  assert.equal(hits.length, 1, `采集点必须唯一（实际 ${hits.length} 处）：两处采集 = 两个时刻读同一个文件，`
    + '中间被物化重写就会出现「提示词说有三条、工具面只装两条」，模型去调一个 Unknown tool');
  const { startRunAt, endAt } = startRunBodyRange(src);
  const at = src.indexOf('buildCapabilityIndex(');
  assert.ok(at > startRunAt && at < endAt,
    `采集必须在 startRun **函数体内**（实际 index=${at}）：worker 进程被复用给下一个 run，提到模块顶层 = `
    + '第二个 run 沿用第一个 run 的快照（与 #451 的 AGENTS.md 同一条老账）');
  // L2 的落点：停用项必须真的进 `buildSkillTools`，否则「页面里关了」只关掉了提示词、没关掉工具面。
  // 只认 `await buildSkillTools({`：本文件的注释里也写着 `buildSkillTools({excludeSkillIds})`，
  // 裸正则会把注释当成第二个装配点（261116 审计同型：注释命中让锁看起来红/绿都不对）。
  const calls = src.match(/await buildSkillTools\(\{[\s\S]*?\}\)/g) ?? [];
  assert.equal(calls.length, 1, `技能装配点必须唯一（实际 ${calls.length} 处）`);
  assert.match(calls[0], /excludeSkillIds: capabilityExclude/,
    `buildSkillTools 必须收到 excludeSkillIds（只改提示词不改装配 = 模型看不见但工具仍在，用户以为关了）：${calls[0]}`);
  assert.match(calls[0], /home: process\.env\.HOME \|\| '\/home\/erix'/,
    '技能装配仍走 $HOME（~/.erix/skills 是市场写的那一侧）');
});

test('#595 接线锁②：提示词不再声称「工具面只有这些」，并说明末尾的平台技能段是什么', () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8'));
  // 旧句子在装了技能之后**必然是谎**（工具面不止那些），留着比删掉更坏：模型会据此判定
  // 「末尾那段列出的工具不在工具面里」，从而不调它。
  assert.doesNotMatch(prompt, /工具面只有这些/, `旧口径必须退场（技能装配进来之后它就不成立）：${prompt.slice(0, 200)}`);
  assert.match(prompt, /工具面/, '工具面这一句必须仍在（工具名清单的单一来源，只是不再穷举）');
  assert.match(prompt, /平台技能/, '必须告诉模型末尾可能出现「平台技能」段（不告知 = 它不知道那些工具能用）');
  assert.match(prompt, /末尾/, '必须写明那段的位置在提示词末尾（否则模型会去找一个不存在的工具说明）');
  // 反向防漂移：段不存在是默认形态（没装技能），提示词不得把它写成一定存在的事实。
  assert.match(prompt, /若本提示词\*\*末尾\*\*出现|如果本提示词\*\*末尾\*\*出现/,
    '必须写成条件式（没装技能时那段根本不存在，写成事实会让模型去找不存在的东西）');
  // 内置工具名一个都不许掉（这条与本单无关，但改同一句话时最容易手滑）。
  for (const n of ['readFile', 'searchText', 'tree', 'edit', 'writeFile', 'shell']) {
    assert.ok(prompt.includes(n), `内置工具名 ${n} 不得在改版时丢掉`);
  }
});

test('#595 接线锁③：降级走现成 MSG.LOG，不新增事件类型（采集失败不许把 run 打死）', () => {
  const src = fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8');
  const { startRunAt, endAt } = startRunBodyRange(src);
  const body = src.slice(startRunAt, endAt);
  // 顺序是 `type: MSG.LOG` 在前、`msg:` 在后（本仓 sendIpc 的固定形状），反向匹配才会假绿。
  assert.match(body, /type: MSG\.LOG[\s\S]{0,160}capability index collection failed/,
    '采集失败必须落一条 warn（否则线上只看得到「模型不知道有技能」，看不到为什么）');
  assert.equal((body.match(/type: 'CAPABILITY|MSG\.CAPABILITY/g) ?? []).length, 0,
    '不得为能力市场新增 IPC 事件类型（#451 定下的口径：记账走现成 MSG.LOG）');
});

// feat-261214-14（重做 261201-12）：开工前先**看文档 → 再谈方案 → 最后动手**。
// 只钉**行为要点**，不钉措辞（沿用本文件「抠段落 + 断行为标记」的先例，见 previewSection）：
// 先把「开工前的顺序」这一节抠出来（从标题行到下一个「交付规则」前），再断言几个行为标记都在。
function docsFirstSection(prompt) {
  const start = prompt.indexOf("开工前的顺序");
  assert.ok(start >= 0, "the docs-first section must exist in the system prompt");
  const end = prompt.indexOf("交付规则", start);
  assert.ok(end > start, "the docs-first section must sit before the delivery-rules section");
  return prompt.slice(start, end);
}

test("system prompt tells the agent to look at the project docs before acting", () => {
  const prompt = extractSystemPrompt(fs.readFileSync(path.join(RUNNER_DIR, "worker.js"), "utf8"));
  const section = docsFirstSection(prompt);
  // 第 1 条本身：接到任务先用文件工具读项目文档（不能只靠第 4 条里出现的 `docs/` 蒙过）
  assert.match(section, /接到任务[^\n]{0,40}用文件工具[^\n]{0,40}文档/, '必须先读项目文档这条行为要点要在第 1 条里站着');
  assert.match(section, /四格/);
  // 两条硬约束分开钉：缺格先聊方案 与 这一轮不要开工，缺任何一条都该红
  assert.match(section, /先跟用户把方案聊清楚/);
  assert.match(section, /这一轮不要开工/);
  assert.match(section, /最多问\s*\d+\s*个问题|最多\s*\d+\s*个/);
  assert.match(section, /候选|选/);
  assert.match(section, /写进项目文档|写回|写进[^\n]{0,8}docs/);
  assert.match(section, /不许自评/);
  assert.match(section, /文档跟事实不符时先说|哪一页哪一句、跟什么不符/);
  // 回复语言由 system 末尾的账号语言设定段（localeSection）决定：本节不许规定某个固定句式
  assert.doesNotMatch(section, /直接说「/, '本节不许把某个中文固定句式写成必答（否则英文任务无法同时满足语言规则）');
});
