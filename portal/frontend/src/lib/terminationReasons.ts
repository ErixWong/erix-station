// issue #212：引擎 termination reason / run 错误码的**单一真相常量**（防漂移锚点）。
//
// 为什么落点在「前端 src/lib 内的 .ts」（决策记录，主 agent 已定稿）：
//   1. 唯一在**运行时**需要它的消费方是前端——`RUN_FAIL_REASONS` 决定 run_end 走红色告警还是
//      灰色中性分隔条（useEventStream.ts 的 run_end 分支）。常量放在前端，红色集合就能由
//      全集**派生**（见文件末尾的子集推导），不再手抄第二份枚举。
//   2. 后端测试能直接吃这个 .ts：Node 22 自带 TypeScript 类型剥离，`portal/test/*.test.js`
//      里 `import ... from '../frontend/src/lib/terminationReasons.ts'` 直接可跑（本机
//      v22.23.2 实测通过），不需要构建步骤、不新增 devDependency。反向（TS 引 .js/.mjs）
//      要开 allowJs 或补 .d.ts，成本更高。
//   3. 镜像构建上下文互不可见：`portal/Dockerfile` 的 frontend-builder 阶段只
//      `COPY portal/frontend/ ./`，`runner/Dockerfile` 只 COPY runner/*。放在
//      `portal/frontend/` 之外的物理文件，前端产物在镜像里根本 import 不到
//      （放 docs/*.json 会让前端镜像构建挂）。→ 前端目录内的 TS 是唯一「前端运行时 +
//      前端 vitest + 后端 node --test」三端都能消费的落点。
//   ⚠️ 约束：本文件只允许 **erasable** 的 TS 语法（无 enum / namespace / 构造器参数属性），
//      且不得 import 任何运行时依赖——否则 `node --test` 直读会挂。由
//      `portal/test/termination-contract.test.js` 的「零 import」断言钉住。
//
// 真值来源（引擎 0.22.0，逐值定位；0.18.0 → 0.19.0 → 0.20.0 → 0.22.0 四次复核：reason 全集**一字未变**）：
//   * JSDoc 9 值：`erix-agent/src/loop/orchestrator.js:655-656`（runToolLoop 返回值 typedef；**按 0.29.0 现查**。
//     0.18.0 时这块写在一行、位于 :511，0.19.0 起改成多行块，0.26.0 在 :490-491 ⇒ 防漂移测试的取值正则已同步）；
//   * 未写进 JSDoc 但会实际产出：`persistence_failed`（`orchestrator.js:1077-1081`，fail() 里
//     「**transcript 账本 / run-state 写失败**」时定值 —— run snapshot 已于 2026-11-17 随 #640 退役、
//     不再是成因；并把 operation/phase/sideEffect 挂在 termination 上，
//     `orchestrator.js:1091` + `src/loop/termination.js:74` annotateTermination）；
//   * 0.20.0 另有一处**只影响可达性**的变更（guide §4，上游 #282）：终局裁决处 `aborted` 压过
//     `judge_done` / `final_guard_*` ⇒ 集合不变，但这三值在「用户点过停止」的 run 上不再可达。
//     我们按 reason 透传分流（`runner/lib/termination.js` 只兜 `failed`⇒`aborted` 的竞态），
//     无需改动，前端红色集合也不变。
//   * 0.20.0 → 0.22.0（#333）复核：`diff -q` 对 0.20.0（`npm pack` 解包）与 0.22.0 的
//     `src/providers/payload.js` / `src/providers/timeout.js` / `src/providers/errors.js` **逐字节相同**，
//     对 0.22.0 的 `src/loop/orchestrator.js` 跑防漂移正则取到的仍是同一组九值，且 `? "failed" :
//     "persistence_failed"`、`const reason = signal?.aborted`、`operation: persistenceFailure.operation`
//     三处形状断言仍然命中 ⇒ **只追版本号，不放宽任何断言**（§8.27 先例）。
//   * 0.22.0 → 0.23.0（#337 升级片）复核：`diff -q` 对 0.22.0（`npm pack` 解包）与 0.23.0 的
//     `src/loop/termination.js` **逐字节相同**（`diff` 无输出），对 0.23.0 的 `src/loop/orchestrator.js`
//     跑防漂移正则取到的仍是同一组九值（`end_turn` / `no_tool` / `stall` / `max_rounds_cap` / `judge_done` /
//     `continuation_exhausted` / `final_guard_unverified` / `aborted` / `failed`，顺序一字未变，只是 typedef
//     所在行号因上方新增注释下移一行），且 `? "failed" : "persistence_failed"`、`const reason = signal?.aborted`、
//     `operation: persistenceFailure.operation` 三处形状断言仍然命中；0.23.0 的 `src/` 变更面（投影 / orchestrator /
//     resume-manager / store 三个文件 / file-tools）**完全不碰 termination 语义** ⇒ **只追版本号，不放宽任何断言**。
//   * 0.26.0 → 0.29.0（#438 升级片；**0.27.0 从未发布**，本站 0.26.0 一跳上 0.29.0）五度核，按 0.29.0 现查：
//     ① `src/loop/termination.js` 里 reason 字面值集合用
//        `grep -oE '"(aborted|end_turn|failed|judge_done|max_rounds_cap|no_tool|stall|timeout|continuation_exhausted|final_guard_unverified)"' | sort -u`
//        对 0.26.0 与 0.29.0 **两侧结果逐字相同**（十值全在、无新增无改名）；该文件的 diff 只含注释 + 强制收尾判据
//        下沉（erix-agent #475：白名单 `["max_rounds_cap","stall","continuation_exhausted","judge_done"]` 改成
//        `FORCED_FINAL_TRUNCATED_REASONS` + 「终稿正文是否为空」）与续接 finalize 钩子（#598）——**都不改值域**。
//     ② `src/loop/orchestrator.js` 的 typedef 现在在 `:655-656`（0.29.0 现查；0.26.0 是 `:490-491`），仍是同一组九值、
//        同一声明顺序；`? "failed" : "persistence_failed"` / `const reason = signal?.aborted` /
//        `operation: persistenceFailure.operation` 三处形状断言仍然命中。
//     ③ `diff -rq <0.26.0>/src/providers <0.29.0>/src/providers` **无输出** ⇒ provider 层可重试码面零差异。
//     ⇒ **只追版本号，不放宽任何断言**（§8.27 / §8.65 先例）。
//   * 0.29.0 → 0.30.0（#442 升级片）六度核，按 0.30.0 现查：
//     ① `src/loop/termination.js` 的 reason 字面值集合用
//        `grep -oE '"(aborted|end_turn|failed|judge_done|max_rounds_cap|no_tool|stall|timeout|continuation_exhausted|final_guard_unverified)"' | sort -u`
//        对 0.29.0 与 0.30.0 **两侧结果逐字相同**（十值全在、无新增无改名）；该文件的 diff 只含
//        #435 交付物失败条目的注释 + `guardVerdict` / `finalTextFallback` / `deliverablesFailures`
//        这些**附加字段**（都不是新 reason，见升级指南 §4「终止、验证与退出码语义」一节）。
//     ② `src/loop/orchestrator.js` 的 typedef 仍是同一组九值、同一声明顺序；
//        `? "failed" : "persistence_failed"` / `const reason = signal?.aborted` /
//        `operation: persistenceFailure.operation` 三处形状断言仍然命中。
//     ③ `diff -rq <0.29.0>/src/providers <0.30.0>/src/providers` 只有 `anthropic.js` + `anthropic.d.ts`
//        不同，且两处**都只是 `@deprecated` 注释**（工厂本体没删）；`payload.js` / `timeout.js` /
//        `errors.js` / `openai.js` 逐字节相同 ⇒ provider 层可重试码面零差异。
//     ⇒ **只追版本号，不放宽任何断言**（§8.27 / §8.65 先例）。
//   * 0.30.0 → 0.31.0（#447 升级片）七度核，按 0.31.0 现查（0.30.0 / 0.31.0 两份 `npm pack` 解包逐字对比）：
//     ① `src/loop/termination.js` 用 `diff -u` 对 0.30.0 与 0.31.0 **无任何输出**（逐字节相同）；
//        另用 `grep -oE '…|sort -u'` 取 reason 字面值，两侧都是同十个值
//        （`aborted` / `continuation_exhausted` / `end_turn` / `failed` / `final_guard_unverified` /
//        `judge_done` / `max_rounds_cap` / `no_tool` / `stall` / `timeout`）⇒ 值域零变化。
//     ② `src/loop/orchestrator.js` 的 typedef 两侧都是同一组九值、同一声明顺序
//        （`end_turn,no_tool,stall,max_rounds_cap,judge_done,continuation_exhausted,final_guard_unverified,aborted,failed`）；
//        `? "failed" : "persistence_failed"` / `const reason = signal?.aborted` /
//        `operation: persistenceFailure.operation` 三处形状断言仍然命中。
//     ③ `diff -rq <0.30.0>/src/providers <0.31.0>/src/providers` 只有 `anthropic.js` 不同 +
//        `anthropic.d.ts` 消失；`anthropic.js` 的 diff 只有一行 `@deprecated … removed in 0.30 → in 0.31`
//        的注释（工厂实现仍在，只是不再导出）；`errors.js` 的 `RETRYABLE_CODES` 两侧仍是
//        `timeout` / `rate_limited` / `server` / `disconnect` ⇒ provider 层可重试码面零差异。
//     ⇒ **只追版本号，不放宽任何断言**（§8.27 / §8.65 先例）。
//   * 0.31.0 → 0.32.0（#499 升级片）**八度核**，按 0.32.0 现查（2026-11-13 本 worktree，两份包都是
//     `npm pack` 解包：`/tmp/ea31/package`（0.31.0）与 `/tmp/ea32/package`（0.32.0，其 tarball
//     `sha256sum` = `d246604b7b31d01bd9ee54e9fa94a13f144d19396333a78ab109dd60a7f92bf2`））：
//     ① `diff -u /tmp/ea31/package/src/loop/termination.js /tmp/ea32/package/src/loop/termination.js`
//        **无任何输出**（rc=0，逐字节相同）⇒ 值域零变化；另用
//        `grep -oE '"(aborted|end_turn|failed|judge_done|max_rounds_cap|no_tool|stall|timeout|continuation_exhausted|final_guard_unverified)"' | sort -u`
//        在两份包上各取一次，两侧都是同十个值（`aborted` / `continuation_exhausted` / `end_turn` /
//        `failed` / `final_guard_unverified` / `judge_done` / `max_rounds_cap` / `no_tool` / `stall` / `timeout`）。
//        ⚠ 上游 #811 删的是 `round_not_safe_integer` 这个**错误码**（不是 reason）；除本行注释外，本站
//        `grep -rn` 在 portal / runner / docs 的可执行代码里 **0 命中** ⇒ 无代码要删，也没有列/表要删。
//     ② `src/loop/orchestrator.js` 的 typedef 两侧都是同一组九值、同一声明顺序
//        （`end_turn,no_tool,stall,max_rounds_cap,judge_done,continuation_exhausted,final_guard_unverified,aborted,failed`）；
//        `? "failed" : "persistence_failed"` / `const reason = signal?.aborted` /
//        `operation: persistenceFailure.operation` 三处形状断言仍然命中（由
//        `portal/test/termination-contract.test.js` 的「引擎源码交叉核对」在**装着的 0.32.0** 上跑绿）。
//     ③ `diff -rq <0.31>/src/providers <0.32>/src/providers` 报四个文件（`openai.js`/`openai.d.ts`/
//        `payload.js`/`payload.d.ts`），但**没有一处碰 timeout / 可重试码**：新增的是 #785 的实发值观测
//        `observeSentReasoningParams` → `sentRequestParams`（`payload.js` +74/-0），`errors.js` 的
//        `RETRYABLE_CODES` 仍只有 `timeout` / `rate_limited` / `server` / `disconnect`（`diff -q` rc=0），
//        `timeout.js` 与 `anthropic.js` 也逐字节相同 ⇒ provider 层可重试码面零差异。
//     ⇒ **只追版本号，不放宽任何断言**（§8.27 / §8.65 先例）。
//   * 0.32.0 → 0.33.0（issue #530 / 工单 feat-261115-08）**九度核**，按 0.33.0 现查（261115 本
//     worktree，两份包都是 `npm pack` 解包：`/tmp/ea32x/package`（0.32.0）与 `/tmp/ea33x/package`
//     （0.33.0）；先确认本站**装着的**那一份就是 registry 上那一页：
//     `diff -rq <装着的>/src /tmp/ea33x/package/src` 过滤 `.d.ts` 后**无输出**）：
//     ① `diff -u <0.32>/src/loop/termination.js <0.33>/src/loop/termination.js` 只有三处实体：
//        一行**注释**把 `checkpoint_failed` 从错误码例子里拿掉并明写「已退役」、新增
//        `isFileWritesBlind()` 与 `payload.fileWritesBlind`（additive，不碰 reason）、
//        `answerPendingTailToolUse` 多传一个 `executedToolIds` 参数 ⇒ **三处都不碰 reason**，
//        值域零变化；另用
//        `grep -oE '"(aborted|end_turn|failed|…)"' | sort -u` 在两份包上各取一次，两侧**逐字相同**
//        （九个值：`aborted` / `continuation_exhausted` / `end_turn` / `failed` /
//        `final_guard_unverified` / `judge_done` / `max_rounds_cap` / `no_tool` / `stall`；
//        `persistence_failed` 不在本文件，它定在 `orchestrator.js` 的 `fail()`）。
//     ② `src/loop/orchestrator.js` 的 typedef 在**装着的 0.33.0** 上取到的仍是同一组九值、同一顺序
//        （`end_turn,no_tool,stall,max_rounds_cap,judge_done,continuation_exhausted,final_guard_unverified,aborted,failed`）；
//        `? "failed" : "persistence_failed"` / `const reason = signal?.aborted` /
//        `operation: persistenceFailure.operation` 三处形状断言**仍然命中**（由
//        `portal/test/termination-contract.test.js` 的「引擎源码交叉核对」在装着的 0.33.0 上跑绿）。
//     ③ `diff -rq <0.32>/src/providers <0.33>/src/providers` **整目录无输出**（比 0.32 那次更强：
//        0.32 只做到 `timeout.js`/`errors.js`/`anthropic.js` 三个文件逐字节相同，0.33 是整个
//        providers 目录零变更）⇒ `errors.js` 的 `RETRYABLE_CODES` 仍是 `timeout` /
//        `rate_limited` / `server` / `disconnect`，provider 层可重试码面零差异。
//     ⚠ `checkpoint_failed` 从 0.33.0 起**不再产出**（引擎注释已明写），但它是**旧档案里已存在的
//     历史错误码** ⇒ `RUN_RETRYABLE_ERROR_CODES` 里那一项**保留不动**（删了会把旧 run 的重试判定改
//     语义）。本单只改注释，**值域一项不动**（`runner/lib/termination.js` 的镜像常量同步不动）。
//     ⇒ **只追版本号，不放宽任何断言**（§8.27 / §8.65 先例）。
//   * `reflection_stop` 已不是引擎取值（旧文档残留），只可能出现在历史数据行里，故**不在**本集合。
//   * **0.34.0 → 0.35.0**（工单 261204-01 S1，本 worktree 现跑；对照面 = 上游 0.34.0 与 0.35.0 两个包
//     各自 `npm pack` 解包后逐字节对拍）：
//     ① `src/loop/orchestrator.d.ts` 里 `termination:{ reason: … }` 那一行两版 `cmp` **逐字节相同**
//        （`end_turn` / `no_tool` / `stall` / `max_rounds_cap` / `judge_done` /
//        `continuation_exhausted` / `final_guard_unverified` / `aborted` / `failed`，9 值一字未动）；
//     ② `diff -u src/loop/termination.js` 只有两个语义点：#926（本模块不再 import `markStablePrefix`，
//        Anthropic 缓存断点随协议适配器退役）与 #1029（「被文本化的工具调用」不算终稿 +
//        强制收尾指令补一句）⇒ 两者都不动 reason 全集；
//     ③ `src/providers/errors.js` 新增的是 #930 的上下文超窗指纹，`RETRYABLE_CODES` 两版逐字相同
//        （`timeout` / `rate_limited` / `server` / `disconnect`）。
//     ⇒ 同样**只追版本号，不放宽任何断言**（§8.27 / §8.65 先例），下面那个常量是本站这一族的 tripwire。

//   * **0.35.0 → 0.36.0**（工单 261204-07 / S7，本 worktree 现跑）：0.36.0 为**纯加法版**（上游只动
//     `compact/fold-llm.js` 与 `compact/provider-summarizer.js`，只给终局 `summarizer_failed` 的
//     `error.details` 加**可选预算事实**）。本 worktree 现验：`src/loop/orchestrator.d.ts` 里
//     `termination.reason` 联合仍是那 9 值一字未动（`end_turn`/`no_tool`/`stall`/`max_rounds_cap`/
//     `judge_done`/`continuation_exhausted`/`final_guard_unverified`/`aborted`/`failed`），
//     `persistence_failed` 仍是抛错路径上的 termination.reason，`src/providers/errors.js` 的
//     `RETRYABLE_CODES` 仍 = `timeout`/`rate_limited`/`server`/`disconnect` ⇒ 本族零变化。
//     ⇒ **0.36.0 复核：本版只动 `compact/` 两件，reason 全集与 `RETRYABLE_CODES` 未变**；
//     同样**只追版本号、不放宽任何断言**。
//   · 0.36.0 → **0.38.0**（工单 feat-261214-16）抬号时的复核现场（对照面 = `npm pack` 解包的
//     `/tmp/ea36/package` 与 `/tmp/ea38/package`，两份都是 npm 发布包，不是工作树）：
//     ① `diff -u <0.36>/src/loop/termination.js <0.38>/src/loop/termination.js` = **纯追加**两处
//        （`DETAIL_KEYS_FOR_RUN_STATE` 白名单 + `failureFactsForRunState()`，0.37 的 #1081 落盘事实），
//        既有行一行未改 ⇒ reason 值域零变化；
//     ② 两份包各自取 `src/loop/termination.js` 的 reason 字面值（`grep -oE '"(aborted|end_turn|…)"' | sort -u`）
//        两侧**逐字相同**（九个值）；0.38 的 typedef 仍是同一组九值、同一声明顺序；
//     ③ `diff -q <0.36>/src/providers/errors.js <0.38>/src/providers/errors.js` **rc=0**（逐字节相同）
//        ⇒ `RETRYABLE_CODES` 仍是 `timeout` / `rate_limited` / `server` / `disconnect`。
//     ⇒ 本族零变化，**只追版本号、不放宽任何断言**。
//   · 0.38.0 → **0.38.1**（工单 chore-261214-34）抬号时的复核现场（本 worktree 现跑；对照面 =
//     `npm pack` 解包的 `/tmp/ea380/package`（0.38.0 发布包）与**装着的** `node_modules/erix-agent`（0.38.1））：
//     ① 在**装着的 0.38.1** 上取 `src/loop/termination.js` 的 reason 字面值
//        （`grep -oE '"(aborted|end_turn|failed|judge_done|max_rounds_cap|no_tool|stall|continuation_exhausted|final_guard_unverified)"' … | sort -u`）
//        = **仍是那九个值、一字未动**（`aborted` / `continuation_exhausted` / `end_turn` / `failed` /
//        `final_guard_unverified` / `judge_done` / `max_rounds_cap` / `no_tool` / `stall`）；
//        `src/loop/orchestrator.d.ts` 里 `reason:` 联合仍是同一组九值、同一声明顺序，
//        `persistence_failed` 仍在 `orchestrator.js`（第 391 行与第 1702 行 `? "failed" : "persistence_failed"`）；
//     ② `src/providers/errors.js` 首行 `RETRYABLE_CODES` **仍是四码** `timeout` / `rate_limited` /
//        `server` / `disconnect`，且 `diff -rq /tmp/ea380/package/src/providers <装着的 0.38.1>/src/providers`
//        **rc=0、整目录无输出** ⇒ provider 层（含超时相与可重试码面）逐字节零差异；
//     ③ `diff -rq /tmp/ea380/package/src <装着的 0.38.1>/src` 只点到四个文件
//        （`loop/judge-runner.js` / `loop/orchestrator.js` / `reflection/judge.js` / `reflection/judge.d.ts`）
//        —— 全是 judge 自由文本输出语言那一项行为变化，与 reason 值域 / 可重试码无关。
//     ⇒ 本族零变化，同样**只追版本号、不放宽任何断言**。
//   · 0.38.1 → **0.38.2**（工单 261215-01）抬号时的复核现场（本 worktree 现跑；对照面 = `npm pack`
//     解包的 `/tmp/ea381/package`（0.38.1 发布包）与**装着的** `node_modules/erix-agent`（0.38.2））：
//     ① 在**装着的 0.38.2** 上取 `src/loop/termination.js` 的 reason 字面值
//        （同②那条 `grep -oE '"(aborted|end_turn|failed|judge_done|max_rounds_cap|no_tool|stall|continuation_exhausted|final_guard_unverified)"' … | sort -u`）
//        = **仍是那九个值、一字未动**；`src/loop/orchestrator.d.ts` 里 `reason:` 联合（JSDoc 在 `:355`、
//        TS typedef 在 `:610`）仍是同一组九值、同一声明顺序，`persistence_failed` 仍在 `orchestrator.js`
//        （第 397 行白名单与第 1711 行 `? "failed" : "persistence_failed"` 定值三元；行号相对 0.38.1 因上方
//        新增注释下移 6/9 行，**值与形状一字未变**）；
//     ② `src/providers/errors.js` 首行 `RETRYABLE_CODES` **仍是四码** `timeout` / `rate_limited` /
//        `server` / `disconnect`，且 `diff -rq /tmp/ea381/package/src/providers <装着的 0.38.2>/src/providers`
//        **rc=0、整目录无输出**，`diff -q` 单点 `errors.js` 亦 rc=0 ⇒ provider 层逐字节零差异；
//     ③ `diff -rq /tmp/ea381/package/src <装着的 0.38.2>/src` 点到 15 个文件 differ + 2 个新增
//        （`loop/control-text.{js,d.ts}`）—— 0.38.2 是**加法版**：新增 `run.reflection.judgePrompt` /
//        `folding.context.summarizerPrompt` 两组提示词旋钮与 `run.controlTextLanguage`，并把引擎注入的
//        控制文案改为跟随任务简报语言，外加 `reflection/l0.js` 同时剥离中/英预算提示后缀的修复；
//        这些都不在 reason 值域 / 可重试码面上。
//     ⇒ 本族零变化，同样**只追版本号、不放宽任何断言**。
//   · 0.38.2 → **0.38.3**（工单 chore-261215-06 / issue #1190）抬号时的复核现场（本 worktree 现跑；
//     对照面 = `npm pack` 解包的 `/tmp/ea-diff/382/package`（0.38.2 发布包）与**装着的**
//     `node_modules/erix-agent`（0.38.3））：
//     ① 在**装着的 0.38.3** 上取 `src/loop/termination.js` 的 reason 字面值（同②那条 grep）
//        = **仍是那九个值、一字未动**；`src/loop/orchestrator.d.ts` 里 `reason:` 联合（JSDoc 在 `:336`、
//        TS typedef 在 `:591`）仍是同一组九值、同一声明顺序；`persistence_failed` 的定值三元仍在
//        `orchestrator.js:1516-1520`（`? "failed" : "persistence_failed"`），而 `makePersistenceFailure`
//        本次随 0.38.3 的纯函数抽取搬到了新文件 `src/loop/run-error-helpers.js:47`（`"persistence_failed"`
//        在 `:49`）——**值与形状一字未变**，只是住址变了（同版还新抽了 `compact/fold-range.js` 与
//        `loop/governor-history.js`）；
//     ② `src/providers/errors.js` 首行 `RETRYABLE_CODES` **仍是四码** `timeout` / `rate_limited` /
//        `server` / `disconnect`，且 `diff -rq /tmp/ea-diff/382/package/src/providers <装着的 0.38.3>/src/providers`
//        **rc=0、整目录无输出** ⇒ provider 层逐字节零差异；
//     ③ `diff -rq /tmp/ea-diff/382/package/src <装着的 0.38.3>/src` 点到 6 个文件 differ + 4 个新增
//        （`compact/fold-range.js`、`loop/governor-history.{js,d.ts}`、`loop/run-error-helpers.{js,d.ts}`）
//        —— 0.38.3 全是**折叠摘要器**那一侧（输入字节上限与分块整折死线按窗口/块数派生 + 注定跑不完
//        提前收手 `details.failFast`），这些都不在 reason 值域 / 可重试码面上。
//     ⇒ 本族零变化，同样**只追版本号、不放宽任何断言**。
//   · 0.38.3 → **0.38.4**（工单 chore-261218-01 / issue #1200）抬号时的复核现场（本 worktree 现跑；
//     对照面 = `npm pack` 解包的 `/tmp/ea-diff-0.38.4/ea383`（0.38.3 发布包）与**装着的**
//     `node_modules/erix-agent`（0.38.4），并先证明装着的那一份就是 registry 上那一页：
//     `diff -rq /tmp/ea-diff-0.38.4/ea384/src <装着的 0.38.4>/src` **无输出**，那份 0.38.4 tarball 的
//     `dist.shasum` = `f6631149060287801675c9cb74d58e68ebd4834e`）：
//     ① `src/loop/termination.js` 对两版 `diff -q` **rc=0（逐字节相同）**，reason 字面值集合（同②那条
//        grep）两版**逐字相同**（十值全在）；`src/loop/orchestrator.d.ts` 对两版 `diff -q` **同样 rc=0**
//        ⇒ `reason:` 联合仍在 JSDoc `:336` / TS typedef `:591`、同九值同序；`persistence_failed` 的定值
//        三元现读在 `orchestrator.js:1528-1532`（`const reason = signal?.aborted` 在 `:1528`、
//        `: "persistence_failed";` 在 `:1532`），比 0.38.3 记录的 `:1516-1520` **整段下移 12 行**——
//        因为本版 `orchestrator.js` 的 diff 是 **+12 / −0 且全是文件头那 12 行「分区目录」注释**
//        （上游 #1147 的符号锚点，零逻辑改动）；`operation: persistenceFailure.operation` 在 `:1542`，
//        `makePersistenceFailure` 仍在 `src/loop/run-error-helpers.js:47`（定值字面量 `"persistence_failed"`
//        在 `:49`；该文件 `diff -q` rc=0）
//        ——**值、形状、文件住址一字未变，只是被注释顶下去 12 行**；
//     ② `src/providers/errors.js` 首行 `RETRYABLE_CODES` **仍是四码** `timeout` / `rate_limited` /
//        `server` / `disconnect`（该文件 `diff -q` rc=0），且 `diff -rq /tmp/ea-diff-0.38.4/ea383/src/providers <装着的 0.38.4>/src/providers`
//        **rc=0、整目录无输出** ⇒ provider 层逐字节零差异；
//     ③ `diff -rq /tmp/ea-diff-0.38.4/ea383/src <装着的 0.38.4>/src` 点到 **9 个文件 differ + 0 个新增**
//        （`compact/fold-llm.js`、`compact/provider-summarizer.js`、`compact/rolling-fold.{js,d.ts}`、
//        `loop/orchestrator.js`、`loop/recall-runner.js`、`tools/recall.{js,d.ts}`、`tools/recall-ask.js`）
//        —— 0.38.4 全是**滚动折叠分片**与**回忆检索**那一侧（超块上界的 `tool_result` 按块切成只喂摘要器
//        的片、切不动才 fail-closed 并补报 `details.reason` / `details.items[]`；`recall_read` / `recall_ask`
//        能搜 `tool_result` 正文与 `tool_use` 入参、`collectRoundMessagesInRange` 行新增 `unitRanges`），
//        唯一「缺省变了」的 `erix_run` `async` 落在 `examples/pi-extension/`（**不在 `src/`**，且库入口
//        `runToolLoop` / `runErixRun` 未动）；这些都不在 reason 值域 / 可重试码面上。
//     ⇒ 本族零变化，同样**只追版本号、不放宽任何断言**。
//   · 0.38.4 → **0.39.0**（工单 chore-261221-01 / issue #1202）抬号时的复核现场（本 worktree 现跑；
//     对照面 = 已解包的两版发布包 `/tmp/ea-diff-0.39.0/ea384`（0.38.4）与 `/tmp/ea-diff-0.39.0/ea390`
//     （0.39.0），并先验装着的 `node_modules/erix-agent/src` 对 ea390 的 `diff -rq` **无输出**
//     （runner 那份同样）；0.39.0 tarball 的 `shasum` = `7d9af3a59c5ec071401290eedbc505cd0dff6205`）：
//     ① `src/loop/termination.js` 与 `src/providers/errors.js` 两版 `diff -q` **均 rc=0（逐字节相同）**
//        ⇒ reason 字面值集合（同②那条 grep）两版**逐字相同**（`persistence_failed` 之外的九值全在）；
//        `src/providers/payload.js` / `timeout.js` 同样 rc=0；
//     ② `persistence_failed` 这第十个值仍由 `orchestrator.js:1589-1593` 的定值三元产出
//        （`const reason = signal?.aborted` 在 `:1589`、`? "failed" : "persistence_failed"` 在
//        `:1592-1593`，比 0.38.4 记录的 `:1528-1532` **整段下移 61 行**）；`makePersistenceFailure` 仍在
//        `src/loop/run-error-helpers.js:47`（定值字面量 `"persistence_failed"` 在 `:49`，该文件 `diff -q`
//        rc=0）——**值、形状、文件住址一字未变**；
//     ③ `src/loop/orchestrator.d.ts` 本版**有 differ**（新增事件面等），但 `reason:` 联合那条 JSDoc
//        （0.39.0 在 `:342`）与 TS typedef（在 `:597`）仍是**同九值同序**（对 0.38.4 的 `:336` / `:591`
//        整体下移 6 行，内容逐字不变）；`src/providers/errors.js` 首行 `RETRYABLE_CODES` **仍四码**
//        `timeout` / `rate_limited` / `server` / `disconnect`；
//     ④ `diff -rq /tmp/ea-diff-0.39.0/ea384/src /tmp/ea-diff-0.39.0/ea390/src` = **49 differ + 6 新增 +
//        3 删除**（新增 `board-budget.{js,d.ts}`、`loop/option-names.{js,d.ts}`、`loop/tool-surface.{js,d.ts}`；
//        删除 `compact/fold-fidelity.{js,d.ts}`、`tools/providers.js`）—— 0.39.0 的改动全在**折叠/摘要/
//        历史块渲染与事件面**（`compact/*`、`store/*`、`loop/event-tiers.js` 新增事实档事件
//        `max_tokens_tool_use_dropped`、`RUN_TOOL_LOOP_OPTION_NAMES` 下沉到 `loop/option-names.js`），
//        都不在 reason 值域 / 可重试码面上。
//     ⇒ 本族零变化，同样**只追版本号、不放宽任何断言**。
//   · 0.39.0 → **0.39.1**（工单 chore-261225-03 / issue #1255）抬号时的复核现场（本 worktree 现跑；
//     对照面 = 已解包的两版发布包 `/tmp/ea-diff-0.39.1/ea390`（0.39.0）与 `/tmp/ea-diff-0.39.1/ea391`
//     （0.39.1），并先验装着的 `node_modules/erix-agent/src` 对 ea391 的 `diff -rq` **无输出**
//     （runner 那份同样）；0.39.1 tarball 的 `shasum` = `6cba8721b4299675b482c44ead8e412e2766e01c`）：
//     ① `src/loop/termination.js` 与 `src/providers/errors.js` 两版 `diff -q` **均 rc=0（逐字节相同）**
//        ⇒ reason 字面值集合（同②那条 grep）两版**逐字相同**（`persistence_failed` 之外的九值全在）；
//        `src/providers/payload.js` / `timeout.js` 同样 rc=0；
//     ② `persistence_failed` 这第十个值仍由 `orchestrator.js:1589-1593` 的定值三元产出
//        （`const reason = signal?.aborted` 在 `:1589`、`? "failed" : "persistence_failed"` 在
//        `:1592-1593`，行号与 0.39.0 记录**逐行相同**，本版该文件 diff 只在 `:2085` 与 `:3291` 附近
//        加 `recallTools`）；`makePersistenceFailure` 仍在 `src/loop/run-error-helpers.js:47`（定值字面量
//        `"persistence_failed"` 在 `:49`，该文件 `diff -q` rc=0）——**值、形状、文件住址一字未变**；
//     ③ `src/loop/orchestrator.d.ts` 本版**rc=0（无 differ）**，`reason:` 联合仍在 JSDoc `:342` 与
//        TS typedef `:597`，**同九值同序**；`src/providers/errors.js` 首行 `RETRYABLE_CODES` **仍四码**
//        `timeout` / `rate_limited` / `server` / `disconnect`；
//     ④ `diff -rq /tmp/ea-diff-0.39.1/ea390/src /tmp/ea-diff-0.39.1/ea391/src` = **9 differ + 0 新增 +
//        0 删除**（`loop/orchestrator.js`、`loop/provider-runner.js`、`loop/recall-runner.{js,d.ts}`、
//        `loop/tool-result-ttl.{js,d.ts}`、`loop/tool-surface.{js,d.ts}`、`tools/recall-ask.js`）——
//        0.39.1 的改动全在**回忆工具的提示词与工具面证据**（上游 #1205：TTL 折叠占位符与 `recall_ask`
//        的 `nextStep` 只在 `recall_read` 真在工具面上时才提到它；工具上下文新增 additive 键
//        `recallTools`），都不在 reason 值域 / 可重试码面上。
//     ⇒ 本族零变化，同样**只追版本号、不放宽任何断言**。
//   · 0.39.1 → **0.39.2**（工单 chore-261225-04 / issue #1259）抬号时的复核现场（本 worktree 现跑；
//     对照面 = 已解包的两版发布包 `/tmp/ea-diff-0.39.2/ea391`（0.39.1）与 `/tmp/ea-diff-0.39.2/ea392`
//     （0.39.2），并先验装着的 `node_modules/erix-agent/src` 对 ea392 的 `diff -rq` **无输出**
//     （runner 那份同样）；0.39.2 tarball 的 `shasum` = `c1a2b517b814bad30d516303671bf6cfb1ecb39e`）：
//     ① `src/loop/termination.js` 与 `src/providers/errors.js` 两版 `diff -q` **均 rc=0（逐字节相同）**
//        ⇒ reason 字面值集合（同②那条 grep）两版**逐字相同**（`persistence_failed` 之外的九值全在）；
//        `src/providers/payload.js` / `timeout.js` 同样 rc=0；
//     ② `persistence_failed` 这第十个值仍由 `orchestrator.js:1589-1593` 的定值三元产出（本版该文件
//        `diff -q` rc=0，行号与 0.39.1 记录逐行相同）；`makePersistenceFailure` 仍在
//        `src/loop/run-error-helpers.js:47`（定值字面量 `"persistence_failed"` 在 `:49`，该文件 `diff -q`
//        rc=0）——**值、形状、文件住址一字未变**；
//     ③ `src/loop/orchestrator.d.ts` 本版 **rc=0（无 differ）**，`reason:` 联合仍在 JSDoc `:342` 与
//        TS typedef `:597`，**同九值同序**；`src/providers/errors.js` 首行 `RETRYABLE_CODES` **仍四码**
//        `timeout` / `rate_limited` / `server` / `disconnect`；
//     ④ `diff -rq /tmp/ea-diff-0.39.2/ea391/src /tmp/ea-diff-0.39.2/ea392/src` = **6 differ + 0 新增 +
//        0 删除**（`loop/recall-runner.js`、`tools/file-tools.{js,d.ts}`、`tools/notes.js`、
//        `tools/recall-ask.js`、`tools/recall.js`）—— 0.39.2 的改动全在**工具提示词复审**（上游 #1210：
//        `readFile` 描述压缩 2188→760 字符、`edit` 文案与实现对齐、notes/recall 描述按工具面重写、
//        `recall_read` 的 `evidenceRef` schema 补 `required`）与 **MCP 只做宿主工具源**（上游 #1211，
//        全在 `bin/`，`src/` 不知道 MCP），都不在 reason 值域 / 可重试码面上。
//     ⇒ 本族零变化，同样**只追版本号、不放宽任何断言**。
//   · 0.39.2 → **0.40.0**（工单 feat-261226-10 / issue #1306）抬号时的复核现场（本 worktree 现跑；
//     对照面 = `npm pack` 解包的 0.39.2 发布包 `/tmp/ea040chk/package`，并先验装着的
//     `node_modules/erix-agent/src` 对 0.40.0 发布包（tarball `shasum` =
//     `4d7fded7d67543c3181c3d4a809bf9a7d5087c95`）的 `diff -rq` **无输出**）：
//     ① `src/loop/termination.js` 的 diff **只有一处纯加法**（`buildRunResult` 里
//        `...(ctx.extensionState === undefined ? {} : { extensionCount, maxExtensions })`，上游 #1219，
//        只在 reflection 生效时出现，`termination` / `rounds` / `usage` / `verification` 一字未动）
//        ⇒ 两版 reason 字面值集合（`grep -oE … | sort -u`）**逐字相同**；
//     ② `src/loop/orchestrator.js` 本版 differ（扩轮额度派生 + 终局两个新键的装配），但 typedef 现取仍是
//        **同九值同序**（`end_turn,no_tool,stall,max_rounds_cap,judge_done,continuation_exhausted,
//        final_guard_unverified,aborted,failed`），`? "failed" : "persistence_failed"` 定值三元、
//        `const reason = signal?.aborted` 与 `operation: persistenceFailure.operation` 三句现读仍在；
//        `src/loop/orchestrator.d.ts` 本版 `diff -q` **rc=0**（reason 联合仍是同九值）；
//     ③ `src/providers/` 三件（`errors.js` / `payload.js` / `timeout.js`）对 0.39.2 `diff -q` **均 rc=0**
//        ⇒ `RETRYABLE_CODES` 仍四码 `timeout` / `rate_limited` / `server` / `disconnect`；
//     ④ `diff -rq <0.39.2 发布包>/src <装着的 0.40.0>/src` = **6 differ + 0 新增 + 0 删除**
//        （`loop/orchestrator.js`、`loop/termination.js`、`reflection/governor.{js,d.ts}`、
//        `tools/delegation/tool.{js,d.ts}`）—— 改动全在**扩轮额度由 cap 派生**（上游 #1219：缺省
//        `maxExtensions = max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))`，缺省 cap
//        `max(maxRounds, 256)`；nearLimit 不再提前终局）与**子 run 预算提示词**（上游 #1230）上，
//        不在 reason 值域 / 可重试码面上。
//     ⇒ 本族零变化，同样**只追版本号、不放宽任何断言**。

//   · 0.40.0 → **0.40.1**（工单 chore-261227-02）抬号时的复核现场（本 worktree 现跑；对照面 =
//     `npm pack` 解包的 0.40.0 发布包，并先验装着的 `node_modules/erix-agent/src`
//     对 0.40.1 发布包（tarball `shasum` = `b2afe6f339401e9e33e1d0377866e79eea427f3b`）的 `diff -rq` **无输出**）：
//     ① `src/loop/termination.js` 对 0.40.0 `diff -q` **rc=0**（逐字节相同）⇒ reason 字面值集合逐字相同；
//     ② `src/loop/orchestrator.js` 与 `src/loop/orchestrator.d.ts` 对 0.40.0 `diff -q` **均 rc=0**
//        ⇒ typedef 仍同九值同序，`persistence_failed` 定值三元 / `signal?.aborted` / `operation` 透传三句均仍在；
//     ③ `src/providers/` 三件（`errors.js` / `payload.js` / `timeout.js`）对 0.40.0 `diff -q` **均 rc=0**
//        ⇒ `RETRYABLE_CODES` 仍四码 `timeout` / `rate_limited` / `server` / `disconnect`；
//     ④ `diff -rq <0.40.0 发布包>/src <装着的 0.40.1>/src` = **8 differ + 0 新增 + 0 删除**
//        （`tools/delegation/{capacity,roster,tool}.{js,d.ts}`、`tools/index.{js,d.ts}`）—— 改动全在
//        **脱离式后台子 + 跨进程终态上报**（上游 #1227 / PR #1228：`recordChildTerminal` 新导出、
//        `detachedBackground` / `isRunAlive` / `cancelChild` 三个可选端口），不在 reason 值域 / 可重试码面上。
//     ⇒ 本族零变化，同样**只追版本号、不放宽任何断言**。
//
// 工单 261231-01 / issue #1347 切片 A：0.44.0 重量（2026-12-31，对 0.40.1 发布包现重跑防漂移测试）：
//   ① `src/loop/termination.js`：只有 `finish()` 里「把终态写进状态槽」那一句随快照通道退场
//      （上游 #1261），reason 字面值两侧 `grep -oE … | sort -u` **逐字相同**（九值）；
//   ② `src/loop/orchestrator.js` 的 typedef 从九值变**十一值**：新增 `run_id_not_fresh` /
//      `run_id_occupancy_unknown`（上游 #1263 run-start-guard：runId 不新鲜 / 占用读不准），
//      `persistence_failed` 定值三元、`const reason = signal?.aborted`、`operation: persistenceFailure.operation`
//      三句均仍在 ⇒ 本族**值域有新增**（已在防漂移测试里按名字钉住，未静默放宽）；
//      本站值域**本片不收录这两个**：接进来要同时动双语标签表 `RUN_END_LABEL_REASONS` + i18n 两份文案 +
//      `docs/data/model.md` §1.7 与 `docs/api/portal.md` §4.1/§5.3 共 6 处 DRIFT 枚举 + `runner/lib/termination.js`
//      镜像 ⇒ 另开一张单（未接期间 UI 文案回落 reason 原文，不崩）。
//   ③ `diff -rq <0.40.1>/src/providers <装着的 0.44.0>/src/providers` **无输出**（逐字节相同）
//      ⇒ `RETRYABLE_CODES` 仍四码 `timeout` / `rate_limited` / `server` / `disconnect`。
/** 常量对齐的引擎版本（升级 erix-agent 时必须重跑防漂移测试并按需重开 issue）。 */
export const ENGINE_VERSION_FOR_TERMINATION_REASONS = '0.44.0';

/**
 * 引擎 `termination.reason` 全集（顺序 = 引擎 typedef 声明顺序，`persistence_failed` 追加在末尾）。
 * 文档侧那份枚举表（docs/data/model.md §1.7、docs/api/portal.md §4.1/§5.3）必须与本数组逐项一致。
 */
export const TERMINATION_REASONS = [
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
] as const;

export type TerminationReason = (typeof TERMINATION_REASONS)[number];

/** 全集查表（文档/测试用；运行时判定用 Set）。 */
export const TERMINATION_REASON_SET: ReadonlySet<string> = new Set<string>(TERMINATION_REASONS);

/**
 * issue #212 的红色告警子集（issue #42 的三值 + #212 补的两值）：
 *   * `persistence_failed` = **账本没落盘**（transcript 轮记录 / run-state 写失败；#640 起本站没有
 *     run snapshot，但错误类型与这条分级一字未动）——崩溃恢复可能重复副作用，语义最重，必须红色；
 *   * `final_guard_unverified` = **终稿未经核验**（finalGuard 修订重试耗尽 fail-closed），用户必须看见。
 * 注：`stall` / `continuation_exhausted` 属「截断但非故障」，按现状保持灰色（不在 #212 范围）。
 *
 * ⚠ issue #236 起这个集合**不再直接等于「界面上刷红」的集合**：它是「非正常收尾」的功能面判据
 * （#261B 重试面 / #306 终态补拉），界面分级看下面 `RUN_TERMINATION_SYSERR_REASONS`（两者差一个
 * `aborted`——用户主动停止不是故障）。
 */
export const RUN_FAIL_REASON_LIST = [
  'failed',
  'max_rounds_cap',
  'aborted',
  'persistence_failed',
  'final_guard_unverified',
] as const satisfies readonly TerminationReason[];

/** run_end 分级判定用（useEventStream / workbench.notifyRunEnd 共用，单一来源）。 */
export const RUN_FAIL_REASONS: ReadonlySet<string> = new Set<string>(RUN_FAIL_REASON_LIST);

/**
 * 用户**主动停止**的终态 reason（issue #236）。
 * 它是 `RUN_FAIL_REASONS` 里唯一**不是故障**的值：「用户按了停止」不是错误，所以界面呈现上
 * 从红色 `.syserr` 改判为中性分隔条（`RUN_TERMINATION_SYSERR_REASONS` = 红色集合减去它）。
 * ⚠ 它仍在 `RUN_FAIL_REASONS` 里——那个集合还决定「重试上一条」（#261B）与「终态后补拉 history」
 * （#306）两个**功能**面，那两个面把停止当失败收场是对的（都算非正常收尾）。
 */
export const USER_STOP_TERMINATION_REASON: TerminationReason = 'aborted';

/**
 * 终态分隔条**刷红**（`.syserr`）的 reason 集合（issue #236 呈现分级，实时 `run_end` 与历史合成项
 * `run_termination` **共用这一条规则**——两路同文案同分级，不然刷新一次颜色就变）：
 *   * 红 = `failed`（真失败）/ `max_rounds_cap`（撞轮数上限，异常截断）/ `persistence_failed`
 *     （账本没落盘，崩溃恢复可能重复副作用，语义最重）/ `final_guard_unverified`（终稿未核验）；
 *   * 中性 = 其余（含 `end_turn` / `no_tool` / `judge_done` / `stall` / `continuation_exhausted`
 *     这些正常或「截断但非故障」的收尾，以及 **`aborted`**：用户按了停止）。
 * **由 `RUN_FAIL_REASONS` 派生**（减掉 `USER_STOP_TERMINATION_REASON`）而不是手抄第二份枚举：
 * 将来往红色集合里加值，这里自动跟上（`terminationReasons.spec.ts` 钉住这条派生关系）。
 */
export const RUN_TERMINATION_SYSERR_REASONS: ReadonlySet<string> = new Set<string>(
  [...RUN_FAIL_REASONS].filter((reason) => reason !== USER_STOP_TERMINATION_REASON),
);

/**
 * 有落盘细节可展示的 reason（issue #212：worker 透传引擎 termination 后，
 * `persistence_failed` 会额外携带 `operation` / `phase` / `sideEffect`，工作台要能看见 phase）。
 */
export const PERSISTENCE_TERMINATION_REASON: TerminationReason = 'persistence_failed';

/**
 * 需要用户可读解释文案的 reason（i18n `stream.event.runEndReason.*` 的键集，双语）。
 *
 * issue #236（覆盖 #212 的「既有 failed / aborted / max_rounds_cap 保持原样」）：**除 `end_turn`
 * 之外的每一个引擎 reason 都有双语标签**。理由：① #236 的验收面就是「用户按停止后看到的是母语
 * 文案，不是裸 `aborted`」；② 本单把终态分隔条投影到历史里（`run_termination`）后，**任何一个**
 * reason 都会在重开会话时出现在界面上（含最常见的 `judge_done`）——只补 `aborted` 会把「裸英文
 * 枚举」从一处搬到另一处。`end_turn` 不在表里：它走既有 `stream.event.runEndNormal`
 * （「正常完成」/`completed normally`），两条文案不得漂移。
 * 引擎新增的未知 reason **不进表** ⇒ 文案回落 reason 原文（§5.3 向后兼容，不编造翻译）。
 */
export const RUN_END_LABEL_REASONS = [
  'no_tool',
  'stall',
  'max_rounds_cap',
  'judge_done',
  'continuation_exhausted',
  'final_guard_unverified',
  'aborted',
  'failed',
  'persistence_failed',
] as const satisfies readonly TerminationReason[];

/**
 * run 级错误码中「上游判定可重试」的码集（worker 终态 `error.retryable` 判据）。
 * 对齐上游：`erix-agent/src/providers/errors.js:1` RETRYABLE_CODES = timeout / rate_limited /
 * server / disconnect，再加 `checkpoint_failed`（`src/loop/run-snapshot-executor.js` 的
 * KitError，已对外文档化为可重试，见 docs/api/portal.md §6.2/§6.4）。
 * runner 侧的运行时镜像常量在 `runner/lib/termination.js`（FDE 镜像只 COPY runner/*，
 * 拿不到本文件），两者由 `portal/test/termination-contract.test.js` 逐项对齐。
 */
export const RUN_RETRYABLE_ERROR_CODES = [
  'timeout',
  'rate_limited',
  'server',
  'disconnect',
  'checkpoint_failed',
] as const;

/** 历史遗留、已不再是引擎取值的 reason（只可能在旧数据行里；文档不得再当枚举值列它）。 */
export const LEGACY_TERMINATION_REASONS = ['reflection_stop'] as const;

/**
 * issue #442（erix-agent 0.30.0 / 上游 #661）：**run 级错误码 → 人话**的映射表（码 → i18n 键后缀）。
 *
 * 为何在这里：本文件已经是「引擎码表在宿主的单一真相」（`RUN_RETRYABLE_ERROR_CODES` 就在上面），
 * 再开一张表就是第三份枚举。**纯数据、不引 i18n**：本文件被 `portal/test/termination-contract.test.js`
 * 用 node 直读（类型剥离），不能把 vue-i18n 拖进来；取词在 `useEventStream.ts` 的 `run_end` 分支里做。
 *
 * 口径：**只在码命中时用**，命中不了的码照旧把引擎原话展示出来（不编翻译、不吞信息）。
 * 键后缀对应 `stream.event.runErrorCode.<后缀>`（双语必须成对，`localeParity` 会红）。
 *
 * 为什么 `summarizer_failed` 需要一条人话：0.30.0 之前摘要器失败是**静默降级**（横幅上一句后缀，
 * run 照常成功）；现在它是**终局错误**（`reason='failed'` + `errorCode='summarizer_failed'`），
 * 用户看到的是红面加引擎那句英文技术文本（"No final text was produced..." / summarizer 自己的报错），
 * 读不出「这不是未知错误、是摘要器调用失败、重试即可」。
 */
export const RUN_ERROR_CODE_LABELS: Readonly<Record<string, string>> = {
  summarizer_failed: 'summarizerFailed',
};

/**
 * issue #802：上游 **Go `http.NotFound` 的默认正文**（`404 page not found`）⇒ 请求打到了一个
 * **网关根本不服务的路径**（典型：绑定的 `base_url` 缺 `/v1` 前缀），**不是**「模型不存在」。
 *
 * 判据必须**双条件**：`code === 'not_found'` **且** message 去空白后匹配那个裸串。
 * 只按 `code` 判会把「模型/资源真的不存在」的 404（`model xyz not found`）也误标成路径问题——
 * 引擎 `src/providers/errors.js` 把所有 404 一律压成 `not_found`，语义全在 message 正文里。
 *
 * 口径同本文件其它常量：**纯函数、不引 i18n**（`portal/test/termination-contract.test.js` 用 node
 * 直读本文件，vue-i18n 拖不进来）；取词由消费点做（见 `runErrorText` 的 `labelKey`）。
 */
export function isGatewayMuxNotFound(error: { code?: unknown; message?: unknown }): boolean {
  return error.code === 'not_found'
    && typeof error.message === 'string'
    && /^404\s+page\s+not\s+found\b/i.test(error.message.trim());
}

/** `runErrorText` 的返回：`labelKey === null` ⇒ 没有人话，消费点原样展示 `raw`。 */
export type RunErrorText = { labelKey: string | null; raw: string };

/**
 * issue #802：**两条面（流里的红面 + 桌面通知）共用的一份** run 错误文案映射。
 *
 * 优先级：① 上游裸 404（`isGatewayMuxNotFound`）→ `llmEndpointNotFound`；
 * ② 命中既有 {@link RUN_ERROR_CODE_LABELS} → `stream.event.runErrorCode.<后缀>`；
 * ③ 都没有 → `labelKey: null`（**不编翻译、不吞信息**，引擎原话照出）。
 *
 * 这里**不调 `t()`**（lib 保持无 i18n 依赖，口径同 `lib/foldIndex.ts`）：返回键，由消费点取词。
 * `raw` 取 `message` 字符串，非字符串 ⇒ 空串。
 */
export function runErrorText(error: { code?: unknown; message?: unknown }): RunErrorText {
  const raw = typeof error.message === 'string' ? error.message : '';
  if (isGatewayMuxNotFound(error)) return { labelKey: 'stream.event.runErrorCode.llmEndpointNotFound', raw };
  const code = typeof error.code === 'string' && error.code !== '' ? error.code : null;
  const label = code !== null && Object.hasOwn(RUN_ERROR_CODE_LABELS, code)
    ? RUN_ERROR_CODE_LABELS[code]
    : null;
  return { labelKey: label === null ? null : `stream.event.runErrorCode.${label}`, raw };
}
