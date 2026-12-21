// issue #421 / #438（切片 B）判据（跨端面）：erix-agent 承诺给宿主的事件全集 vs 本站三处白名单。
//
// 为什么放在 `portal/test`（而不是前端 spec）：这条要同时读**后端源码**与**前端源码**。前端
// vitest 的全局 environment 是 jsdom，读源码只能走 vite `?raw`，而 vite 的 fs 边界不许越出
// `portal/frontend`（issue #349 已为此换过一次写法）。跨边界的结构对账本来就该住在后端侧
// （同 `portal/test/termination-contract.test.js`：那边锁「常量 ↔ 文档枚举表 ↔ 引擎源码」）。
//
// 三处集合各自独立存亡（#288 教训、#371-A 又犯一次）：
//   ① 前端 `useEventStream.ts` 的 `EVENT_TYPES`（EventSource `addEventListener` 的唯一来源）
//      —— 漏 = **实时一条都收不到**（不报错、不警告）；
//   ② 前端 `HISTORY_REPLAY_TYPES` —— 漏 = **刷新后消失**；
//   ③ 后端 `http.js` 的 `HISTORY_EVENT_TYPES` —— 漏 = **刷新后后端根本不下发**。
// 写入侧不过白名单（`internal.js` 直接 `INSERT INTO run_events`），所以「库里没这条」永远不是借口：
// 漏接的事件只是躺在表里没人读。
//
// ⚠ 0.32.0（#499）：`LoopEvent` 联合类型 **27 类 → 28 类**（只多 `host_steer_injected`，删 0）。
// 它的逐类决定在下面的 `EXEMPT_FROM_TIMELINE` 里（订得到、不刷行、不回放）——只加前端 `EVENT_TYPES`
// 不在这里写决定，S2 就是为治这个而存在的。
//
// ⚠ #438 切片 B 改的是**这份清单的来源**：`ENGINE_PROMISED_EVENTS` 不再手抄（手抄清单就是本片
// 要治的病灶 —— 0.29.0 把联合类型从 16 类长到 19 类，手抄那份**不会自己红**），而是从**已安装引擎
// 源码**里解析 `LoopEvent` 的 `@property` 联合类型。解析不到 ⇒ `t.skip` 并写明原因（不许退化成
// 硬抄清单：那就是把「库里存着、没人读」换成「测里抄着、没人管」）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const PORTAL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FE_EVENTS = path.join(PORTAL_DIR, 'frontend', 'src', 'composables', 'useEventStream.ts');
const HTTP = path.join(PORTAL_DIR, 'src', 'http.js');

// ---------------------------------------------------------------------------
// 引擎承诺面：**从已安装引擎源码解析**，不手抄
// ---------------------------------------------------------------------------

/** 定位**装在本 worktree 里的**引擎根目录（与 `runner/test/fold-notes.test.js` C18 同一手法）。 */
function engineRoot() {
  // 不用 `resolve('erix-agent/package.json')`：引擎 `exports` 没列 `./package.json`
  // ⇒ `ERR_PACKAGE_PATH_NOT_EXPORTED`（实测）。解析主入口再向上找包根。
  let dir = path.dirname(createRequire(import.meta.url).resolve('erix-agent'));
  while (dir !== path.dirname(dir)) {
    const pj = path.join(dir, 'package.json');
    if (fs.existsSync(pj) && JSON.parse(fs.readFileSync(pj, 'utf8')).name === 'erix-agent') return dir;
    dir = path.dirname(dir);
  }
  throw new Error('找不到已安装 erix-agent 的包根');
}

/**
 * 解析 `LoopEvent` typedef 上的 `@property {"a"|"b"|…} type` 联合类型。
 *
 * 返回 `{ version, types, source }`；任何一步不成立都**抛错**（调用方据此 skip 并写明原因），
 * 绝不悄悄退回一份手抄清单。
 */
function parseEngineLoopEventTypes() {
  const root = engineRoot();
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const loopPath = path.join(root, 'src', 'loop', 'orchestrator.js');
  if (!fs.existsSync(loopPath)) throw new Error(`引擎源码里没有 ${loopPath}（随包裁剪或改版）`);
  const src = fs.readFileSync(loopPath, 'utf8');
  // 锚点 = typedef 头 + 紧跟的那条 `@property {...} type`。两处都钉，任一处被搬走就抛。
  const typedefAt = src.indexOf('@typedef {object} LoopEvent');
  if (typedefAt < 0) throw new Error('orchestrator.js 里找不到 `@typedef {object} LoopEvent`');
  const tail = src.slice(typedefAt, typedefAt + 4000);
  const union = tail.match(/@property \{([^}]*)\} type/);
  if (!union) throw new Error('LoopEvent typedef 里找不到 `@property {...} type` 联合类型行');
  const types = [...union[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
  if (types.length < 8) throw new Error(`解析到的联合类型只有 ${types.length} 项，抽取姿势可疑：${types.join(', ')}`);
  // 发射点扫描面 = 引擎 `src/` 下的全部 `.js`（`attempt`/`recovering`/`recovered` 住在
  // `loop/provider-runner.js`、`run_outcome` 的记录体住在 `loop/judge-record.js` ⇒ 只看
  // orchestrator.js 会把它们误判成「没人发」）。
  const srcFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) srcFiles.push(full);
    }
  };
  walk(path.join(root, 'src'));
  const emissions = srcFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  return { version, types, source: src, emissions, fileCount: srcFiles.length };
}

const engine = parseEngineLoopEventTypes();

/**
 * 引擎承诺给宿主的事件全集。来源（**不凭记忆、不手抄**）：`erix-agent` `src/loop/orchestrator.js` 里
 * `LoopEvent` 的 `@property` 联合类型。上游改这个联合类型 ⇒ 本测红 ⇒ 逼本站重看承接面
 * （#421 那 5 类漏接就是这么找出来的；0.29.0 又从 16 类长到 19 类）。
 */
const ENGINE_PROMISED_EVENTS = engine.types;

/**
 * 引擎**经 `onEvent` 真发、却没进上面那个联合类型**的事件。
 *
 * **0.30.0 起为空集**：0.29 时代这三条（`continuity_injection_skipped` / `continuity_written` /
 * `continuity_write_failed`）经 `onEvent` 真发但漏登记，0.30.0 把三条全补进了 `LoopEvent` 联合类型
 * ⇒ 「联合外真发」这个逃生口今天**没有任何成员**。它作为机制保留（S6 逐条验）：将来上游再漏登记一条，
 * 把名字加进来即可，不必重写判据。
 */
const ENGINE_UNPROMISED_EVENTS = [];

/**
 * **显式豁免表**：订得到、但故意不进时间线也不进回放的类型，必须写理由（#438 口径：
 * 逐类决定「进时间线 / 只订不回放下发 / 显式豁免」，豁免必须写理由）。
 *
 * 三条各自的裁定（每条都能被下面的 S2/S3/S5 反向检查）：
 * · `run_outcome`：每 run 一条的 run 级汇总，与 `run_end`（rounds / 终局）语义重叠，今天没有读者；
 *   放进回放只会让刷新时多一堆没人看的行。0.29.0 复核：载荷多了 `verification` / `termination`
 *   两个键，**重叠关系没变**（`run_end` 仍是终局的唯一展示面），理由仍成立。
 * · `config_override_conflict`：启动期一次性的配置冲突（`config.*` 与同名扁平键值不同）。本站只写
 *   `config.<组>.<叶>`（切片 A 迁移后的唯一拼写）⇒ **结构上不可能出现**；真响了就是宿主代码 bug，
 *   账在 runner 的 warn LOG（`runner/lib/engine-notices.js`），时间线上没有用户可行动的信息。
 * · `continuity_injection_skipped`：本站 `config.continuity` 与 `capabilities.hooks.continuityProvider`
 *   都不传（`handoff` 默认 `off`）⇒ 引擎连注入分支都进不去。
 *   ⚠ **0.30.0 复核**：它已进 `LoopEvent` 联合类型（0.29 时「不在 typedef 里」那半句理由**已失效**），
 *   剩下的一半仍然成立（本站结构上不产生）。
 * · `continuity_written` / `continuity_write_failed`（0.30.0 新增进联合类型）：续接块的**写者**那一半。
 *   本站 `config.continuity.handoff=off` ⇒ 引擎不写、不发；`write_failed` 即使真响也有 runner 的 warn LOG。
 * · `final_guard_extend`（0.30.0 新增）：**guard 专属**。两个发射点（`orchestrator.js:4744` / `:4849`）
 *   都在 guard 裁决后的扩轮路径上（revise 补跑 / 交付物补齐），本站**不传 `finalGuard`** ⇒ 结构上不产生。
 * · `context_unknown_option`（0.30.0 新增）：唯一发射点在 `createAssemblyPort`（`assembly.js:999`，
 *   走 `port.emit`），而**本站从不走装配口**（真链路直连 `runToolLoop`，口径见 `runner/lib/compact-knobs.js`）
 *   ⇒ 结构上不可能出现。真响了就说明本站开始用装配口且写错了 `context` 子键——那正是 runner warn LOG 的活。
 * · `tool_output_aggregate`（0.30.0 新增）：单轮工具输出超聚合预算时逐条发（`run-snapshot-executor.js:218`，
 *   载荷带 `action` / `reason` / `budgetTokens` / `inlineTokens` / `projectedTokens`）。**不刷行**的理由：
 *   被归档/stub 化的结果**正文本身就在工具卡片里可见**（模型看到的就是那段 stub 文字），时间线再加一行
 *   是同一件事说两遍；而它每轮可以多条 ⇒ 重型 run 会刷屏。账在 runner 的 info LOG。
 * · `host_steer_injected`（0.32.0 新增，#499）：运行中「转向」被注入成一条 user 轮的事实
 *   （载荷 `round` / `chars`，发射点 0.32.0 `orchestrator.js:3300`）。本站不传
 *   `capabilities.hooks.nextUserTurn`（现查：`grep -rn "hooks\s*:" portal runner | grep -v node_modules`
 *   = 0 命中，唯一命中的是 `useEventStream.ts:510` 那个同名前端参数），而引擎在钩子不是函数时
 *   直接早退（`orchestrator.js:3253`）⇒ **结构上不产生该事件**，同 `run_outcome` /
 *   `continuity_injection_skipped` 先例：订得到（水位线与 `hooks.onEvent` 观察面拿得到），
 *   但不进回放、不进后端下发。真开了 `nextUserTurn` 那天要重看这条决定（用户可见的反馈已在
 *   `queue_update`（#370）与注入后的正文里，所以即使真响了也不刷行仍是可接受口径）。
 */
const EXEMPT_FROM_TIMELINE = {
  run_outcome: '与 run_end 语义重叠且今天无读者；0.29/0.30 下重叠关系未变（见上）',
  config_override_conflict: '启动期一次性配置冲突，本站只写 config.* 故结构上不可能；账在 runner warn LOG',
  // ⚠ 工单 261204-05 / S6（记账）：这张表原本挂着 `continuity_injection_skipped` / `continuity_written` /
  // `continuity_write_failed` 三条的豁免理由（当时它们**在** `LoopEvent` 联合类型里，只是本站不传
  // `config.continuity`（handoff 默认 off）也不传 `continuityProvider` ⇒ 结构上不产生）。
  // **erix-agent 0.35.0 起引擎不再发这三类**：实测（本文件顶层从已安装引擎源码解析 + 全 `src/` 发射点
  // 扫描）它们既不在联合类型的 32 类里，也没有任何 `type: "…"` 发射点 ⇒ 三条豁免连同 `EVENT_TYPES`
  // 里的订阅一起摘掉（留着就是永不触发的死支，而 S1 会红在这三行：「上游不发 ⇒ 该删豁免」）。
  // `ENGINE_UNPROMISED_EVENTS` 仍是**空集**：今天没有任何「联合外真发」的事件需要逃生口。
  // 将来上游若重新发这三类，先从联合类型/发射点两处重新量，再把决定（进时间线还是豁免）重新写回来。
  final_guard_extend: 'guard 专属（两个发射点都在 guard 裁决后的扩轮路径）；本站不传 finalGuard ⇒ 结构上不产生',
  context_unknown_option: '唯一发射点在 createAssemblyPort，本站从不走装配口 ⇒ 结构上不产生；账在 runner warn LOG',
  tool_output_aggregate: 'stub 正文已在工具卡片里可见（重复），且每轮可多条 ⇒ 不刷行；账在 runner info LOG',
  // issue #499（erix-agent 0.32.0）：本站不传 nextUserTurn 钩子 ⇒ 结构上不产生（上面那段是完整版理由）。
  host_steer_injected: '本站不传 capabilities.hooks.nextUserTurn（引擎钩子不是函数就早退）⇒ 结构上不产生；不进回放也不下发',
  // issue #895（erix-agent 0.34.0，上游 #862）：引擎新增两类事件，本站已有自己的用户面，不进时间线。
  final_text_textualized_tool_call: '引擎侧文本化散文事件，与本站同一终态事务合成的 textualized_tool_call（#243/#895）是同一事实两种载体，时间线再加=说两遍；订得到不进回放不下发',
  deliverable_blind: '引擎内部「散文文本不算交付物」判定信号（§2.2），无独立用户动作；用户面已由 textualized_tool_call 承担；订得到不进回放不下发',
  // 工单 261204-05 / S1（erix-agent 0.35.0）：`LoopEvent` 联合类型新增 5 类，其中 4 类在本站裁定为
  // 「订得到、不刷行、不回放」。共同前提：它们都**不进** runner 的 notice（`runner/lib/engine-notices.js`
  // 保持 11 类）——前三类是每轮 / 每跑事件，建成 notice 就是 LOG 刷屏；第四条的载荷只是四个诊断数，
  // 没用户可行动信息。这也是一条**决定**（不是漏做），写在下面每条的理由里。
  round_usage: '每轮 token 用量（round/outputTokens/可选 inputTokens，发射点 0.35.0 orchestrator.js:6385）：round_end 已带同一轮的 usage，逐轮再来一行是把同一本账说两遍；订得到即可（水位线/诊断要用时去 run_events 查这一类）；runner 侧不建 notice（每轮事件会刷屏）；不进回放不下发',
  board_rejected: '引擎内部「白板」更新被闸挡下（发射点 0.35.0 orchestrator.js:4443，闸在 run-state.js:708-725），detail 只有 over-limit / empty-over-nonempty 两个枚举值 ⇒ 用户没有任何可操作对象；事实已在 run_events 与引擎 run state 两处留账（要看去那两处）；不进回放不下发',
  store_folds_channel_absent: 'store 没实现 appendFold/loadFolds ⇒ 专用 folds 通道被跳过（三个发射点 0.35.0 orchestrator.js:1499/:1509/:1527 都在通道探测上），而本站 store 结构上就是这样 ⇒ **每跑必发**；进时间线就是每跑一行固定噪声，折叠仍落轮记录、用户看的折叠可见性由历史块负责；runner 侧不建 notice（每跑事件会刷屏）；不进回放不下发',
  history_block_budget: '历史块装进请求后的 token 账（apiInputBefore/apiEstimateBefore/apiInputAfter/tokensAfter，发射点 0.35.0 orchestrator.js:4762）是诊断量而非用户可行动事实；时间线里 compaction 行已在说「折了/没折」，runner 侧 S3b 的 E1b 已钉「块被丢要响」；runner 侧不建 notice（每轮事件会刷屏）；不进回放不下发',
  // 工单 261221-01 / issue #1202（erix-agent 0.39.0，上游 #1192）：`LoopEvent` 联合类型 32 → 33 类，
  // 新增的这一条是事实档事件（发射点 0.39.0 orchestrator.js:6113）。
  max_tokens_tool_use_dropped: '一轮输出撞 max_tokens 且带 tool_use ⇒ 引擎整轮作废并 nudge 重发（run 继续，下一轮 round_start 就清掉实时正文），连续 3 次才以既有 continuation_exhausted 终局；事实档落 run_events，用户面没有独立动作；订得到不进回放不下发',
};

/**
 * 引擎**真发**、本站**故意不订**的事件（不进 `EVENT_TYPES`）。0.30.0 - 0.34.0 期间为空。
 *
 * 工单 261204-05 / S5 起它有了第一个成员，但口径不同：`compaction_strategy_fallback` 不是
 * 「引擎发而我们不订」，而是**在 `LoopEvent` 联合类型里在册、但 0.35.0 全 `src/` 零发射点**
 * ⇒ 订了也永不触发。进本表的唯一通行证是「引擎真的不发它」（S1 逐条验）+ 写明理由，
 * 并且 S5 反向钉住「三处集合一处都不兴装着它」。`ENGINE_UNPROMISED_EVENTS` 仍是空集。
 */
const NOT_SUBSCRIBED = {
  compaction_strategy_fallback: '0.35.0 起引擎零发射点（strategy 名字形态整条退役，但联合类型里还挂着它）⇒ 订了就是永不触发的死支；旧发射点是 0.34 的 orchestrator.js:3193，重订前先重新量',
};

/**
 * 0.35.0 起引擎**整条拿掉**的三条 `continuity_*`（既不在联合类型里、也零发射点，本站已不再订阅）。
 * S6 钉的就是这三条的**记账**：一旦上游重新发它们，下面的「零发射点」断言会先红，提醒重看决定。
 */
const CONTINUITY_RETIRED = ['continuity_injection_skipped', 'continuity_written', 'continuity_write_failed'];

function literalsIn(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `源码里找不到锚点「${marker}」：集合被搬走/改名，本测会失去对象（宁可先红在这里）`);
  const after = source.slice(start);
  const end = after.indexOf('] as const') >= 0 && after.indexOf('] as const') < 4000
    ? after.indexOf('] as const')
    : after.indexOf(']);');
  assert.ok(end > 0, `锚点「${marker}」之后找不到集合结尾`);
  return new Set([...after.slice(0, end).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]));
}

function feSource() { return fs.readFileSync(FE_EVENTS, 'utf8'); }
function liveSet() { return literalsIn(feSource(), 'export const EVENT_TYPES = ['); }
function replaySet() { return literalsIn(feSource(), 'const HISTORY_REPLAY_TYPES = new Set(['); }
function backendSet() { return literalsIn(fs.readFileSync(HTTP, 'utf8'), 'const HISTORY_EVENT_TYPES = new Set(['); }

/**
 * 按行剥掉**整行注释**（`trim()` 后以 `//`、`*`、`/*` 开头的行跳过）。
 * 工单 261204-08 R1-7：`engine.emissions` 是**未剥注释的整份引擎源码**，`type: "…"` 在注释里也会命中
 * （实测 src/ 里 240 行命中、其中 15 行在注释里）⇒ 某类型若只在注释里出现，`engineEmits` 会**假绿**，
 * 而「在册但不真发」（`continuity_*` 那一类）正是要靠它抓的。
 * ⚠ **残留口径（刻意的保守选择）**：**代码行尾的注释仍会被算进去**（`go(); // type: "x"` 里的字面量仍判
 *   true）——宁可留一点假绿风险，也不为了精确剥注释去写半吊子词法器；真要精确时再上 AST。
 */
function stripWholeLineComments(src) {
  return src
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
    })
    .join('\n');
}

/** 在**给定源码**里判 `type: "<name>"` 发射点（已剥整行注释）——纯函数，便于把剥注释行为本身钉住一格。 */
function emitsInSource(src, name) {
  return new RegExp(`type: "${name}"`).test(stripWholeLineComments(src));
}

/** 引擎源码里是否存在 `type: "<name>"` 的发射点（= 引擎真会发它；已剥整行注释，见 stripWholeLineComments）。 */
function engineEmits(name) {
  return emitsInSource(engine.emissions, name);
}

test('R1-7 engineEmits 会剥掉整行注释：只在注释里出现的 type 不算发射点（真代码行里的算）', () => {
  // 只在**行注释**里 ⇒ 必须 false（此前会假绿）。
  assert.equal(emitsInSource('  // 说明见文档 type: "only_in_line_comment" 之类\nfoo();', 'only_in_line_comment'), false,
    '行注释里的 type 字面量不得算发射点');
  // 只在 **块/JSDoc 注释**（以 /* 或 * 开头的行）里 ⇒ 同样 false。
  assert.equal(emitsInSource('/**\n * type: "only_in_block_comment"\n */\nbar();', 'only_in_block_comment'), false,
    '块注释里的 type 字面量不得算发射点');
  // 在**真代码行**里 ⇒ 必须 true。
  assert.equal(emitsInSource('yield { type: "real_code_emit", x: 1 };', 'real_code_emit'), true,
    '真代码行里的发射点必须算数');
  // 残留口径：代码行尾的注释里的字面量**仍算** true（刻意的保守选择，见 stripWholeLineComments 注释）。
  assert.equal(emitsInSource('go(); // type: "trailing_comment"', 'trailing_comment'), true,
    '行尾注释里的字面量仍判 true（保守口径，宁可留一点假绿风险）');
});

/**
 * **只订不回放下发**的运行态语义事件（#89 红线：历史回放绝不驱动运行态状态机）。
 * 它们不需要「豁免理由」——它们**有读者**（展示 / 水位线），只是那个读者不在回放路径上。
 */
const LIVE_ONLY = {
  usage: '单次 provider 调用的用量：只用于实时展示与水位线，不进历史回放（#89 / #425 口径）',
};

test('S0 承诺清单是从**已安装引擎源码**解析出来的（不是手抄），并报出版本', () => {
  // 解析失败时本文件在模块顶层就抛了；能走到这里说明拿到了一份非空联合类型。
  // 这条同时钉住「不许退化成硬抄」：联合类型被搬走/改名 ⇒ parseEngineLoopEventTypes 抛 ⇒ 本文件红，
  // 而不是像手抄清单那样**静默过期**。
  assert.ok(ENGINE_PROMISED_EVENTS.length >= 8,
    `解析到的联合类型只有 ${ENGINE_PROMISED_EVENTS.length} 项：${ENGINE_PROMISED_EVENTS.join(', ')}`);
  assert.equal(new Set(ENGINE_PROMISED_EVENTS).size, ENGINE_PROMISED_EVENTS.length, '联合类型里有重复项');
  assert.match(engine.version, /^\d+\.\d+\.\d+$/, `引擎版本读不出来：${engine.version}`);
});

test('S1 引擎承诺的每一类都订得到（“订得到”不可豁免）', () => {
  const live = liveSet();
  assert.ok(live.size >= 20, `抽到的 EVENT_TYPES 只有 ${live.size} 项，抽取姿势可疑`);
  // 「不订」只有一条活路：进了 `NOT_SUBSCRIBED` 并写明理由——而本测不信口头理由，它去引擎源码里
  // 量：只有**真的零发射点**才配不订（0.35.0 的 `compaction_strategy_fallback` 就是这种：联合里在册
  // 但全 `src/` 零发射点）。除此之外缺一类就是 #421 的原病灶。
  const missing = ENGINE_PROMISED_EVENTS.filter((type) => !live.has(type) && NOT_SUBSCRIBED[type] === undefined);
  assert.deepEqual(missing, [],
    `实时监听里没有 ${missing.join(', ')} ⇒ 浏览器一条都收不到（#421 的原病灶）`);
  for (const [type, reason] of Object.entries(NOT_SUBSCRIBED)) {
    if (!ENGINE_PROMISED_EVENTS.includes(type)) continue; // 联合外的走 S6 那套逐条验
    assert.ok(reason.length > 6, `${type} 的不订也必须写理由——写了才算决定`);
    assert.equal(engineEmits(type), false,
      `${type} 在承诺清单里、引擎又有发射点，却躺在 NOT_SUBSCRIBED ⇒ 这不叫豁免，叫漏接`);
  }
  // 豁免表里的每一条都必须要么在承诺清单里、要么在「联合外真发」清单里
  //（上游不发了 ⇒ 该删豁免，而不是让豁免表烂着）
  for (const type of Object.keys(EXEMPT_FROM_TIMELINE)) {
    if (NOT_SUBSCRIBED[type] !== undefined) continue;
    assert.ok(ENGINE_PROMISED_EVENTS.includes(type) || ENGINE_UNPROMISED_EVENTS.includes(type),
      `豁免表里的 ${type} 既不在承诺清单也不在「联合外真发」清单里：上游不发了，该删豁免`);
  }
});

test('S2 承诺清单里**逐类**都有决定：进时间线 / 只订不回放 / 写明理由的豁免', () => {
  const replay = replaySet();
  const back = backendSet();
  const undecided = [];
  for (const type of ENGINE_PROMISED_EVENTS) {
    const inTimeline = replay.has(type) && back.has(type);
    const decided = Object.hasOwn(EXEMPT_FROM_TIMELINE, type) || Object.hasOwn(LIVE_ONLY, type)
      || Object.hasOwn(NOT_SUBSCRIBED, type); // 工单 261204-05 / S5：「引擎不发了 ⇒ 不订」也是一种写下来的决定
    if (!inTimeline && !decided) undecided.push(type);
    if (inTimeline && decided) undecided.push(`${type}(既进时间线又在豁免/只订表)`);
    // 「只订不回放」不许半进：只进回放不进后端（或反之）会让 S4 红，这里只钉两表不重叠
  }
  assert.deepEqual(undecided, [],
    `这些类型既没进时间线也没写决定：${undecided.join(', ')}（#438：逐类决定，写了才算决定）`);
  for (const table of [EXEMPT_FROM_TIMELINE, LIVE_ONLY, NOT_SUBSCRIBED]) {
    for (const [type, reason] of Object.entries(table)) {
      assert.ok(reason.length > 6, `${type} 的决定必须写理由——写了才算决定，没写就是漏`);
    }
  }
});

test('S3 豁免的类型：订得到，但不进前端回放、也不进后端下发白名单', () => {
  const live = liveSet();
  const replay = replaySet();
  const back = backendSet();
  for (const type of Object.keys(EXEMPT_FROM_TIMELINE)) {
    if (NOT_SUBSCRIBED[type] !== undefined) continue;
    assert.ok(live.has(type), `${type} 订都订不到就不叫豁免，叫漏`);
    assert.equal(replay.has(type), false, `${type} 已进前端回放 ⇒ 要么真接了，要么在刷没人看的行，请重读豁免理由`);
    assert.equal(back.has(type), false, `${type} 已进后端历史白名单 ⇒ 同上`);
  }
});

test('S4 前端回放集合与后端下发白名单**逐项相等**（不是子集：多一边少一边都是 bug）', () => {
  const replay = replaySet();
  const back = backendSet();
  const onlyFe = [...replay].filter((t) => !back.has(t)).sort();
  const onlyBe = [...back].filter((t) => !replay.has(t)).sort();
  assert.deepEqual(onlyFe, [], `前端能回放、后端却不下发（这些类型刷新后永远空白）：${onlyFe.join(', ')}`);
  assert.deepEqual(onlyBe, [], `后端下发、前端却不处理（白送的数据没人读）：${onlyBe.join(', ')}`);
});

test('S5 反向防推测键：承诺清单里的每一类引擎都真发（读已安装引擎源码）', () => {
  assert.ok(engine.fileCount >= 20, `只扫到 ${engine.fileCount} 个引擎源码文件，扫描面可疑`);
  const dead = ENGINE_PROMISED_EVENTS.filter((type) => !engineEmits(type));
  assert.deepEqual(ENGINE_PROMISED_EVENTS.filter((type) => !engineEmits(type) && NOT_SUBSCRIBED[type] === undefined), [],
    `引擎源码里找不到这些类型的发射点 ⇒ 本站的监听/展示是永不触发的死支（推测键），该删：${dead.join(', ')}`);
  // 上面那条「逐类都有发射点」在 0.35.0 上有一个**事实层的例外**，它不能拿「改断言」掩盖，所以显式登记：
  // `compaction_strategy_fallback` 仍在 `LoopEvent` 联合类型里**在册**（0.35.0 实测），但全 `src/` 扫描
  // **零发射点**（`strategy` 名字形态整条退役）⇒ 「在册」不等于「真发」。本站已把它的订阅、回放与
  // 后端下发白名单三处全摘（工单 261204-05 / S5）。
  // ⚠ 判据**没因此放宽**：登记名必须同时过三条断言——事实（引擎真的不发）、本站三处集合**一处都不兴**
  // 装着它、而且它确实还在联合类型里（上游把它从联合里也删了 ⇒ 这张登记表就该删）。
  const live = liveSet();
  const replay = replaySet();
  const back = backendSet();
  for (const type of dead) {
    assert.ok(Object.hasOwn(NOT_SUBSCRIBED, type),
      `${type} 零发射点却没写「不订」的理由 ⇒ 要么从三处集合里摘干净，要么到 NOT_SUBSCRIBED 里记账`);
    assert.ok(ENGINE_PROMISED_EVENTS.includes(type),
      `${type} 已不在 0.35.0 的联合类型里 ⇒ 这条登记过期了，连同下面的三处断言一起清掉`);
    assert.equal(engineEmits(type), false,
      `${type} 在登记表里但引擎又有发射点了 ⇒ 上游把它接回来了，重看本站要不要重新订阅`);
    assert.equal(live.has(type), false, `${type} 零发射点却还在 EVENT_TYPES ⇒ 永不触发的死支，该删`);
    assert.equal(replay.has(type), false, `${type} 零发射点却还在前端回放集合 ⇒ 永不命中的分支，该删`);
    assert.equal(back.has(type), false, `${type} 零发射点却还在后端下发白名单 ⇒ 永不下发的死键，该删`);
  }
});

test('S6 联合类型之外还有引擎真发的事件：逐条有决定（0.35.0 起该清单仍为空，三条 continuity 已被引擎整条拿掉）', () => {
  // 0.29.0 实测：`continuity_injection_skipped` 经 `onEvent` 真发、**不在** `LoopEvent` 联合类型里。
  // 0.30.0 复核（#442）：上游把三条 continuity 全补进了联合类型 ⇒ 「联合外真发」清单为空。
  // **0.35.0 复核（工单 261204-05 / S6）**：上游把这三条**整条删了**——既不在 32 类的联合类型里，
  // 全 `src/` 扫描也零发射点 ⇒ 下面那段旧文案（「它们在 0.30.0 的联合类型里」）已按事实改写。
  // 这条判据把「事实」和「决定」分开钉：事实（引擎真发 / 在不在联合里）读源码得出，决定（豁免理由）在表里。
  for (const type of ENGINE_UNPROMISED_EVENTS) {
    assert.equal(engineEmits(type), true,
      `引擎源码里找不到 type: "${type}" ⇒ 本清单过期了（引擎不发它了，本站的订/豁免都该删）`);
    assert.equal(ENGINE_PROMISED_EVENTS.includes(type), false,
      `${type} 已经进了 LoopEvent 联合类型 ⇒ 请把它从 ENGINE_UNPROMISED_EVENTS 移到承诺清单（并重看它的决定）`);
  }
  // 0.35.0 的事实（改写自旧文案「三条 continuity 都在联合类型里」）：这三条**既不在**联合类型里、
  // **也没有**发射点 ⇒ 本站也不订。真因不是「它们走了联合外豁免路」，而是**本站订阅了、引擎却不再发**
  // ⇒ 永不触发的死支。判据**没放宽**：订阅的每一类都必须在引擎源码里有发射点（或落在
  // `ENGINE_UNPROMISED_EVENTS` 里逐条写理由），而这三条两样都不满足 ⇒ 只能从三处集合里摘掉。
  const liveNow = liveSet();
  for (const type of CONTINUITY_RETIRED) {
    assert.equal(ENGINE_PROMISED_EVENTS.includes(type), false,
      `${type} 又回到 0.35.0 的 LoopEvent 联合类型里了 ⇒ 上游把它接回来了，本段记账要重看（重订 + 重做决定）`);
    assert.equal(engineEmits(type), false,
      `引擎源码里重新出现了 type: "${type}" 的发射点 ⇒ 上面的记账过期，本站要重新逐类决定`);
    assert.equal(liveNow.has(type), false,
      `${type}：0.35.0 已零发射点，却还在前端 EVENT_TYPES 里 ⇒ 本站订了一条永不触发的死支（该删，不是该宽）`);
    assert.equal(Object.hasOwn(EXEMPT_FROM_TIMELINE, type), false,
      `${type}：引擎不发了，豁免表里还挂着它 ⇒ S1 的理由同样适用（上游不发 ⇒ 该删豁免）`);
  }
  // 每一条都要么订了（并写豁免理由），要么在 NOT_SUBSCRIBED 里写明为什么不订
  const live = liveSet();
  for (const type of ENGINE_UNPROMISED_EVENTS) {
    if (NOT_SUBSCRIBED[type] !== undefined) {
      assert.equal(live.has(type), false, `${type} 已在 NOT_SUBSCRIBED 里说明不订，却又出现在 EVENT_TYPES`);
      assert.ok(NOT_SUBSCRIBED[type].length > 6, `${type} 的「不订」也必须写理由`);
      continue;
    }
    assert.ok(live.has(type), `${type} 既没订也没写「不订」的理由 ⇒ 这就是漏`);
    assert.ok(Object.hasOwn(EXEMPT_FROM_TIMELINE, type), `${type} 订了就必须有决定（进时间线或豁免+理由）`);
  }
});
