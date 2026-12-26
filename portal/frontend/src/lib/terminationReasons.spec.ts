// issue #212 防漂移（前端侧）：termination reason 单一常量的自洽性 + 新 reason 的双语文案齐全。
// 与后端 portal/test/termination-contract.test.js 互补：那边锁「常量 ↔ 文档枚举表 ↔ 引擎源码」，
// 本文件锁「常量 ↔ 前端运行时引用 ↔ i18n 双语键集」（i18n 用真实消息对象，不用 fs 读文本）。
//
// issue #349：本文件**不再裸 import `node:` 内建**。原先结构锁用 `readFileSync` 读被测常量的源码文本，
// 而全局 environment 是 jsdom（vite.config.ts:24）——vite 会把 `node:fs` externalize 成浏览器桩，
// suite 载入期直接 `Error: No such built-in module: node:`（0 test 被计；是否发作取决于 transform
// 缓存/并发状态，三个 agent 各见过一次而主 agent 全绿）。改用 vite 的 `?raw` 导入：**同一份源码文本**，
// 零 node 内建依赖，jsdom / node 两种环境下行为一致 ⇒ 那条结构断言的强度一字未降。
// （另一条路「在文件头 docblock 里把环境改成 node」实测被 src/i18n/index.ts:74 的顶层
//  `document.documentElement.lang = …` 挡住：本 spec 经 useEventStream.ts:18 → i18n/index 间接加载它。
//  不去改那个产品代码的顶层副作用，改走「去掉 node:fs 依赖」这条路。
//  ⚠ 本注释里**故意不写那个 docblock 的原文**：vitest 是全文扫指令注释，写全了（即使只是引用）
//  会真被当成环境指令，本文件就跑去 node 环境跑并报 `document is not defined`（本单踩过一次）。)
import { describe, expect, it } from 'vitest';
import terminationReasonsSource from './terminationReasons.ts?raw';
import { RUN_FAIL_REASONS as RUN_FAIL_REASONS_FROM_STREAM } from '../composables/useEventStream';
import { en } from '../i18n/locales/en';
import { zhCN } from '../i18n/locales/zh-CN';
import {
  ENGINE_VERSION_FOR_TERMINATION_REASONS,
  LEGACY_TERMINATION_REASONS,
  PERSISTENCE_TERMINATION_REASON,
  RUN_END_LABEL_REASONS,
  RUN_FAIL_REASON_LIST,
  RUN_FAIL_REASONS,
  RUN_RETRYABLE_ERROR_CODES,
  RUN_TERMINATION_SYSERR_REASONS,
  TERMINATION_REASONS,
  TERMINATION_REASON_SET,
  USER_STOP_TERMINATION_REASON,
  isGatewayMuxNotFound,
  runErrorText,
} from './terminationReasons';

const CJK = /[\u4e00-\u9fff]/;

describe('termination reason 单一常量（issue #212）', () => {
  it('引擎取值面逐项在册：JSDoc 9 值 + persistence_failed，legacy 值不在册', () => {
    expect([...TERMINATION_REASONS]).toEqual([
      'end_turn',
      'no_tool',
      'stall',
      'max_rounds_cap',
      'judge_done',
      'continuation_exhausted',
      'final_guard_unverified',
      'aborted',
      'failed',
      'persistence_failed',
    ]);
    // 版本号是**刻意的 tripwire**：升 erix-agent 时必须重新核过 reason 全集（上游 JSDoc 9 值 +
    // fail() 产出的 persistence_failed）才能追号。0.18.0 → 0.19.0（#299）复核：typedef 从单行
    // 变成多行块（orchestrator.js:443-444）但**九值一字未变** ⇒ 只追版本号。
    // 0.19.0 → 0.20.0（#299）再核：九值仍一字未变（guide §4 的 `aborted` 优先级只改**可达性**，
    // 不改值域）⇒ 只追版本号。
    // 0.20.0 → 0.22.0（#333）三度核：`src/providers/payload.js`/`timeout.js`/`errors.js` 与 0.20.0
    // **逐字节相同**，对 0.22.0 的 `orchestrator.js` 取到的仍是同一组九值⇒ 仍只追版本号，
    // 下面九值断言一字未改（不放宽任何断言，§8.27 先例）。
    // 0.22.0 → 0.23.0（#337 升级片）四度核：整个 `src/providers/` 目录与 `src/loop/termination.js`
    // 与 0.22.0 **逐字节相同**（`diff` 无输出），0.23.0 的 `orchestrator.js` typedef 取到的仍是同一组
    // 九值（顺序、拼写全同，只是行号下移 1 行）⇒ 仍只追版本号，下面九值断言一字未改。
    // 0.26.0 → 0.29.0（#438 升级片；0.27.0 **从未发布**，npm 版本线 0.26.0 → 0.28.0 → 0.29.0）五度核，
    // 按 0.29.0 现查：`src/loop/termination.js` 的 reason 字面值集合两侧 `grep -oE … | sort -u` **逐字相同**
    // （该文件的 diff 只有注释 + #475 强制收尾判据下沉 + #598 续接 finalize 钩子，不改值域）；
    // `orchestrator.js` 的 typedef 现在在 `:655-656`（0.26.0 是 `:490-491`），仍是同一组九值、同一顺序；
    // `src/providers/` 整目录 `diff -rq` **无输出** ⇒ 下面九值断言一字未改。
    // 0.29.0 → 0.30.0（#442 升级片）六度核，按 0.30.0 现查：`src/loop/termination.js` 的 reason 字面值
    // 集合两侧 `grep -oE … | sort -u` **逐字相同**（该文件新增的是 `guardVerdict` / `finalTextFallback` /
    // `deliverablesFailures` 这些附加字段，不是新 reason）；`orchestrator.js` 的 typedef 仍是同一组九值；
    // `src/providers/` 只有 `anthropic.js`(+`.d.ts`) 不同且只是 `@deprecated` 注释 ⇒ 下面九值断言一字未改。
    // 0.30.0 → 0.31.0（#447 升级片）七度核，按 0.31.0 现查：`src/loop/termination.js` 用 `diff -u`
    // 对 0.30.0 **无任何输出**（逐字节相同，比 0.30 那次更强）；`orchestrator.js` 的 typedef 仍是同一组
    // 九值、同一顺序；`src/providers/` 只有 `anthropic.js` 一行 `@deprecated` 注释差异 +
    // `anthropic.d.ts` 消失（工厂不再导出，实现仍在）⇒ 下面九值断言一字未改。
    // 0.31.0 → 0.32.0（#499 升级片）**八度核**，按 0.32.0 现查（2026-11-13 本 worktree，两份
    // `npm pack` 解包逐字对比：`/tmp/ea31/package` vs `/tmp/ea32/package`）：
    // `diff -u` 对 `src/loop/termination.js` 两侧**仍无任何输出**（rc=0）；reason 字面值集合
    // `grep -oE … | sort -u` 两侧都是那十个值；`orchestrator.js` 的 typedef 取到的仍是同一组九值
    // 同一顺序（`portal/test/termination-contract.test.js` 在装着的 0.32.0 上把它跑绿）；
    // `src/providers/` 报四个文件（`payload.js` +74/-0 = #785 新增 `observeSentReasoningParams`，
    // `payload.d.ts` +45/-0，`openai.js` +25/-1 = 给响应挂 `sentRequestParams`，`openai.d.ts` +2/-5 =
    // 返回类型注记放宽），而 `timeout.js` / `errors.js` / `anthropic.js` `diff -q` **全部 rc=0**
    // ⇒ 本版 providers 面只有「实发参数观测」这一族加法，零 timeout / 零可重试码变更
    // ⇒ 下面九值断言一字未改（不放宽任何断言，§8.27 先例）。
    // 0.32.0 → 0.33.0（issue #530 / 工单 feat-261115-08）**九度核**，按 0.33.0 现查（261115 本
    // worktree，`npm pack` 解包逐字对比：`/tmp/ea32x/package` vs `/tmp/ea33x/package`，且装着的包
    // 与 0.33.0 发布包 `diff -rq src` 过滤 `.d.ts` 后无输出）：
    // `diff -u` 对 `src/loop/termination.js` 只剩三处实体（一行注释把 `checkpoint_failed` 标为已退役
    // + `fileWritesBlind` 加法 + `answerPendingTailToolUse` 多一个 `executedToolIds` 参数），**都不碰
    // reason**；reason 字面值集合两侧逐字相同；`orchestrator.js` 的 typedef 取到的仍是同一组九值
    // 同一顺序（`portal/test/termination-contract.test.js` 在装着的 0.33.0 上把它跑绿）；
    // `src/providers/` **整目录零变更**（`diff -rq` 无输出，比 0.32 那次更强）
    // ⇒ 下面九值断言一字未改（不放宽任何断言，§8.27 先例）。
    // ⚠ `RUN_RETRYABLE_ERROR_CODES` 里的 `checkpoint_failed` 在 0.33.0 已**不再产出**，但旧档案里
    // 已经写着这个码的 run 仍要判可重试 ⇒ 本单**值域不动**，只是注释说明了它为何留着。
    // 0.34.0 → 0.35.0（工单 **261204-06**）**十度核**，按**装着的** 0.35.0 现查（不是照抄旧注释）：
    // `node_modules/erix-agent/src/loop/orchestrator.js` 的 `termination` typedef 今天在 `:811`，
    // 取到的仍是**同一组九值、同一声明顺序**：`"end_turn"|"no_tool"|"stall"|"max_rounds_cap"|` 后接
    // `"judge_done"|"continuation_exhausted"|"final_guard_unverified"|"aborted"|"failed"`；
    // `src/loop/termination.js` 的 reason 字面值 `grep -oE … | sort -u` 取到的也是那九个；第十个值
    // `persistence_failed` 仍由 `fail()` 定（`orchestrator.js:1663-1667` 那个 `? "failed" :
    // "persistence_failed"` 定值三元仍在）⇒ **reason 值域零增删**，0.35 的新增全在**事件面**
    //（那 5 类 `LoopEvent`，见 `useEventStream.ts` 里 S1 那一段）⇒ 下面十值断言一字未改，
    // 本 tripwire 只做它该做的那一半：追版本号。
    // ⚠ 为什么必须**重核**而不是只改字面量：这个常量唯一的用途就是逼人重读一遍 reason 全集——
    // 只改字面量等于把 tripwire 拆了：它会一直绿，哪怕上游哪天多产一个 reason，前端就会拿**没有
    // 文案的 reason** 上屏（#236 那条「任何 reason 都不许裸英文上屏」的红线随之破）。
    expect(ENGINE_VERSION_FOR_TERMINATION_REASONS).toBe('0.40.0'); // 工单 feat-261226-10 / issue #1306：0.40.0 追号（已重核 reason 全集与 RETRYABLE_CODES；0.40.0 的改动全在**扩轮额度由 cap 派生**（上游 #1219：缺省 `maxExtensions = max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))`，缺省 cap `max(maxRounds, 256)`；nearLimit 不再提前终局）与**子 run 预算提示词**（上游 #1230）上，不在本族上：现验整目录 diff = 6 differ + 0 新增 + 0 删除（`loop/orchestrator.js`、`loop/termination.js`、`reflection/governor.{js,d.ts}`、`tools/delegation/tool.{js,d.ts}`），其中 `loop/termination.js` 的 diff 只有一处**纯加法**（`buildRunResult` 里 `...(ctx.extensionState === undefined ? {} : { extensionCount, maxExtensions })`）⇒ 两版 reason 字面值集合逐字相同；`orchestrator.d.ts` 与 `providers/errors.js`、`payload.js`、`timeout.js` 对 0.39.2 `diff -q` 均 rc=0（⇒ `RETRYABLE_CODES` 仍四码）；typedef 在装着的 0.40.0 上现取仍是同九值同序，`persistence_failed` 定值三元 / `signal?.aborted` / `operation` 透传三句均仍在；装着的 src 对 0.40.0 发布包 diff -rq 无输出）
    for (const legacy of LEGACY_TERMINATION_REASONS) expect(TERMINATION_REASON_SET.has(legacy)).toBe(false);
  });

  it('红色集合 = 既有三值 + #212 两值；正常 reason 绝不进红色集合', () => {
    expect([...RUN_FAIL_REASONS].sort()).toEqual([
      'aborted', 'failed', 'final_guard_unverified', 'max_rounds_cap', 'persistence_failed',
    ]);
    for (const r of RUN_FAIL_REASON_LIST) expect(TERMINATION_REASON_SET.has(r)).toBe(true);
    for (const r of ['end_turn', 'no_tool', 'judge_done']) expect(RUN_FAIL_REASONS.has(r)).toBe(false);
    expect(PERSISTENCE_TERMINATION_REASON).toBe('persistence_failed');
  });

  it('useEventStream 复用的是同一个 Set 实例（不存在第二份枚举字面量）', () => {
    expect(RUN_FAIL_REASONS_FROM_STREAM).toBe(RUN_FAIL_REASONS);
  });

  // issue #236：界面分级集合 = 红色集合减掉「用户主动停止」，且由后者**派生**（不手抄第二份）。
  it('界面刷红集合 = RUN_FAIL_REASONS − aborted；aborted 改判中性但仍留在功能面集合里', () => {
    expect([...RUN_TERMINATION_SYSERR_REASONS].sort()).toEqual([
      'failed', 'final_guard_unverified', 'max_rounds_cap', 'persistence_failed',
    ]);
    expect(USER_STOP_TERMINATION_REASON).toBe('aborted');
    // 派生关系（将来往 RUN_FAIL_REASONS 里加值，这里自动跟上）：逐项比对，不靠手写清单。
    const derived = [...RUN_FAIL_REASONS].filter((r) => r !== USER_STOP_TERMINATION_REASON).sort();
    expect([...RUN_TERMINATION_SYSERR_REASONS].sort()).toEqual(derived);
    // #236 只改**呈现**：`aborted` 必须仍在 RUN_FAIL_REASONS 里（#261B 重试面 / #306 补拉靠它）。
    expect(RUN_FAIL_REASONS.has(USER_STOP_TERMINATION_REASON)).toBe(true);
    expect(RUN_TERMINATION_SYSERR_REASONS.has(USER_STOP_TERMINATION_REASON)).toBe(false);
  });

  // 主 agent 补的覆盖缺口（验收时亲跑变异发现的）：上面那条**只比内容**——把派生实现换成
  // 手抄的四值枚举（`new Set(['failed','max_rounds_cap','persistence_failed','final_guard_unverified'])`）
  // 行为逐字相同，上面那条**依旧全绿**（实测），于是注释里承诺的「将来往红色集合加值这里自动跟上」
  // 在测试面上没人守。内容等价测不出「是不是派生的」，所以这里读源码做结构断言
  // （与项目里 `append-seq-ordering.test.js` / `system-prompt.test.js` 同一手法）。
  it('界面刷红集合在**源码层面**必须是派生实现（手抄一份等价枚举不算派生）', () => {
    // issue #349：源码文本走 vite `?raw` 导入（构建期读盘），不再用 `readFileSync`——
    // 既避开 jsdom 下 `node:fs` 被 externalize 的 `No such built-in module: node:`，
    // 也避开 `new URL(…, import.meta.url)` 在 vitest 下是 http: URL 的坑。
    // 读到的仍是同一份 `src/lib/terminationReasons.ts` 全文：常量改名/换写法时下面的 match 落空即红。
    const src = terminationReasonsSource;
    const def = src.match(/export const RUN_TERMINATION_SYSERR_REASONS[\s\S]*?\n\);/);
    // 用 throw 而不是 expect(...).not.toBeNull()：后者不是类型守卫，strict 下 `def[0]` 仍报
    // TS18047 possibly null（CI 步骤 ④ 实测拦下过）。throw 既收窄类型，也保留同样的失败文案。
    if (!def) throw new Error('常量定义必须能在源码里定位到（改名/换写法时本用例先红，提醒重新评估这条锁）');
    const definition = def[0];
    // 必须引用红色集合并减去「用户主动停止」那个常量，而不是写死字面量。
    expect(definition).toContain('RUN_FAIL_REASONS');
    expect(definition).toContain('USER_STOP_TERMINATION_REASON');
    // 反面：出现任何 reason 字面量就是手抄（包括那个将来会新增的值也不能预先写死）。
    expect(definition).not.toMatch(/['"](failed|aborted|max_rounds_cap|persistence_failed|final_guard_unverified)['"]/);
  });

  it('上游可重试码集含 timeout/rate_limited/server/disconnect/checkpoint_failed（runner 镜像同集）', () => {
    expect([...RUN_RETRYABLE_ERROR_CODES].sort()).toEqual([
      'checkpoint_failed', 'disconnect', 'rate_limited', 'server', 'timeout',
    ]);
  });
});

describe('reason 的双语文案（issue #212 → #236）', () => {
  const keys = RUN_END_LABEL_REASONS as readonly string[];

  it('zh-CN 与 en 的 runEndReason 键集 = RUN_END_LABEL_REASONS（除 end_turn 外每个 reason 都有标签），且都有非空文案', () => {
    const zh = zhCN.stream.event.runEndReason as Readonly<Record<string, string>>;
    const enMsg = en.stream.event.runEndReason as Readonly<Record<string, string>>;
    expect(Object.keys(zh).sort()).toEqual([...keys].sort());
    expect(Object.keys(enMsg).sort()).toEqual([...keys].sort());
    // 除 end_turn（走 runEndNormal）外，引擎 reason 全集里每个值都必须有标签（#236 的覆盖面）。
    for (const reason of TERMINATION_REASONS) {
      if (reason === 'end_turn') continue;
      expect(keys).toContain(reason);
    }
    for (const key of keys) {
      expect(zh[key].length).toBeGreaterThan(0);
      expect(enMsg[key].length).toBeGreaterThan(0);
      // en 必须是真英文（不能只写中文交差）；zh 必须真是中文
      expect(enMsg[key]).not.toMatch(CJK);
      expect(zh[key]).toMatch(CJK);
    }
    // #236 的验收面：`aborted` 必须是母语文案，不是裸英文枚举。
    expect(zh.aborted).toBe('已中止');
    expect(enMsg.aborted).not.toBe('aborted');
  });

  it('落盘细节模板双语都带 operation/phase/sideEffect 三个占位符（红色告警要能看见 phase）', () => {
    for (const tpl of [zhCN.stream.event.runEndPersistence, en.stream.event.runEndPersistence]) {
      expect(tpl).toContain('{operation}');
      expect(tpl).toContain('{phase}');
      expect(tpl).toContain('{sideEffect}');
    }
  });
});

// issue #802：上游裸 404（Go `http.NotFound` 默认正文 `404 page not found`）⇒ **路径打错了**，
// 不是「模型不存在」。这张读侧映射的判据必须 code + message **双条件**：引擎把所有 404 一律压成
// `not_found`（`erix-agent/src/providers/errors.js`），语义全在正文里——只按 code 判就会把
// 「模型/资源真的不存在」也误标成路径问题（那是把用户指向错误的排查方向，比裸 404 更糟）。
describe('run 错误文案映射 runErrorText（issue #802）', () => {
  const GATEWAY_404_KEY = 'stream.event.runErrorCode.llmEndpointNotFound';

  it('上游 Go 默认 404 ⇒ 翻成「路径错」那句人话（labelKey 命中，raw 保留引擎原话）', () => {
    const err = { code: 'not_found', message: '404 page not found\n' };
    expect(isGatewayMuxNotFound(err)).toBe(true);
    expect(runErrorText(err)).toEqual({ labelKey: GATEWAY_404_KEY, raw: '404 page not found\n' });
    // 双语都得有这条文案（localeParity 只比键集，这里锁住「真是人话、真是双语」）。
    const zh = (zhCN.stream.event.runErrorCode as Record<string, string>).llmEndpointNotFound;
    const enMsg = (en.stream.event.runErrorCode as Record<string, string>).llmEndpointNotFound;
    expect(zh).toMatch(CJK);
    expect(zh).toContain('base_url');
    expect(enMsg.length).toBeGreaterThan(0);
    expect(enMsg).not.toMatch(CJK);
    expect(enMsg).toContain('base_url');
  });

  it('真 404（模型/资源不存在）不许被误标成路径问题：labelKey 仍是 null，原话照出', () => {
    const err = { code: 'not_found', message: 'model xyz not found' };
    expect(isGatewayMuxNotFound(err)).toBe(false);
    expect(runErrorText(err)).toEqual({ labelKey: null, raw: 'model xyz not found' });
    // 反向：正文是那个裸串但 code 不是 not_found（网关自己回了 404 -body）⇒ 同样不误标。
    expect(isGatewayMuxNotFound({ code: 'server', message: '404 page not found' })).toBe(false);
  });

  it('既有映射不被破坏：summarizer_failed 仍走 summarizerFailed', () => {
    expect(runErrorText({ code: 'summarizer_failed', message: 'boom' }))
      .toEqual({ labelKey: 'stream.event.runErrorCode.summarizerFailed', raw: 'boom' });
  });

  it('未登记的码 ⇒ labelKey null + raw 原样（不编翻译）；message 非字符串 ⇒ raw 空串', () => {
    expect(runErrorText({ code: 'unknown', message: 'weird' })).toEqual({ labelKey: null, raw: 'weird' });
    expect(runErrorText({ code: 'not_found' })).toEqual({ labelKey: null, raw: '' });
    expect(runErrorText({ code: 'not_found', message: 42 })).toEqual({ labelKey: null, raw: '' });
    // 空 code 不许撞进映射表
    expect(runErrorText({ code: '', message: 'x' })).toEqual({ labelKey: null, raw: 'x' });
  });
});
