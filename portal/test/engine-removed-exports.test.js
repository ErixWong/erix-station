// issue #442（erix-agent 0.29.0 → 0.30.0）建起、issue #447（0.30.0 → 0.31.0）**翻向**的：
// **零消费者导出**的机器判据。
//
// 病灶（工单 §M1.1）：升级指南 `docs/host-upgrade-guide-0.30.0_cn.md` §2/§3 列了 16 个「零消费者导出」，
// 说它们在 0.30.0 被删除。0.29 → 0.30 的升级动作本身因此退化成「抬版本号」——**而这件事当时只有
// 人工 grep 撑腰**（主 agent 逐个查过，16 个全 0 命中）。人工 grep 的结论不会自己红：上游明天把这
// 16 个名字中的一个从本站的某个文件里「顺手用起来」，没有任何东西会响。
//
// 本文件把那份人工结论换成两条机器判据：
//   ① **零消费者**（真闸门，**永久**）：本站源码里一个名字都不许引用。它必须**现在就是绿的**，且能被变异
//      打红（把一个名字真的 import 进任意一个源码/测试文件 ⇒ 红）。注释不算引用（见 `stripComments`）：
//      「写进注释里提醒自己」是文档，不是依赖——本文件自己的注释里就写着 `createAnthropicProvider`。
//      ⚠ **上游删了也不许撤这一条**：将来上游把某个名字加回来时，Z1 是第一道（也是唯一一道）防线。
//   ② **导出面硬判据**（0.31.0 起）：这 16 个名字在 `.` 与 `./tools` 两个入口上**必须一个都不在**。
//      快照常量 `SURFACE_SNAPSHOT_0_44_0` 两个入口都是 `[]`（0.31.0 实测，0.32.0 / 0.33.0 / 0.34.0 / 0.35.0 / 0.36.0 / 0.38.0 / 0.38.1 / 0.38.2 / 0.38.3 / 0.38.4 / 0.39.0 / 0.39.1 / 0.39.2 / 0.40.0 / 0.40.1 / 0.44.0 各重量一次，**十七次都是两个 `[]`**），
//      现算结果与它逐名相等；
//      `ENGINE_VERSION_MEASURED` 给快照盖版本章，升 pin 时强制重新量一遍。
//
// ⚠ **② 在 0.30.0 上是「快照对账」而不是「必须不在」**，因为**已发布的 0.30.0 一个都没删**：
//   实测证据（2026-11-03，`/tmp/ea30/package` = `npm pack erix-agent@0.30.0` 解包，其 tarball 的
//   `sha1sum` 与 `npm view erix-agent@0.30.0 dist.shasum` = `9cb153da6216cecaf84ba3f2d1e51e31736a08a8`
//   逐字节一致 ⇒ 就是 registry 上那一份）：
//     · `src/index.js` 仍 `export { createAnthropicProvider } from "./providers/anthropic.js"`；
//     · `src/tools/index.js` 仍导出 4 个 provider 工厂 + `removeRecord` / `resolveFileReadMaxBytes` /
//       `setNotesClock` / `NOTE_VALUE_MAX_CHARS`；
//     · 运行时 `await import('erix-agent')` / `await import('erix-agent/tools')` 里 16 个名字**全在**。
//   上游已勘误那一页（issue #686）：0.30.0 只登记、没删；**删除落在 0.31.0**。
//   ⇒ #447 把 ② 翻成它一开始就该是的形状：**「这 16 个名字不许出现在导出面」是一条可执行断言**，
//   不是一句文档。
//
// 0.31.0 实测（2026-11-04，本 worktree 装好的包 + `/tmp/ea31/package` 解包两份互证）：
//   · 运行时 `import('erix-agent')` / `import('erix-agent/tools')` 里 16 个名字**一个都不在**
//     （两个入口的导出名总数分别是 85 / 46）；
//   · `src/index.js` 与 `src/tools/index.js` 的 diff 只有**删行**（再导出表里那 17 行）；
//   · 另外 9 个定义文件的 diff 只有 `@deprecated issue #429: removed in 0.30 → in 0.31` 这一行注释
//     ⇒ 删的是**导出**，不是实现（指南 §2 的承诺在 0.31.0 才成立）。
//
// 0.32.0 重量（#499 升级片，2026-11-13 本 worktree 现查；对照面 = `npm pack` 解包的
// `/tmp/ea31/package` 与 `/tmp/ea32/package`，后者 `sha256sum` = 发布包
// `d246604b7b31d01bd9ee54e9fa94a13f144d19396333a78ab109dd60a7f92bf2`）：
//   · 入口再导出表的**名字总数**（`src/index.js` / `src/tools/index.js` 扁平解析，= 本文件
//     `exportedNames` 的口径）：`.` **85 → 96**（+11 / **删 0**），`./tools` **46 → 46**（一字未变）。
//     新增的 11 个全是事件分级与 run 终态集合（`EVENT_TIERS` / `eventTierOf` / `EVENT_TIER_VALUES` /
//     `EVENT_TIER_FACT` / `EVENT_TIER_STREAM` / `EVENT_TIER_DERIVED` / `HOST_SIDE_EVENT_TYPE_NAMES` /
//     `canonicalEventTypeName` / `RUN_TERMINAL_STATUSES` / `RUN_CLEANUP_SAFE_STATUSES` /
//     `streamCleanupEligible`），**这 16 个名字一个都不在其中**。
//   · 本 worktree 装着的 0.32.0 上现算：`zeroPresent` 两个入口都是 `[]`；运行时
//     `Object.keys(await import('erix-agent'))` = 96、`…('erix-agent/tools')` = 46，里面同样**一个都不在**
//     ⇒ 快照两个入口仍都是 `[]`，Z3 继续钉「不在场」。
//   · 反向补一条口径（免得下一个读者把「不在导出面」读成「实现被删」）：顺着再导出表**递归**
//     展开整个可达闭包（同一套正则），0.31 与 0.32 两侧结果逐字相同：`.` 入口可达 229 个名字里
//     还含这 16 个中的 9 个、`./tools` 入口可达 66 个里还含 4 个（`NOTE_VALUE_MAX_CHARS` /
//     `removeRecord` / `resolveFileReadMaxBytes` / `setNotesClock`）⇒ 与 0.31 的结论一致：
//     **删的是导出表那几行，不是实现**。
//
// 0.33.0 重量（issue #530 / 工单 feat-261115-08，261115 本 worktree 现查；对照面 = `npm pack` 解包的
// `/tmp/ea32x/package`（0.32.0）与 `/tmp/ea33x/package`（0.33.0），并先确认本 worktree **装着的**那一份
// 就是 registry 上那一页：`diff -rq <装着的>/src /tmp/ea33x/package/src` 过滤 `.d.ts` 后**无输出**）：
//   · 入口再导出表的**名字总数**（与本文件 `exportedNames` 同口径）：
//     `.` **96 → 96**（+0 / 删 0）、`./tools` **46 → 46**（+0 / 删 0）
//     ⇒ 本版导出面**零增零删**（与升级指南「事件面/导出面未变」一致）。
//   · **两条独立途径互证**（不只依赖源码解析）：
//     - 源码解析：`zeroPresent` 两个入口都是 `[]`；
//     - 真运行时：`Object.keys(await import('erix-agent'))` = **96**、`…('erix-agent/tools')` = **46**，
//       两个 keys 集合里这 16 个名字同样**一个都不在**。
//     ⇒ 快照两个入口仍都是 `[]`，Z3 继续钉「不在场」（这是**第三次**量到同一个结果）。
//   · 反向补口径（免得下一个读者把「不在导出面」读成「实现被删」）：从入口文件起只**顺再导出表**
//     递归展开全部可达文件并求导出名并集（与本文件 `exportedNames` 同一套正则，也与上面 0.31/0.32
//     那组 229/66 同一口径；本 worktree 重测的 0.32 基线是 `.` **261** / `./tools` **66**，
//     `./tools` 与旧读数逐字相同，`.` 比旧记的 229 多 32 个 = 旧记录的正则版本差异，不影响结论）：
//     `.` 入口可达 **261 → 265** 个名字，其中仍含这 16 个里的 **9** 个（两侧**同一组**）；
//     `./tools` 入口可达 **66 → 66** 个，仍含 **4** 个（两侧**同一组**：`NOTE_VALUE_MAX_CHARS` /
//     `removeRecord` / `resolveFileReadMaxBytes` / `setNotesClock`）
//     ⇒ 与 0.31/0.32 的结论一致：**上游删的仍是导出表那几行，不是实现**（本单不动这个结论）。
//
// **0.35.0 重量（工单 261204-05 / Z2；重量日期 2026-12-04，依据版本 erix-agent 0.35.0）**
//   手法与历次一字不改（`exportedNames()` 解析 `src/index.js` 与 `src/tools/index.js`；包根靠
//   `resolve('erix-agent')` 往上找 `package.json` —— 不能走 `require('erix-agent/package.json')`，
//   0.35 的 `exports` 仍不列那个子路径）。本 worktree 实测量（三个入口）：
//     · `.`（包根）**89** 个导出名；0.34→0.35 **摘 14 / 增 4**，新增四个逐字复验**在场**：
//       `CANCEL_ROW_KIND` / `cancelUserTurn` / `createBuiltinRecallTools` / `createRecallAskTool`；
//     · `./tools` **49** 个导出名；摘 0 / **增 3**，三个逐字复验**在场**：`assembleToolSurface` /
//       `createBuiltinRecallTools` / `createRecallAskTool`（后两个同时在包根）；
//     · `./contract-tests` **13** 个契约名，只**增** `recallToolsContract`（实测在场）。
//   那 14 个被摘的名字与这 16 个不重叠（0.35 从包根摘的是五个配置间接层名字与
//   `projectTranscriptForDisplay` 等，都是新面孔，不在 0.30 那份名单上）。
//   **16 个已删名字逐条重新决定（0.35.0 现算）**：`exportedNames('.')` 的 89 个与
//   `exportedNames('./tools')` 的 49 个导出名里**没有一个**在 16 名单上 ⇒ 十六行全部
//   **继续钉不在场**，没有任何一个被加回来 ⇒ Z1 的「本站零消费者」结论不变（Z1 本身也绿）。
//   故 `SURFACE_SNAPSHOT_0_36_0` 仍 = 两个 `[]`（与 0.31/0.32/0.33/0.34/0.35 同形：快照只钉「这 16 个
//   名字的在场集合」，不随总长度变）；常量名按命名口径改成本次依据的版本号（原 `…_0_35_0`）。
//
// **0.38.0 重量（工单 feat-261214-16；重量日期 2026-12-14，依据版本 erix-agent 0.38.0）**
//   0.37.0 与 0.38.0 两刀连量（0.37 是纯加法：`state.json` 终局事实 + `projectCancelledRows`；
//   0.38 是场景化 + `scene_tools` 改名）。手法与前六次一字不改（同一个 `exportedNames()`）：
//     · `.`（包根）**89 → 97**（增 8 / **删 0**），新增八个逐字复验**在场**：
//       `SCENE_TOOLS_DEFINITION` / `TOOL_SURFACE_RECORD_FIELD` / `compactSignature` /
//       `createSceneToolsTool` / `createToolLoadState` / `loadedToolNamesFromRunState` /
//       `projectCancelledRows`（0.37 的那一个）/ `rebuildLoadedToolNames`；
//     · `./tools` **49 → 60**（增 11 / **删 0**），即上面八个里除 `projectCancelledRows` 外的七个
//       + `createScene` / `createSceneStore` / `createSceneSurface` / `renderSceneCatalog`；
//     · **16 个已删名字逐条重新决定（0.38.0 现算）**：97 个与 60 个导出名里**没有一个**在 16 名单上
//       ⇒ 十六行全部**继续钉不在场**，没有任何一个被加回来 ⇒ Z1 的「本站零消费者」结论不变。
//   故 `SURFACE_SNAPSHOT_0_38_0` 仍 = 两个 `[]`（第七次同形）；常量名按命名口径改成本次依据的版本号。
//   ⚠ 新增的十一个名字里有五个是场景化的面（`createScene` / `createSceneStore` / `createSceneSurface` /
//   `renderSceneCatalog` / `createSceneToolsTool`），本站**将来会消费**它们（见 issue 的场景化切片）
//   ——它们不在 16 名单上，与本快照无关；这里只登记「它们出现了」。
//
// **0.38.1 重量（工单 chore-261214-34；重量日期 2026-12-14，依据版本 erix-agent 0.38.1）**
//   0.38.0 → 0.38.1 是**加法版**（上游只动 `src/loop/judge-runner.js` / `src/loop/orchestrator.js` /
//   `src/reflection/judge.{js,d.ts}`：judge 自由文本字段改为跟随任务目标语言 + 新增可选配置叶子
//   `config.run.reflection.judgeOutputLanguage` + `buildJudgePrompt` 第 9 参 `options.outputLanguage`）。
//   本 worktree 在**装着的 0.38.1** 上以同一个 `exportedNames()` 现量（并与真运行时 import 互证）：
//     · `.`（包根）**97 → 97**（增 0 / **删 0**）；`./tools` **60 → 60**（增 0 / **删 0**）
//       —— 源码解析与 `Object.keys(await import('erix-agent'))` = **97** /
//       `…('erix-agent/tools')` = **60** 两口径**逐数相同** ⇒ 本版导出面**零增零删**；
//     · **16 个已删名字逐条重新决定（0.38.1 现算）**：97 个与 60 个导出名里**没有一个**在 16 名单上
//       （现算在场集合两个入口都是 `[]`）⇒ 十六行全部**继续钉不在场**，没有任何一个被加回来
//       ⇒ Z1 的「本站零消费者」结论不变。
//   故 `SURFACE_SNAPSHOT_0_38_1` 仍 = 两个 `[]`（**第八次同形**）；常量名按命名口径改成本次依据的版本号。
//   ⇒ **只追版本号 + 重新量一遍，不放宽/不删除任何断言**（§8.27 / §8.65 先例）。
//
// **0.38.2 重量（工单 261215-01；重量日期 2026-12-15，依据版本 erix-agent 0.38.2）**
//   0.38.1 → 0.38.2 是**加法版**（上游新增三处旋钮：`config.run.reflection.judgePrompt`（5 键
//   system/intro/instruction/direction/appendix）、`config.folding.context.summarizerPrompt`（2 键
//   system/promptGuide）、`config.run.controlTextLanguage`（`"auto"|"zh"|"en"`，缺省 auto）；一项
//   行为变化：引擎注入主模型上下文的控制文案改跟任务简报语言（拉丁字母数 > CJK 字符数 ⇒ en，
//   否则 zh，空简报 ⇒ zh；新落点 `src/loop/control-text.{js,d.ts}`）；附带修复 `src/reflection/l0.js`
//   同时剥离中/英预算提示后缀）。**无导出被删除 / 改名 / 改默认值**。
//   本 worktree 在**装着的 0.38.2** 上以同一个 `exportedNames()` 现量（并与真运行时 import 互证）：
//     · `.`（包根）**97 → 97**（增 0 / **删 0**）；`./tools` **60 → 60**（增 0 / **删 0**）
//       —— 源码解析与 `Object.keys(await import('erix-agent'))` = **97** /
//       `…('erix-agent/tools')` = **60** 两口径**逐数相同** ⇒ 本版导出面**零增零删**；旁边一条更强的
//       结构性证据：`diff -q <0.38.1 发布包>/src/index.js` 与 `<…>/src/tools/index.js` 对**装着的
//       0.38.2** 两个入口文件都 **rc=0**（逐字节相同；本版 15 个 differ + 2 个新增里没一个是入口文件）；
//     · **16 个已删名字逐条重新决定（0.38.2 现算）**：97 个与 60 个导出名里**没有一个**在 16 名单上
//       （源码解析与运行时两口径的现算在场集合两个入口都是 `[]`）⇒ 十六行全部**继续钉不在场**，
//       没有任何一个被加回来 ⇒ Z1 的「本站零消费者」结论不变。
//   故 `SURFACE_SNAPSHOT_0_38_2` 仍 = 两个 `[]`（**第九次同形**）；常量名按命名口径改成本次依据的版本号。
//   ⇒ **只追版本号 + 重新量一遍，不放宽/不删除任何断言**（§8.27 / §8.65 先例）。
//
// **0.38.3 重量（工单 chore-261215-06 / issue #1190；重量日期 2026-12-15，依据版本 erix-agent 0.38.3）**
//   0.38.2 → 0.38.3 是**折叠摘要器那一侧的补丁**（上游 issue #1138）：缺省的摘要器输入字节上限从
//   扁平 48 KiB 改为按窗口派生 `max(49152, floor(tokenBound / 8) * 4)`，分块折叠缺省整折死线改为
//   `max(30000, chunkCount × 15000)`，注定跑不完时提前收手（`summarizer_failed.details.failFast: true`）。
//   **无导出被删除 / 改名 / 改默认值**（`exports` 字段与 0.38.2 逐字相同）。
//   本 worktree 在**装着的 0.38.3** 上以同一个 `exportedNames()` 现量（并与真运行时 import 互证）：
//     · `.`（包根）**97 → 97**（增 0 / **删 0**）；`./tools` **60 → 60**（增 0 / **删 0**）
//       —— 源码解析与 `Object.keys(await import('erix-agent'))` = **97** /
//       `…('erix-agent/tools')` = **60** 两口径**逐数相同** ⇒ 本版导出面**零增零删**；旁边一条更强的
//       结构性证据：`diff -q <0.38.2 发布包>/src/index.js` 与 `<…>/src/tools/index.js` 对**装着的
//       0.38.3** 两个入口文件都 **rc=0**（逐字节相同；本版 6 个 differ + 4 个新增里没一个是入口文件）；
//     · **16 个已删名字逐条重新决定（0.38.3 现算）**：97 个与 60 个导出名里**没有一个**在 16 名单上
//       （源码解析与运行时两口径的现算在场集合两个入口都是 `[]`）⇒ 十六行全部**继续钉不在场**，
//       没有任何一个被加回来 ⇒ Z1 的「本站零消费者」结论不变。
//   故 `SURFACE_SNAPSHOT_0_38_3` 仍 = 两个 `[]`（**第十次同形**）；常量名按命名口径改成本次依据的版本号。
//   ⇒ **只追版本号 + 重新量一遍，不放宽/不删除任何断言**（§8.27 / §8.65 先例）。
//
// **0.38.4 重量（工单 chore-261218-01 / issue #1200；重量日期 2026-12-18，依据版本 erix-agent 0.38.4）**
//   0.38.3 → 0.38.4 是**滚动折叠分片 + 回忆检索**的补丁（上游 #1149 / #1152 / #1154 / #1155，pi 扩展 #1144）：
//   超块上界的 `tool_result` 消息按块切成**只喂摘要器**的片（每片仍是一个合法 `tool_result` 块：
//   `tool_use_id` / `is_error` 照留 + `partRange` 声明残缺，canonical 账本不动），切不动才 fail-closed
//   并补报 `details.reason` / `details.items[]`；`messageTextUnits` 补上 `tool_result` 正文与 `tool_use`
//   入参，`collectRoundMessagesInRange` 的行**新增 additive 字段 `unitRanges`**（additive 只指**字段**：
//   行内没有 `tool_result` / `tool_use` 块时 `text` 逐字不变；有这些块时 `text` 会变长（以前被丢掉的
//   正文现在进了合成串），因此**同一行内后续内容的偏移会漂**——本 worktree 现验：一块 `alpha` +
//   `tool_result(secret)` + `omega` 的行，`text` 从 `"alphaomega"` 变成 `"alphasecretomega"`，
//   `unitRanges` = `[[0,5],[5,11],[11,16]]` ⇒ 旧坐标不能直接拄到新版本用）。
//   **无导出被删除 / 改名 / 改默认值**（两个入口文件逐字节相同，`exports` 字段与 0.38.3 **逐字相同**，
//   package.json 的 diff 只有 `version` 与 `files` 里多出的两份升级指南页；唯一缺省变化是 pi 扩展
//   `erix_run` 的 `async` → `true`，落在 `examples/pi-extension/`，**不在 `src/`**，库入口未动）。
//   本 worktree 在**装着的 0.38.4** 上以同一个 `exportedNames()` 现量（并与真运行时 import 互证）：
//     · `.`（包根）**97 → 97**（增 0 / **删 0**）；`./tools` **60 → 60**（增 0 / **删 0**）
//       —— 源码解析与 `Object.keys(await import('erix-agent'))` = **97** /
//       `…('erix-agent/tools')` = **60** 两口径**逐数相同** ⇒ 本版导出面**零增零删**；旁边一条更强的
//       结构性证据：`diff -q <0.38.3 发布包>/src/index.js` 与 `<…>/src/tools/index.js` 对**装着的
//       0.38.4** 两个入口文件都 **rc=0**（逐字节相同；本版 9 个 differ + 0 个新增里没一个是入口文件）；
//     · **16 个已删名字逐条重新决定（0.38.4 现算）**：97 个与 60 个导出名里**没有一个**在 16 名单上
//       （源码解析与运行时两口径的现算在场集合两个入口都是 `[]`）⇒ 十六行全部**继续钉不在场**，
//       没有任何一个被加回来 ⇒ Z1 的「本站零消费者」结论不变。
//   故 `SURFACE_SNAPSHOT_0_38_4` 仍 = 两个 `[]`（**第十一次同形**）；常量名按命名口径改成本次依据的版本号。
//   ⇒ **只追版本号 + 重新量一遍，不放宽/不删除任何断言**（§8.27 / §8.65 先例）。
//
// **0.39.0 重量（工单 chore-261221-01 / issue #1202；重量日期 2026-12-21，依据版本 erix-agent 0.39.0）**
//   0.38.4 → 0.39.0 的整目录 diff（`diff -rq /tmp/ea-diff-0.39.0/ea384/src /tmp/ea-diff-0.39.0/ea390/src`
//   = **49 个文件 differ + 6 个新增 + 3 个删除**）：新增 `board-budget.{js,d.ts}`、
//   `loop/option-names.{js,d.ts}`、`loop/tool-surface.{js,d.ts}`；删除 `compact/fold-fidelity.{js,d.ts}`、
//   `tools/providers.js`；改动集中在折叠/摘要/历史块四层梯度渲染（`compact/*`、`store/*`）与事件面
//   （`loop/event-tiers.js` 新增事实档事件 `max_tokens_tool_use_dropped`，`LoopEvent` 32 → 33 类），
//   另有 `providers/openai.js` / `http-shared.js` / `openai.d.ts` differ（都不在导出面上）。
//   **无导出被删除 / 改名 / 改默认值**（两个入口 `src/index.js` / `src/tools/index.js` 对 0.38.4 发布包
//   `diff -q` 各自 rc=0 逐字节相同，`package.json` 的 `exports` 字段与 0.38.4 **逐字相同**）。
//   本 worktree 在**装着的 0.39.0** 上以同一个 `exportedNames()` 现量（并与真运行时 import 互证）：
//     · `.`（包根）**97 → 97**（增 0 / **删 0**）；`./tools` **60 → 60**（增 0 / **删 0**）
//       —— 源码解析与 `Object.keys(await import('erix-agent'))` = **97** /
//       `…('erix-agent/tools')` = **60** 两口径**逐数相同** ⇒ 本版导出面**零增零删**；旁边一条更强的
//       结构性证据：`diff -q <0.38.4 发布包>/src/index.js` 与 `<…>/src/tools/index.js` 对**装着的
//       0.39.0** 两个入口文件都 **rc=0**（逐字节相同；本版 49 个 differ + 6 个新增 + 3 个删除里没一个是
//       入口文件）；
//     · **16 个已删名字逐条重新决定（0.39.0 现算）**：97 个与 60 个导出名里**没有一个**在 16 名单上
//       （源码解析与运行时两口径的现算在场集合两个入口都是 `[]`）⇒ 十六行全部**继续钉不在场**，
//       没有任何一个被加回来 ⇒ Z1 的「本站零消费者」结论不变。
//   故 `SURFACE_SNAPSHOT_0_39_0` 仍 = 两个 `[]`（**第十二次同形**）；常量名按命名口径改成本次依据的版本号。
//   ⇒ **只追版本号 + 重新量一遍，不放宽/不删除任何断言**（§8.27 / §8.65 先例）。
//
// **0.39.1 重量（工单 chore-261225-03 / issue #1255；重量日期 2026-12-25，依据版本 erix-agent 0.39.1）**
//   0.39.0 → 0.39.1 的整目录 diff（`diff -rq /tmp/ea-diff-0.39.1/ea390/src /tmp/ea-diff-0.39.1/ea391/src`
//   = **9 个文件 differ + 0 个新增 + 0 个删除**）：`loop/orchestrator.js`、`loop/provider-runner.js`、
//   `loop/recall-runner.{js,d.ts}`、`loop/tool-result-ttl.{js,d.ts}`、`loop/tool-surface.{js,d.ts}`、
//   `tools/recall-ask.js`；改动全在回忆工具的提示词与工具面证据（上游 #1205：TTL 折叠占位符与
//   `recall_ask` 的 `nextStep` 只在 `recall_read` 真在工具面上时才提到它；工具上下文新增 additive 键
//   `recallTools`），都不在导出面上。
//   **无导出被删除 / 改名 / 改默认值**（两个入口 `src/index.js` / `src/tools/index.js` 对 0.39.0 发布包
//   `diff -q` 各自 rc=0 逐字节相同，`package.json` 的 `exports` 字段与 0.39.0 **逐字相同**）。
//   本 worktree 在**装着的 0.39.1** 上以同一个 `exportedNames()` 现量（并与真运行时 import 互证）：
//     · `.`（包根）**97 → 97**（增 0 / **删 0**）；`./tools` **60 → 60**（增 0 / **删 0**）
//       —— 源码解析与 `Object.keys(await import('erix-agent'))` = **97** /
//       `…('erix-agent/tools')` = **60** 两口径**逐数相同** ⇒ 本版导出面**零增零删**；
//     · **16 个已删名字逐条重新决定（0.39.1 现算）**：97 个与 60 个导出名里**没有一个**在 16 名单上
//       （源码解析与运行时两口径的现算在场集合两个入口都是 `[]`）⇒ 十六行全部**继续钉不在场**，
//       没有任何一个被加回来 ⇒ Z1 的「本站零消费者」结论不变。
//   故 `SURFACE_SNAPSHOT_0_39_2` 仍 = 两个 `[]`（**第十三次同形**）；常量名按命名口径改成本次依据的版本号。
//   ⇒ **只追版本号 + 重新量一遍，不放宽/不删除任何断言**（§8.27 / §8.65 先例）。
//
// **0.39.2 重量（工单 chore-261225-04 / issue #1259；重量日期 2026-12-25，依据版本 erix-agent 0.39.2）**
//   0.39.1 → 0.39.2 的整目录 diff（`diff -rq /tmp/ea-diff-0.39.2/ea391/src /tmp/ea-diff-0.39.2/ea392/src`
//   = **6 个文件 differ + 0 个新增 + 0 个删除**）：`loop/recall-runner.js`、`tools/file-tools.{js,d.ts}`、
//   `tools/notes.js`、`tools/recall-ask.js`、`tools/recall.js`；改动全在工具提示词复审（上游 #1210）
//   与 MCP 只做宿主工具源（上游 #1211，全在 `bin/`），都不在导出面上。
//   **无导出被删除 / 改名 / 改默认值**（两个入口 `src/index.js` / `src/tools/index.js` 对 0.39.1 发布包
//   `diff -q` 各自 rc=0 逐字节相同，`package.json` 的 `exports` 字段与 0.39.1 **逐字相同**）。
//   本 worktree 在**装着的 0.39.2** 上以同一个 `exportedNames()` 现量（并与真运行时 import 互证）：
//     · `.`（包根）**97 → 97**（增 0 / **删 0**）；`./tools` **60 → 60**（增 0 / **删 0**）
//       —— 源码解析与 `Object.keys(await import('erix-agent'))` = **97** /
//       `…('erix-agent/tools')` = **60** 两口径**逐数相同** ⇒ 本版导出面**零增零删**；
//     · **16 个已删名字逐条重新决定（0.39.2 现算）**：97 个与 60 个导出名里**没有一个**在 16 名单上
//       （源码解析与运行时两口径的现算在场集合两个入口都是 `[]`）⇒ 十六行全部**继续钉不在场**，
//       没有任何一个被加回来 ⇒ Z1 的「本站零消费者」结论不变。
//   故 `SURFACE_SNAPSHOT_0_39_2` 仍 = 两个 `[]`（**第十四次同形**）；常量名按命名口径改成本次依据的版本号。
//   ⇒ **只追版本号 + 重新量一遍，不放宽/不删除任何断言**（§8.27 / §8.65 先例）。
//
// **0.40.0 重量（工单 feat-261226-10 / issue #1306；重量日期 2026-12-26，依据版本 erix-agent 0.40.0）**
//   0.39.2 → 0.40.0 的整目录 diff（`diff -rq /tmp/ea040chk/package/src <装着的>/src`
//   = **6 个文件 differ + 0 个新增 + 0 个删除**）：`loop/orchestrator.js`、`loop/termination.js`、
//   `reflection/governor.{js,d.ts}`、`tools/delegation/tool.{js,d.ts}`；改动全在**扩轮额度改为由 cap 派生**
//   （上游 #1219：`maxExtensions = max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))`，缺省 cap
//   `max(maxRounds, 256)`；nearLimit 不再提前终局，终局多两个 additive 键 `extensionCount`/`maxExtensions`）
//   与子 run 预算提示词（上游 #1230），**都不在导出面上**。
//   **无导出被删除 / 改名 / 改默认值**（两个入口 `src/index.js` / `src/tools/index.js` 对 0.39.2 发布包
//   `diff -q` 各自 rc=0 逐字节相同，`package.json` 的 `exports` 字段与 0.39.2 **逐字相同**）。
//   本 worktree 在**装着的 0.40.0** 上以同一个 `exportedNames()` 现量（并与真运行时 import 互证；
//   先验装着的 `src` 对 0.40.0 发布包（tarball `shasum` = `4d7fded7d67543c3181c3d4a809bf9a7d5087c95`）
//   `diff -rq` **无输出**）：
//     · `.`（包根）**97 → 97**（增 0 / **删 0**）；`./tools` **60 → 60**（增 0 / **删 0**）
//       —— 源码解析与 `Object.keys(await import('erix-agent'))` = **97** /
//       `…('erix-agent/tools')` = **60** 两口径**逐数相同** ⇒ 本版导出面**零增零删**；
//     · **16 个已删名字逐条重新决定（0.40.0 现算）**：97 个与 60 个导出名里**没有一个**在 16 名单上
//       （两口径两入口的在场集合都是 `[]`）⇒ 十六行全部**继续钉不在场** ⇒ Z1 结论不变。
//   故 `SURFACE_SNAPSHOT_0_40_0` 仍 = 两个 `[]`（**第十五次同形**）；常量名按命名口径改成本次依据的版本号。
//   ⇒ **只追版本号 + 重新量一遍，不放宽/不删除任何断言**（§8.27 / §8.65 先例）。
// **0.40.1 重量（工单 chore-261227-02；重量日期 2026-12-27，依据版本 erix-agent 0.40.1）**
//   0.40.0 → 0.40.1 的整目录 diff（`diff -rq <`npm pack` 解包的 0.40.0 发布包>/src <装着的>/src`
//   = **8 个文件 differ + 0 个新增 + 0 个删除**：`tools/delegation/capacity.{js,d.ts}`、
//   `tools/delegation/roster.{js,d.ts}`、`tools/delegation/tool.{js,d.ts}`、`tools/index.{js,d.ts}`），
//   改动全在**脱离式后台子 + 跨进程终态上报**（上游 #1227 / PR #1228）：`./tools` 入口新增一个导出
//   `recordChildTerminal`（60 → 61）；`.` 入口 `src/index.js` 对 0.40.0 发布包 `diff -q` **rc=0**（逐字节
//   相同，97 → 97）；`package.json` 的 `exports` 字段只多了两页 `docs/host-upgrade-guide-0.40.1{,_cn}.md`。
//   本 worktree 在**装着的 0.40.1** 上以同一个 `exportedNames()` 现量（并与真运行时 import 互证；
//   先验装着的 `src` 对 0.40.1 发布包（tarball `shasum` = `b2afe6f339401e9e33e1d0377866e79eea427f3b`）
//   `diff -rq` **无输出**）：
//     · `.`（包根）**97 → 97**（增 0 / **删 0**）；`./tools` **60 → 61**（增 1 = `recordChildTerminal` / **删 0**）
//       —— 源码解析与 `Object.keys(await import('erix-agent'))` = **97** /
//       `…('erix-agent/tools')` = **61** 两口径**逐数相同**；
//     · **16 个已删名字逐条重新决定（0.40.1 现算）**：97 个与 61 个导出名里**没有一个**在 16 名单上
//       （两口径两入口的在场集合都是 `[]`）⇒ 十六行全部**继续钉不在场** ⇒ Z1 结论不变。
//   故 `SURFACE_SNAPSHOT_0_44_0` 仍 = 两个 `[]`（**第十六次同形**）；常量名按命名口径改成本次依据的版本号。
//   ⇒ **只追版本号 + 重新量一遍，不放宽/不删除任何断言**（§8.27 / §8.65 先例）。
//
// **0.44.0 重量（工单 261231-01 / issue #1347 切片 A；重量日期 2026-12-31，依据版本 erix-agent 0.44.0）**
//   0.40.1 → 0.44.0 跳了四个 minor（0.42 删 `tool-executed` 恢复行 + 正文换道、0.43 停写
//   `textPreview`/`l0facts`/`foldedPayload`、0.44 删机械折），`src/` 整目录对 0.40.1 发布包
//   （`npm pack erix-agent@0.40.1`，tarball `shasum` = `b2afe6f339401e9e33e1d0377866e79eea427f3b`）
//   `diff -rq` = **71 处 differ**（新增/删除计数未逐条分类：本张单只关心导出面上的在场集合）。
//   本 worktree 在**装着的 0.44.0** 上以同一个 `exportedNames()` 现量，并与真运行时 import 互证：
//     · `.`（包根）**97 → 108**（增 13：`INPUT_PENDING_EVENT_KIND` / `appendUserInputPending` /
//       `collectMaterializedExtIds` / `collectUnmaterializedPending` / `decodeInputPendingEvent` /
//       `encodeInputPendingEvent` / `inputPendingEventKey` / `isInputPendingEvent` /
//       `materializeMessageChannelRow` / `materializePendingInputs` / `mergeMessageChannelRows` /
//       `planPendingMaterialization` / `projectPendingInputs`，都是 store v2 messages 通道那一族；
//       **删 2**：`buildFoldNavigationRecord` / `mergeFoldNavigationRecords`（机械折随 0.44 退场），
//       本站 `portal/src` + `runner/lib` + `runner/agentd.js` + `portal/frontend/src` grep **零引用** ⇒ 本站不断）；
//     · `./tools` **61 → 61**（零增零删）；
//     · 两口径逐数相同：源码解析 **108 / 61** == `Object.keys(await import('erix-agent'))` **108** /
//       `…('erix-agent/tools')` **61** ⇒ 解析姿势没坏；
//     · **16 个已删名字逐条重新决定（0.44.0 现算）**：108 与 61 个导出名里**没有一个**在 16 名单上
//       （两口径两入口的在场集合都是 `[]`）⇒ 十六行全部**继续钉不在场** ⇒ Z1 结论不变。
//   故 `SURFACE_SNAPSHOT_0_44_0` 仍 = 两个 `[]`（**第十七次同形**）；常量名按命名口径改成本次依据的版本号。
//   ⇒ **只追版本号 + 重新量一遍，不放宽/不删除任何断言**（§8.27 / §8.65 先例）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

/** 本站**源码**的扫描面（与工单 §M1.3 逐项一致；不含 node_modules / 构建产物）。 */
const SOURCE_ROOTS = [
  'portal/src',
  'portal/test',
  'runner/lib',
  'runner/test',
  'runner/worker.js',
  'runner/agentd.js',
  'portal/frontend/src',
];

/** 本文件自己（它的清单/注释里当然有这些名字）——扫描时跳过。 */
const SELF = fileURLToPath(import.meta.url);

/**
 * 0.30.0 的「零消费者导出」名单（来源：升级指南 §2 的 15 个 + §3 的 `createAnthropicProvider`）。
 * `entry` = 指南「入口」列，也就是它挂在哪个子路径的导出面上。
 */
const ZERO_CONSUMER_EXPORTS = [
  { name: 'createCompositeToolProvider', entries: ['./tools'] },
  { name: 'createEnvModelConfigProvider', entries: ['.'] },
  { name: 'createJsonFileToolProvider', entries: ['./tools'] },
  { name: 'createStaticToolProvider', entries: ['./tools'] },
  { name: 'estimateMessagesTokens', entries: ['.'] },
  { name: 'extractL0', entries: ['.'] },
  { name: 'extractL0Fact', entries: ['.'] },
  { name: 'MESSAGE_OVERHEAD_TOKENS', entries: ['.'] },
  // 指南「入口」列唯一一个写了两个的：`.` + `./tools`（`src/tools/index.js` 与 `src/index.js` 都再导出它）
  { name: 'NOTE_VALUE_MAX_CHARS', entries: ['.', './tools'] },
  { name: 'parseReflectionSummary', entries: ['.'] },
  { name: 'parseSummary', entries: ['.'] },
  { name: 'removeRecord', entries: ['./tools'] },
  { name: 'resolveFileReadMaxBytes', entries: ['./tools'] },
  { name: 'serializeFoldedMessages', entries: ['.'] },
  { name: 'setNotesClock', entries: ['./tools'] },
  { name: 'createAnthropicProvider', entries: ['.'] },
];

/** 快照盖的版本章：这一份「导出面上有谁」是在哪个引擎版本上量的。 */
// 工单 261204-05 / Z2：重量日期 2026-12-04，依据版本 erix-agent **0.35.0**（见文件头 0.35.0 重量那节）。
// 工单 261204-07 / S7：0.36.0 追号重量（同日）——0.36.0 是**纯加法版**（只动 `compact/fold-llm.js` +
// `compact/provider-summarizer.js`，给 `error.details` 加可选预算事实，未动导出面/默认值/事件面）。
// 现验：`.` 仍 **89** / `./tools` 仍 **49**，与 0.35.0 逐字相同，16 个零消费者名仍全部不在场 ⇒ 快照仍是两个空数组。
// 工单 feat-261214-16：0.38.0 追号重量（2026-12-14）——`.` **97** / `./tools` **60**（增 8 / 增 11，删 0），
// 16 个零消费者名仍全部不在场 ⇒ 快照仍两个空数组（第七次同形）。见文件头 0.38.0 重量那节。
// 工单 chore-261214-34：0.38.1 追号重量（2026-12-14）——0.38.1 是加法版（只动 judge 相关四文件：judge 自由
// 文本跟随任务目标语言 + 可选 `reflection.judgeOutputLanguage` 叶子），导出面**零增零删**：`.` **97** /
// `./tools` **60**（源码解析与真运行时 import 两口径同数），16 个零消费者名仍全部不在场 ⇒ 快照仍两个空数组
// （第八次同形）。见文件头 0.38.1 重量那节。
// 工单 261215-01：0.38.2 追号重量（2026-12-15）——0.38.2 是加法版（新增 `run.reflection.judgePrompt` /
// `folding.context.summarizerPrompt` / `run.controlTextLanguage` 三处旋钮 + 控制文案改跟任务简报语言 +
// `reflection/l0.js` 剥离中/英预算提示后缀的修复；无删除/改名/改默认值），导出面**零增零删**：`.` **97** /
// `./tools` **60**（源码解析与真运行时 import 两口径同数；两个入口文件对 0.38.1 发布包 `diff -q` 亦各自
// rc=0），16 个零消费者名两口径仍全部不在场 ⇒ 快照仍两个空数组（第九次同形）。见文件头 0.38.2 重量那节。
// 工单 chore-261215-06 / issue #1190：0.38.3 追号重量（2026-12-15）——0.38.3 是折叠摘要器补丁（缺省输入
// 字节上限与分块整折死线按窗口/块数派生 + 注定跑不完提前收手 `details.failFast`；无删除/改名/改默认值），
// 导出面**零增零删**：`.` **97** / `./tools` **60**（源码解析与真运行时 import 两口径同数；两个入口文件对
// 0.38.2 发布包 `diff -q` 亦各自 rc=0），16 个零消费者名两口径仍全部不在场 ⇒ 快照仍两个空数组
// （第十次同形）。见文件头 0.38.3 重量那节。
// 工单 chore-261218-01 / issue #1200：0.38.4 追号重量（2026-12-18）——0.38.4 是滚动折叠分片 + 回忆检索补丁
// （超块上界的 `tool_result` 按块切成只喂摘要器的片、切不动才 fail-closed 并补报 `details.reason`/`items[]`；
// recall 能搜 `tool_result` 正文与 `tool_use` 入参、`collectRoundMessagesInRange` 行新增 `unitRanges`；
// 无删除/改名/改默认值，唯一缺省变化在 pi 扩展），导出面**零增零删**：`.` **97** / `./tools` **60**（源码解析
// 与真运行时 import 两口径同数；两个入口文件对 0.38.3 发布包 `diff -q` 亦各自 rc=0），16 个零消费者名两口径
// 仍全部不在场 ⇒ 快照仍两个空数组（第十一次同形）。见文件头 0.38.4 重量那节。
// 工单 chore-261221-01 / issue #1202：0.39.0 追号重量（2026-12-21）—— 0.39.0 的改动在折叠/摘要/历史块
// 渲染与事件面（`src/` 整目录 diff = 49 differ + 6 新增 + 3 删除；新增事实档事件
// `max_tokens_tool_use_dropped`，`RUN_TOOL_LOOP_OPTION_NAMES` 下沉到 `loop/option-names.js`；入口文件
// `src/index.js` / `src/tools/index.js` 对 0.38.4 发布包 `diff -q` 均 rc=0，`exports` 字段逐字相同），
// 导出面**零增零删**：`.` **97** / `./tools` **60**（源码解析与真运行时 import 两口径同数），16 个零消费者名
// 两口径仍全部不在场 ⇒ 快照仍两个空数组（第十二次同形）。见文件头 0.39.0 重量那节。
// 工单 chore-261225-03 / issue #1255：0.39.1 追号重量（2026-12-25）—— 0.39.1 的改动全在回忆工具提示词
// 与工具面证据（`src/` 整目录 diff = 9 differ + 0 新增 + 0 删除，上游 #1205；入口文件 `src/index.js` /
// `src/tools/index.js` 对 0.39.0 发布包 `diff -q` 均 rc=0，`exports` 字段逐字相同），导出面**零增零删**：
// `.` **97** / `./tools` **60**（源码解析与真运行时 import 两口径同数），16 个零消费者名两口径仍全部不在场
// ⇒ 快照仍两个空数组（第十三次同形）。见文件头 0.39.1 重量那节。
// 工单 chore-261225-04 / issue #1259：0.39.2 追号重量（2026-12-25）—— 0.39.2 的改动全在工具提示词复审
// 与 MCP 只做宿主工具源（`src/` 整目录 diff = 6 differ + 0 新增 + 0 删除，上游 #1210/#1211，MCP 在
// `bin/`；入口文件 `src/index.js` / `src/tools/index.js` 对 0.39.1 发布包 `diff -q` 均 rc=0，`exports`
// 字段逐字相同），导出面**零增零删**：`.` **97** / `./tools` **60**（源码解析与真运行时 import 两口径同数），
// 16 个零消费者名两口径仍全部不在场 ⇒ 快照仍两个空数组（第十四次同形）。见文件头 0.39.2 重量那节。
// 工单 feat-261226-10 / issue #1306：0.40.0 重量（2026-12-26）—— 0.40.0 的改动全在扩轮额度由 cap 派生
// 与子 run 预算提示词（`src/` 整目录 diff = 6 differ + 0 新增 + 0 删除，上游 #1219/#1230；入口文件
// `src/index.js` / `src/tools/index.js` 对 0.39.2 发布包 `diff -q` 均 rc=0，`exports` 字段逐字相同），
// 导出面**零增零删**：`.` **97** / `./tools` **60**（源码解析与真运行时 import 两口径同数），16 个零消费者名
// 两口径仍全部不在场 ⇒ 快照仍两个空数组（第十五次同形）。见文件头 0.40.0 重量那节。
// 工单 chore-261227-02：0.40.1 重量（2026-12-27）—— 0.40.1 是 delegate 脱离式后台子那一版（上游 #1227）：
// `./tools` 入口加一个导出 `recordChildTerminal`（60 → 61），`.` 入口 97 → 97（`src/index.js` 对 0.40.0
// 发布包 `diff -q` rc=0），`src/` 整目录 diff = 8 differ + 0 新增 + 0 删除（`tools/delegation/{capacity,roster,tool}.{js,d.ts}`、
// `tools/index.{js,d.ts}`），16 个零消费者名两口径仍全部不在场 ⇒ 快照仍两个空数组（第十六次同形）。
// 工单 261231-01 / issue #1347 切片 A：0.44.0 重量（2026-12-31）—— 0.42–0.44 是「messages 换道 +
// 删机械折」那一串：`.` 入口 97 → 108（增 13 个 pending/messages 通道名，删 2 个 fold-navigation 名，
// 本站零引用），`./tools` 61 → 61（零增零删）；源码解析与真运行时 import 两口径同数（108 / 61），
// 16 个零消费者名两口径仍全部不在场 ⇒ 快照仍两个空数组（第十七次同形）。见文件头 0.44.0 重量那节。
const ENGINE_VERSION_MEASURED = '0.44.0';

/**
 * **0.44.0 实测快照**：这 16 个名字里，哪些真的出现在导出面上（按入口分组）。
 * 0.31.0 起**两个入口都是空数组**（删除真落地），0.32.0（#499）、0.33.0（#530）、0.34.0（#895）与
 * 0.35.0（工单 261204-05）、0.36.0（261204-07）各在本 worktree 重新量过，**六次都是两个空数组**。
 * 0.38.0 重量（日期 2026-12-14，工单 feat-261214-16）：`.` **97** / `./tools` **60** 个导出名里
 * 没有一个在本名单上 ⇒ 十六名逐条重评后仍是「全部已删 ⇒ 继续钉不在场」，没有被加回来的 ⇒ Z1 结论不变。
 * 0.38.1 重量（日期 2026-12-14，工单 chore-261214-34）：同一手法在**装着的 0.38.1** 上再量一次，
 * `.` **97 → 97** / `./tools` **60 → 60**（零增零删，源码解析与运行时 `Object.keys` 两口径同数），
 * 16 个名字仍**一个都不在** ⇒ 结论与 Z1 一字不变（第八次同形）。
 * 0.38.2 重量（日期 2026-12-15，工单 261215-01）：同一手法在**装着的 0.38.2** 上再量一次，
 * `.` **97 → 97** / `./tools` **60 → 60**（零增零删，源码解析与运行时 `Object.keys` 两口径同数，且
 * 两个入口文件对 0.38.1 发布包 `diff -q` rc=0），16 个名字仍**一个都不在**
 * ⇒ 结论与 Z1 一字不变（第九次同形）。
 * 0.38.3 重量（日期 2026-12-15，工单 chore-261215-06）：同一手法在**装着的 0.38.3** 上再量一次，
 * `.` **97 → 97** / `./tools` **60 → 60**（零增零删，源码解析与运行时 `Object.keys` 两口径同数，且
 * 两个入口文件对 0.38.2 发布包 `diff -q` rc=0），16 个名字仍**一个都不在**
 * ⇒ 结论与 Z1 一字不变（第十次同形）。
 * 0.38.4 重量（日期 2026-12-18，工单 chore-261218-01 / issue #1200）：同一手法在**装着的 0.38.4** 上再量一次，
 * `.` **97 → 97** / `./tools` **60 → 60**（零增零删，源码解析与运行时 `Object.keys` 两口径同数，且
 * 两个入口文件对 0.38.3 发布包 `diff -q` rc=0；本版整目录 diff 是 9 个文件 differ + 0 个新增，全在
 * `compact/` 与回忆检索（`tools/recall*` / `loop/recall-runner.js`）上，另有一条只多了文件头 12 行
 * 目录注释的 `loop/orchestrator.js`），16 个名字仍**一个都不在**
 * ⇒ 结论与 Z1 一字不变（第十一次同形）。
 * 0.39.0 重量（日期 2026-12-21，工单 chore-261221-01 / issue #1202）：同一手法在**装着的 0.39.0** 上再量一次，
 * `.` **97 → 97** / `./tools` **60 → 60**（零增零删，源码解析与运行时 `Object.keys` 两口径同数，且
 * 两个入口文件对 0.38.4 发布包 `diff -q` rc=0、`exports` 字段逐字相同；本版整目录 diff 是 49 个文件
 * differ + 6 个新增 + 3 个删除，全在折叠/摘要/历史块渲染（`compact/*`、`store/*`）与事件面上），
 * 16 个名字仍**一个都不在** ⇒ 结论与 Z1 一字不变（第十二次同形）。
 * 0.39.1 重量（日期 2026-12-25，工单 chore-261225-03 / issue #1255）：同一手法在**装着的 0.39.1** 上再量一次，
 * `.` **97 → 97** / `./tools` **60 → 60**（零增零删，源码解析与运行时 `Object.keys` 两口径同数，且
 * 两个入口文件对 0.39.0 发布包 `diff -q` rc=0、`exports` 字段逐字相同；本版整目录 diff 是 9 个文件
 * differ + 0 个新增 + 0 个删除，全在回忆工具提示词与工具面证据（`loop/recall-runner.{js,d.ts}`、
 * `loop/tool-result-ttl.{js,d.ts}`、`loop/tool-surface.{js,d.ts}`、`tools/recall-ask.js`、
 * `loop/orchestrator.js`、`loop/provider-runner.js`）上），
 * 16 个名字仍**一个都不在** ⇒ 结论与 Z1 一字不变（第十三次同形）。
 * 0.39.2 重量（日期 2026-12-25，工单 chore-261225-04 / issue #1259）：同一手法在**装着的 0.39.2** 上再量一次，
 * `.` **97 → 97** / `./tools` **60 → 60**（零增零删，源码解析与运行时 `Object.keys` 两口径同数，且
 * 两个入口文件对 0.39.1 发布包 `diff -q` rc=0、`exports` 字段逐字相同；本版整目录 diff 是 6 个文件
 * differ + 0 个新增 + 0 个删除，全在工具提示词复审（`loop/recall-runner.js`、`tools/file-tools.{js,d.ts}`、
 * `tools/notes.js`、`tools/recall-ask.js`、`tools/recall.js`）上），
 * 16 个名字仍**一个都不在** ⇒ 结论与 Z1 一字不变（第十四次同形）。
 * 0.40.0 重量（日期 2026-12-26，工单 feat-261226-10 / issue #1306）：同一手法在**装着的 0.40.0** 上再量一次，
 * `.` **97 → 97** / `./tools` **60 → 60**（零增零删，源码解析与运行时 `Object.keys` 两口径同数，且
 * 两个入口文件对 0.39.2 发布包 `diff -q` rc=0、`exports` 字段逐字相同；本版整目录 diff 是 6 个文件
 * differ + 0 个新增 + 0 个删除，全在扩轮额度派生与子 run 预算提示词（`loop/orchestrator.js`、
 * `loop/termination.js`、`reflection/governor.{js,d.ts}`、`tools/delegation/tool.{js,d.ts}`）上），
 * 16 个名字仍**一个都不在** ⇒ 结论与 Z1 一字不变（第十五次同形）。
 * 本版（0.37/0.38）新增的名字（`projectCancelledRows` 与场景化的八个）**不属**本快照的观察面：
 * 它们是新增功能名，不是「16 个已删名字被加回来」——本快照只钉后者这一件事。
 * 现算结果与它不等 ⇒ 红：少了不可能（已经空了），所以红的只有一种情况——
 * **上游把名字加回来了**，那时本站在这些名字上的「零消费者」结论要重新评估（Z1 是闸门）。
 * 改这一格 = 重新评估，不是「修测试」（常量名里的版本号 = 重量依据的版本，下次升 pin 重量时同步改名）。
 */
const SURFACE_SNAPSHOT_0_44_0 = {
  '.': [],
  './tools': [],
};

// ---------------------------------------------------------------------------
// 已安装引擎：包根定位 + 导出面现算
// ---------------------------------------------------------------------------

/** 定位**装在本 worktree 里的**引擎根目录（与 `event-surface-contract.test.js` 同一手法）。 */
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
 * 从一份**包内源文件**里解析它真正 `export` 出去的名字（`export { a, b as c } from "…"` 与
 * 本地 `export const/function/class`）。不做 AST：引擎的入口文件是一张扁平的再导出表，
 * 两种形态就够；解析不到（形态变了）⇒ 返回空集，由调用方按「现算面可疑」抛错。
 */
function exportedNames(file) {
  if (!fs.existsSync(file)) throw new Error(`引擎包结构变了，找不到 ${file}`);
  const src = fs.readFileSync(file, 'utf8');
  const names = new Set();
  for (const m of src.matchAll(/export\s*\{([^}]*)\}\s*from\s*["'][^"']+["']/g)) {
    for (const part of m[1].split(',')) {
      const token = part.trim();
      if (token === '') continue;
      const aliased = token.split(/\s+as\s+/);
      names.add((aliased[1] ?? aliased[0]).trim());
    }
  }
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(m[1]);
  }
  return names;
}

const engine = engineRoot();
const engineVersion = JSON.parse(fs.readFileSync(path.join(engine, 'package.json'), 'utf8')).version;
const surface = {
  '.': exportedNames(path.join(engine, 'src', 'index.js')),
  './tools': exportedNames(path.join(engine, 'src', 'tools', 'index.js')),
};

// ---------------------------------------------------------------------------
// 本站源码：注释剥离 + 逐名扫描
// ---------------------------------------------------------------------------

/**
 * 去掉 `//` 行注释与 `/* … *\/` 块注释，**保留字符串字面量里的同形片段**。
 * 注释不是引用（本文件自己的注释里就写着 `createAnthropicProvider`）；字符串里出现才是。
 * 不追求 JS 词法完备：只处理「引号字符串 / 模板串 / 注释」三种上下文切换，够判「引用 / 不引用」。
 */
function stripComments(source) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === '\\') { out += source[i + 1] ?? ''; i += 2; continue; }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i += 1; continue; }
    out += ch;
    i += 1;
  }
  return out;
}

const SCAN_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.vue']);

/** 扫描面里的全部源文件（绝对路径）。 */
function sourceFiles() {
  const files = [];
  const walk = (target) => {
    const abs = path.join(ROOT, target);
    if (!fs.existsSync(abs)) return; // 目录被搬走 ⇒ 由下面「扫描面为空」的断言兜（不静默少扫）
    const stat = fs.statSync(abs);
    if (stat.isFile()) {
      if (SCAN_EXTENSIONS.has(path.extname(abs))) files.push(abs);
      return;
    }
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      walk(path.join(target, entry.name));
    }
  };
  for (const target of SOURCE_ROOTS) walk(target);
  return files;
}

// ⚠ 工单 261204-02 / S2：`runner/lib/vendor/**` 是**逐字收编的上游源码**（sha256 与 provenance 由
//   `runner/test/vendor-provenance.test.js` 钉），不是本站的依赖面 —— 它里面**定义**（而不是 import）
//   了上游自己的符号（例：v0.34.0 `src/tokens.js` 的 `estimateMessagesTokens`）。Z1 的靶子是
//   「本站还在依赖被上游摘掉的导出」，vendored 副本不属于这一面，故排除；排除面**只有这一层**。
const VENDOR_DIR = path.join('runner', 'lib', 'vendor') + path.sep;
const scan = sourceFiles()
  .filter((file) => file !== SELF && !path.relative(ROOT, file).startsWith(VENDOR_DIR))
  .map((file) => ({
  file: path.relative(ROOT, file),
  text: stripComments(fs.readFileSync(file, 'utf8')),
}));

// ---------------------------------------------------------------------------
// 判据 ①：零消费者（真闸门）
// ---------------------------------------------------------------------------

test('Z0 扫描面非空且覆盖工单点名的 7 个源码根（扫描面被搬走时先红在这里）', () => {
  assert.ok(scan.length >= 200, `只扫到 ${scan.length} 个源文件，扫描面可疑（应为数百）`);
  for (const target of SOURCE_ROOTS) {
    const abs = path.join(ROOT, target);
    assert.ok(fs.existsSync(abs), `扫描根不存在：${target}（搬走了就必须同步改本测，别静默少扫）`);
    assert.ok(
      scan.some((entry) => entry.file === target || entry.file.startsWith(`${target}${path.sep}`)),
      `扫描根 ${target} 一个文件都没进扫描面`,
    );
  }
  // 反向：确认剥注释真的在干活（否则 ① 会把注释里的名字也算成引用，判据变成假红）
  assert.equal(stripComments('// createAnthropicProvider\nconst x = 1;').includes('createAnthropicProvider'), false);
  assert.equal(stripComments('/* estimateMessagesTokens */ const y = 2;').includes('estimateMessagesTokens'), false);
  assert.equal(stripComments('const z = "parseSummary";').includes('parseSummary'), true);
});

test('Z1 这 16 个零消费者导出：本站源码里一个都不 import / 不引用（注释不算）', () => {
  const hits = [];
  for (const { name } of ZERO_CONSUMER_EXPORTS) {
    // 词边界：`extractL0` 不能命中 `extractL0Facts`（后者是 0.30 之后的**合法**替代品）。
    const re = new RegExp(`\\b${name}\\b`, 'g');
    for (const entry of scan) {
      const found = entry.text.match(re);
      if (found) hits.push(`${entry.file} ×${found.length} → ${name}`);
    }
  }
  assert.deepEqual(hits, [],
    '本站源码引用了上游登记的零消费者导出（它们的删除是 0.30 破坏包的一部分；'
    + '要么改用替代品，要么把这条依赖登记进 AGENTS.md 并重开这张工单）：\n' + hits.join('\n'));
});

// ---------------------------------------------------------------------------
// 判据 ②：导出面硬判据（版本章 + 「一个都不在」）
// ---------------------------------------------------------------------------

test('Z2 导出面快照盖的是**当前装着的**引擎版本（升 pin 后必须重新量一遍）', () => {
  assert.equal(engineVersion, ENGINE_VERSION_MEASURED,
    `引擎已从 ${ENGINE_VERSION_MEASURED} 升到 ${engineVersion}：`
    + '`SURFACE_SNAPSHOT_0_44_0` 与 `ENGINE_VERSION_MEASURED` 必须在新版本上**重新量**，'
    + '并重新决定这 16 个名字是「仍然已删（继续钉不在场）」还是「被加回来了（重评 Z1）」。');
});

test('Z3 这 16 个名字必须**一个都不在**导出面上（0.31.0 起是硬判据，不是快照对账）', () => {
  // 0.35.0 复核（工单 261204-05 / Z2）：本断言的**语义与实现一字未改**，只是快照在 0.35.0 上重新量过
  //（仍是两个 `[]`；本版导出面**有增有删**：包根摘 14 / 增 4，见文件头 0.35.0 那段）。
  // 上面那条 `>= 20` 故意不抄当下总数（0.35.0 实测是 `.` **89** / `./tools` **49**，见文件头），
  // 否则下次上游加导出就要跟着改断言；在这里它只负责「解析姿势没坏」。
  for (const entry of ['.', './tools']) {
    assert.ok(surface[entry].size >= 20,
      `从 ${entry} 入口只解析到 ${surface[entry].size} 个导出名，解析姿势可疑（入口文件形态变了？）`);
    const names = ZERO_CONSUMER_EXPORTS
      .filter((item) => item.entries.includes(entry))
      .map((item) => item.name);
    const measured = names.filter((name) => surface[entry].has(name)).sort();
    assert.deepEqual(measured, SURFACE_SNAPSHOT_0_44_0[entry],
      `${entry} 入口上这 16 个名字的**在场情况**与 0.44.0 实测快照（应为空）不一致：\n`
      + `  现算 = ${JSON.stringify(measured)}\n`
      + `  快照 = ${JSON.stringify(SURFACE_SNAPSHOT_0_44_0[entry])}\n`
      + '上游把名字加回来了 ⇒ 本站在这些名字上的「零消费者」结论要重新评估（Z1 是闸门）：\n'
      + '要么把新用途登记进 AGENTS.md 并重开一张工单，要么把调用点改掉；\n'
      + '⚠ 不许为了让它变绿把 Z3 改回去/删掉——它是「这 16 个名字不许出现在导出面」的唯一可执行断言。');
  }
});

test('Z4 名单自身自洽：16 个名字、无重复、入口只有 `.` / `./tools`', () => {
  assert.equal(ZERO_CONSUMER_EXPORTS.length, 16, '升级指南 §2 是 15 个 + §3 的 1 个 = 16');
  const names = ZERO_CONSUMER_EXPORTS.map((item) => item.name);
  assert.equal(new Set(names).size, names.length, `名单里有重复项：${names.join(', ')}`);
  for (const item of ZERO_CONSUMER_EXPORTS) {
    assert.ok(Array.isArray(item.entries) && item.entries.length > 0, `${item.name} 没写入口`);
    for (const entry of item.entries) {
      assert.ok(entry === '.' || entry === './tools', `${item.name} 的入口写成 ${entry}`);
    }
  }
  // `NOTE_VALUE_MAX_CHARS` 在指南里是**两个入口都有**的唯一一个（`.` + `./tools`）。
  // ⚠ 0.31.0 翻向时这两条从「快照里两边都有它」改成「**名单**里两边都挂着它 + 快照两边都有这一格
  //   （值均为空）」：同一个事实（它是唯一的两入口名字）从名单侧 + 快照结构侧**双向**钉，比原先只查
  //   快照内容更强（原先那两条在 `[]` 快照上恒假，不是「放宽」而是「换到不会随方向失效的那一侧」）。
  const twoEntry = ZERO_CONSUMER_EXPORTS.filter((item) => item.entries.length === 2);
  assert.deepEqual(twoEntry.map((item) => item.name), ['NOTE_VALUE_MAX_CHARS'],
    '两入口名字有且只有 NOTE_VALUE_MAX_CHARS 一个');
  assert.deepEqual(twoEntry[0].entries, ['.', './tools']);
  assert.deepEqual(Object.keys(SURFACE_SNAPSHOT_0_44_0).sort(), ['.', './tools']);
  assert.deepEqual(SURFACE_SNAPSHOT_0_44_0['.'], []);
  assert.deepEqual(SURFACE_SNAPSHOT_0_44_0['./tools'], []);
});
