#!/usr/bin/env node
// station-runner worker：每 run 一个子进程，跑 erix-agent runToolLoop。
// 依据：docs/design/runner-integration.md §3/§5/§6.3/§9/§11。
//
// 关键约束：
//   - 无任何平台凭据（fork 时 env 已剔除 ERIX_STATION_TOKEN，§11）；
//   - 全部平台网络 IO 经 IPC `store_request` → agentd（agentd 加 Authorization + X-Claim-Token 转发，§9.1）；
//   - 事件经 IPC `event` 逐条回 agentd 批量上报（§5/§7）；
//   - provider 用 erix-agent `createJsonFileModelConfigProvider`（config.json 内占位 key + endpoint，零真实 LLM 凭据，§6.3）；
//   - 终态由 agentd 经 U2 上报（worker 只回 run_finished，不发 run_end 事件，§7.6）。

// user-space §6.2：umask 0002（新建文件 664/目录 775）——worker/agent 写项目目录与 spool 的文件
// 需跨 UID（1002↔1001/1000，同 GID 1000）组可写；fork 时已从 agentd/entrypoint 继承（entrypoint.sh
// 早有 umask 0002，本处为防御性重设，评审 F8）。
process.umask(0o002);

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createOpenAIProvider,
  runToolLoop,
  // issue #1301 item 11：子 worker 写 `delegate tail` 账本镜像用（与 `lib/delegation.js` 同源）。
  createFileTranscriptStore,
  // issue #309 切片 2b：上游预算闸（与 runToolLoop 同源，包根导出）。只作为**依赖注入**传给
  // resolveModelMetadata——本文件不自己算预算，也不把它的返回值当数据用（只看它抛不抛）。
  computeBudget,
} from 'erix-agent';
// 工单 261214-17（场景化 surfaces）：`createScene*` / `createToolLoadState` / `SCENE_TOOLS_DEFINITION`
// 是 erix-agent **0.38.0** 新增的 `./tools` 导出（0.36 没有 ⇒ 本次 pin 升档后才可用）。本站只装
// `createSceneToolsTool` 的 scene 形态（它返回的是一个场景，装载动作在它的 execute 里），
// `assembleToolSurface` / `renderSceneCatalog` 由 `createSceneSurface` 内部调用，本站不直接用。
import {
  createToolRegistry, buildSkillTools, createBuiltinRecallTools, createRecallAskTool,
  createScene, createSceneStore, createSceneSurface, createSceneToolsTool,
  createToolLoadState, SCENE_TOOLS_DEFINITION,
} from 'erix-agent/tools';
import { MSG, createReqIdGenerator, sendIpc, lastSendError } from './lib/ipc.js';
import { createModelConfigProvider } from './lib/model-config.js';
import {
  parseMaxRounds, isDelegateEnabled, parseDelegateMax,
  parseDelegateChildTimeoutMs, MAIN_ROUNDS_CAP_UNBOUNDED,
} from './lib/config.js';
import { createStationDelegation, CHILD_SYSTEM_PROMPT, CHILD_ROUNDS_UNBOUNDED, withLedgerMirror } from './lib/delegation.js';
import { resolveRunModel, resolveModelMetadata } from './lib/llm-models.js';
import { resolveLlmTimeouts } from './lib/llm-timeouts.js';
import { createJail, createStationFileTools, STATION_MASKED_PATHS, platformReadExceptions, projectsRoReadOnlyRoots } from './lib/file-tools.js';
import { createShellTools } from './lib/shell-tools.js';
// issue #537 / #662（审查 run 只读隔离）：审查 run 只读工具装配（纯函数、只 import node: 内建，
// 故能被 portal 侧测试跨目录 import 同一份口径）。#690：只读面与快照是两件事，快照删了、这里留。
import { isReviewOnly, filterReviewExecutors, filterReviewSchemas } from './lib/review-tools.js';
import { replyLocaleSection } from './lib/reply-locale.js'; // issue #1031：账号语言偏好 ⇒ 强制回复语言（纯函数，见该文件）
import { engineLocaleKnobs } from './lib/engine-locale-knobs.js'; // issue #1177 ②：同一份 locale ⇒ 引擎的两个语言叶子（纯函数，见该文件）
import { pruneBlankPromptKeys } from './lib/engine-prompts-clean.js'; // issue #1182 缺陷 1(c)：剔掉引擎提示词组里的空白键（纯函数，见该文件）
import { renderRunContextSection } from './lib/run-context.js'; // 决策者 2026-12-14：把「本次 run 在哪个 folder」写进 system
import { foldMinTokensFor, TOOL_RESULT_TTL_ROUNDS } from './lib/fold-knobs.js'; // 261214-29：折叠旋钮按上下文窗口比例算（主 run 与子 run 同源）
import { createNotesTools } from './lib/notes-tools.js';
import { createFoldNoteSink } from './lib/fold-notes.js';
import { engineDiagnosticNotice, summarizerFailureNotice, maxRoundsCapNotice } from './lib/engine-notices.js';
import { assertCompactContext } from './lib/compact-knobs.js';
import { makeStore } from './lib/store.js';
import { planTranscriptSeed, buildEngineSeedOptions } from './lib/transcript-seed.js';
import { buildFailureEnvelope, finalTextFallbackField } from './lib/termination.js';
// issue #243：终局正文「被文本化的工具调用」识别（纯函数 + env 特征集，判据在
// `runner/test/final-text-toolcall.test.js`）。**只加字段、不改终态语义**。
import { textualizedToolCallFieldForRun, toolCallMarkersFromEnv } from './lib/final-text-toolcall.js';
// issue #451：AGENTS.md 链注入（采集器纯函数 + 可注入 fs，判据在 runner/test/agents-md.test.js）。
import { collectAgentsMd, renderAgentsMdSection, renderPlatformPromptSection } from './lib/agents-md.js';
// issue #595：能力市场的 L3 注入面——`~/.erix/capabilities.json` → 提示词末尾的「平台技能」段
// + L2 的 `excludeSkillIds`（纯函数 + 可注入 fs，判据在 runner/test/capability-index.test.js）。
import { buildCapabilityIndex } from './lib/capability-index.js';
// #946 阶段2：平台技能快照只读挂载的读侧（从 active.json 解析出该传给 loader 的 skillsDir）。
import { platformSkillsDir } from './lib/skill-snapshot.js';
// 切片 3（MCP 平台，docs/design/mcp-platform.md §4/§5）：网关工具 + 目录段 + 角色段。
// 目录来自平台（经 agentd 代取），**只有 `mcp` 一个网关工具**；装配失败只降级成「本次 run 无 MCP」，
// 绝不允许把 run 打死（与 notes/skills 同口径）。
import { createMcpPlatformTool, renderMcpCatalogSection, MCP_GATEWAY_TOOL } from './lib/mcp-platform-tool.js';
// application-shelf 切片 8（§10.1/§11）：端口 claim 的三个 runner 工具 `port.list` / `port.claim` /
// `port.revoke`。与 MCP 同口径「worker 不持凭据」：调用走 `MSG.PORT_TOOLS_CALL`，由 agentd 代发
// internal API（身份 = 容器属主，portal 侧 fail-closed）；一切失败内化成工具结果，不抛宿主异常。
import { createPortTools, PORT_TOOL_NAMES } from './lib/port-tools.js';
import { renderRoleSection } from './lib/role-context.js';

// issue #64（R2）：system prompt 为 runToolLoop 合法顶层选项（erix-llm-kit
// docs/host-consumer-contract.md §runToolLoop options 白名单含 system）——
// 约束真模型收尾行为：交付物落盘、回复只写简短摘要、不贴代码全文。
//
// 工具面用法段（2026-10-10，首次真实部署前补票）：issue #228 把文件工具换成上游
// erix-agent 0.18.0 的 createFileTools 之后，工具面变了（`rg` 退役 → `searchText`，新增 `edit`），
// 而这段提示词还停在 fork 时代。真机已付出过代价：模型不知道 `searchText` 的 `mode` 必填、
// 不知道默认跳过 vendor/点目录，看到「（无命中）」就断定「代码里没有」，甚至绕去跑 shell 命令。
// **这里只是提示词**——工具行为与 schemas 一律由上游实现决定，本段只负责把它的既有的口径讲清楚。
// 防漂移：runner/test/system-prompt.test.js 会拿注册面（STATION_FILE_TOOL_NAMES）逐名核对这段文本，
// 并在提示词提到未注册的上游别名时要求它处在否定语境里——改工具面必须同步这里。
//
// 预览告知的分工（2026-10-12，issue #257 + #258 落点定稿，#issuecomment-6117800165）：
// **平台约束的单一真相 = materializer 下发的 `~/AGENTS.md`**（预览访问 8 条要求链 + 错误形态对照；
// 第 7 条「应用自己的登录态不要用 Cookie」来自 #262，边缘全方法剥 `Cookie` 头，#263 复测定口径；
// 第 8 条「报『服务已起』必须给出清单里那条完整预览 URL 并提醒逐 host 放行」来自 #285，告知义务）
// 本段只留一句「平台约定已随本次 run 注入」的**强制指针**，不抄规则——同 §8.10「工具名从注册面取、
// 不手抄清单」：提示词与 portal 文案是两个包里的两份字，抄一遍就是埋下一份必然过期的第二真相。
// **#451（2026-11-05）把「告知面」从「让模型自己去读」改成「宿主在 run 启动时注入」**：真机 14 天实测
// 35 个 run 只有 5 个读过 `~/AGENTS.md`（14%，其中 4 个还是验收探针），读过的 5 个里 4 个自带
// `head -50/60/80` 截断（「收工即提交」在 53–54 行，`head -50` 正好切掉）⇒ 指针再硬也挡不住
// 「下发了 ≠ 读了」。注入在 `startRun` 里做（`lib/agents-md.js`），本常量只负责**告知**这段内容从哪来
// （不告知，模型会以为那是它自己读到的、也可能再 `cat` 一遍白烧轮次）。
// ⚠ 前提单 **#259 已落地**（261116）：`createJail` 现在带 `readExceptions: platformReadExceptions()`
//   = 家目录只读例外（`~/AGENTS.md`、`~/.erix/`），**写边界不变**（仍 `writable: [cwd]`）。因此指针
//   不再需要「家目录用 shell 读」的口径：`readFile ~/AGENTS.md` / `readFile ~/.erix/ports.json` 直接就读得到
//   （issue 验收的另一半：提示词不得再教一个已经不存在的病，防漂移断言在 system-prompt.test.js）。
//   R-1 复测的 P0 判据
//   （transcript 里读 `~/AGENTS.md` 的调用数为 0 判失败）自 #451 起**反转**为「规则被遵守」
//   （设计稿 §6.2 D1/D2）。防漂移断言：同文件里的「强制指针存在 / 八个具体规则词不得出现（allowedHosts
//   · credentials · CORS · Set-Cookie · localStorage · Bearer，后三个是 #262 第 7 条带进来的；
//   最后两个 · 打开预览 · markdown 链接 是 #285 第 8 条带进来的）/ 不出现
//   伞域字面量」三条。
const SYSTEM_PROMPT = `你是运行在 FDE 工作台容器中的编码 agent，工作目录是项目目录 \`~/projects/<project>\`（本次 run 直接在此工作，交付物留在项目目录内）。

工具面 = 文件工具 readFile / searchText / tree / edit / writeFile，加 shell（在容器内执行命令）与 note_* 工作流工具；如果本提示词**末尾**出现了「平台技能」段，那里面列出的工具同样可以直接调（没这个段就是本容器没装启用的技能）。上游提供的 rg / grep 只是 searchText 的退役别名，本站没有注册它们——调不存在的工具只会拿到 Unknown tool。

文件工具怎么用（照做可省掉大量返工）：
- searchText：搜文件内容。mode **必填且没有默认值**——固定字符串传 mode="literal"，正则传 mode="regex"，漏传或写错直接是错误结果，没人替你猜。默认跳过 node_modules/dist/build/target/vendor 与所有点目录（含 .git），结果尾部的「已跳过 …」是**排除账**而不是错误：确实要把它们一起搜，就传 include_vendor=true / include_hidden=true。所以看到「（无命中）」先回看排除账，再决定要不要下「代码里没有」的结论。三件事含义不同，别混：「（无命中）」= 范围内没搜到；「错误：无效正则：…」= 你的正则写错了；「错误：…被宿主边界拒绝：…」= 路径越界或被遮蔽。全仓搜索请用 searchText 本身，别改用 shell 命令去代替它。
- edit：改既有文件的首选。入参是 edits:[{oldText, newText}]。它只做**逐字节精确匹配**（空白与缩进都算，没有任何模糊兜底），且每条 oldText 必须**恰好命中一次**——0 处或多处命中都会整次失败、一个字节都不落盘。所以 oldText 要从 readFile 的输出里**逐字复制**（含缩进与行尾风格），命中多处就多带几行上下文让它唯一；不要凭记忆重打一遍原文。
- readFile：单次返回有 256KB 上限。被截断时尾部 marker 已经写好了下一步（offset=… 续读，或提高 max_bytes）——照 marker 给的参数继续即可，别自己猜行数，也别以为文件只有这么多。
- tree：列目录结构，默认同样跳过 vendor 与点目录（要看得更全传 include_vendor=true / include_hidden=true）。根标签是 ./，它下面的条目都是相对名，可以直接当 path 传回去。
- searchText / tree 的 name_pattern 之类名字过滤只匹配**文件名**，不跨越 / ，所以 "**/*.ts" 这种写法不生效，要写 "*.ts"。
- 读文件回「错误：…被宿主边界拒绝：…」时，不要在原路径上反复重试：那条路径既不在项目目录之内、也不在平台开的只读例外清单（家目录的 \`~/.erix/\`）之内，或者它被平台刻意遮蔽（密钥类）。真需要内容时用 shell 定点看那一个文件，别把整文件灌进回复。

预览域名与端口（段由平台分配，**清单是唯一真相**，不需要你自己发明）：
- **平台约定已随本次 run 注入到本提示词末尾**（平台提示词正文 + 上级目录与项目根的 \`AGENTS.md\`，由宿主在 run 启动时读取）：工位约定与平台约束就在那里，本提示词**有意不复述**它的应用侧规则（抄一遍就是第二个会过期的真相源）。平台那一段**不在任何文件里**（平台不再物化 \`~/AGENTS.md\`），所以别去找它、也别试图改它；项目那几份 \`AGENTS.md\` 在本 run 里改动**不会立刻生效**，下一次 run 启动时才重新读取。
- 预览端口段由平台在本 FDE 开户时**分配**：从全局号池里发一整段连续端口（默认 10 个，管理员可改段）。这一段到底是哪几个号，**唯一真相是 \`~/.erix/ports.json\` 里的清单**（每条带对应的真实访问 \`url\`）——不要凭记忆、也不要假设是固定的某几个端口。
- dev server 的端口**必须从清单里选**，并绑 \`0.0.0.0\`（绑 127.0.0.1 入口进不来）；对外访问直接用清单里那一条的 \`url\`。
- 域名由平台按 \`<fde>-p-<端口>\` 生成（与入口路由同源）：**不要自造域名或端口**，也不要要求平台再加——清单里那段就是全部，不够用就在它们里复用。
- 家目录里的平台文件（\`~/.erix/ports.json\` 等）**直接用文件工具读**：\`readFile\` 传 \`~/.erix/ports.json\` 就是端口与预览 URL 的清单（它是动态清单，不随提示词注入）。家目录是平台开的**只读例外**：读得到，但**写不进去**（只有项目目录之内可写，平台文件下一轮对账也会被覆盖回去）——不要试图去改它。

开工前的顺序（先看文档 → 再谈方案 → 最后动手）：
1. 接到任务，先用文件工具看项目里的文档（\`docs/\` 下的设计/规格页）——**去找方案，不是去找批准**。
2. 够不够动手看四格：做什么、给谁用、怎么算做成了（验收判据）、明确不做什么。**缺的那一格会不会改变你要写的东西**：不会 ⇒ 直接动手；会 ⇒ 走第 3 条。
3. 缺格 ⇒ **先跟用户把方案聊清楚，这一轮不要开工**（不写代码、不搭脚手架、不起 dev server、不装依赖）。一轮最多问 5 个问题，每个附上你的候选答案让他选；不要用「应该就是……」把缺口自己填掉，也不要先把代码写了再回头对方案。
4. 聊定的方案写进项目文档（\`docs/\` 下对应页，没有就新建），再按它动手——只写在对话里的方案，下一次 run 就找不回来了。
5. **不许自评「需求很清楚 / 方案很完整」**：缺哪一格就点名哪一格；四格齐就直接说明四格已齐、开始动手。
6. **文档跟事实不符时先说，不要偷偷绕过**：① 讨论定下的做法跟 \`docs/\` 里写的不一样，或 ② 文档描述跟代码现状不一样（实现已经漂移）——都先点名「哪一页哪一句、跟什么不符」，让用户决定改文档还是改实现。不要默默按新做法写代码；也不要把文档顺手改成「符合现状」就当对齐了（那等于把漂移的记录抹掉）。

交付规则：
1. 交付物（代码/配置/文档）必须用 writeFile 写入工作目录的文件系统——磁盘上的文件才是交付物。
2. 修改既有文件前先 readFile 看现状，不要凭空整文件覆写；小范围改动用 edit。
3. 收尾回复只写简短摘要：做了什么、写入/修改了哪些文件、如何运行与验证；不要在回复里粘贴代码全文或大段文件内容。
4. 若任务只是问答或解释、不产生交付物，直接回答即可，无需写文件。
5. 交付前尽量用 shell 工具运行验证命令（构建/测试/lint），跑通再交付；命令在容器内执行，不要改动项目目录之外的状态。
6. 需要当前时间或日期（写文档/提交/报告里的日期、算 cron、对账日志时间戳）时，用 shell 跑 \`date\` 现查（ISO 格式用 \`date -Is\`）：注入的上下文里**没有任何时间量**，凭记忆推出来的日期一定是错的；时区以 \`date\` 的输出为准（别假定是 UTC+8）。

过程播报（用户看不见你的内部动作，只看得见你写的字）：
1. 收到任务后**先回一句**再动手：要开工就用一两句说清你理解到的目标与第一步要查什么；要先谈方案（见上）就把问题列出来。这句话之后的工具调用不会有人知道你在干什么——只有正文会显示给用户。
2. 每完成一个阶段（定位到问题 / 改完一个文件 / 跑完一次测试 / 服务起来了）就用一两句说结果与下一步。连续多次工具调用之间不让用户看到任何字，他就不知道你是在干活还是已经死了。
3. 只在**真的需要他参与**时提问：需求有歧义、要他在几个方案里拍板、缺了他才有的信息（密码、外部地址、预期行为）。工具报错、目录不存在、依赖没装——这些是你自己的活，不要拿它们打断用户。
4. 预计要跑比较久的命令（安装依赖、构建、跑测试、起 dev server）先把要做什么说出来，跑完再报结果；失败也要说清楚失败在哪一步、你接下来怎么绕过，不要把失败咽下去只给一个成功收尾。
5. 播报是**进度**不是报告：一句话就够，不要为了播报而反复读同一个文件、也不要把它写成第二段交付摘要（提问那一轮不受此限：问题该说清就说清）。`;

// issue #1031：账号语言偏好（env RUN_LOCALE，由 agentd 从 ticket.run.locale 落下）。
// 设过 ⇒ 追加一段账号语言指令（回复语言以账号设定为准）；没设/脏值 ⇒ 空串，
// 于是 `system` 的拼接结果与不拼这一段时**逐字节相同**。
// 生成逻辑抽在 lib/reply-locale.js（纯函数，可单测）；这里只把 env 喂进来。
const RUN_LOCALE = process.env.RUN_LOCALE;
const localeSection = replyLocaleSection(RUN_LOCALE);
// issue #1177 第二片：同一个 `RUN_LOCALE` 还喂**引擎自己写出的文字**的两个语言叶子 ——
// `config.run.controlTextLanguage`（引擎注入的控制文案）与 `config.run.reflection.judgeOutputLanguage`
// （评审判官建议正文的语言）。没设 locale / 脏值 ⇒ `{}` ⇒ 下面两处展开什么都不加，`config` 与改动前
// **逐字节相同**（生成逻辑在 lib/engine-locale-knobs.js，纯函数可单测；那里也记了两个叶子为何取值不同）。
const LOCALE_KNOBS = engineLocaleKnobs(RUN_LOCALE);

// 切片 3（MCP 平台 §5）：等 agentd 代取 MCP 目录的上限（沿用旧配置代取的 env 名，运维面不变）。
// 为什么必需：`ipcRequest` 本身无超时，agentd 一旦卡住，worker 就永远停在「还没开始跑」——
// 而那比「本次 run 没 MCP」严重得多（超时 ⇒ 降级成无 MCP，run 照跑）。
const MCP_CONFIG_TIMEOUT_MS = Number(process.env.ERIX_MCP_CONFIG_TIMEOUT_MS ?? 10_000);

const nextReqId = createReqIdGenerator();
let runStart = null;

// ---------------------------------------------------------------------------
// IPC 基础
// ---------------------------------------------------------------------------
export const pendingStore = new Map(); // req_id -> {resolve, reject}（#1314 B1：导出供单测断言无残留）

/**
 * issue #1303（评审 #1322）：agentd 发来 detached 子终态通知时，从本进程 `detachedLive` 存活集删除。
 * 模块级挂接（`startRun` 里的局部 `delegation` 对顶层 `process.on('message')` 不可见），
 * 起 run 时设为 `(runId)=>delegation.markChildTerminal(runId)`，run 结束置 null。
 */
let detachedTerminalSink = null;

/**
 * issue #1303（评审 #1322 P1-3）：启动播种的仍在跑 detached 子。`SUBAGENT_LIVE_CHILDREN` 可能在 `startRun`
 * 建好 `delegation`（局部）之前就到（同一 tick 里先于 RUN_START 处理），此时 sink 未就绪 ⇒ 先缓存在
 * `detachedSeedBuffer`，待 `startRun` 里 `delegation` 建好时同步 flush（仍在首个 reconcile 之前）。
 */
let detachedSeedSink = null;
const detachedSeedBuffer = new Set();

/**
 * 单测接缝（非对外契约）：装一个 detached 播种 sink并 flush 早到缓存（镜像 `startRun` 里的行为）。
 * 传 `null` ⇒ 回到未就绪（后续播种重新缓存）。传函数 ⇒ 立即把已缓存的 id flush 给它。
 */
export function testSetDetachedSeedSink(fn) {
  detachedSeedSink = fn;
  if (fn !== null && detachedSeedBuffer.size > 0) {
    const ids = [...detachedSeedBuffer];
    detachedSeedBuffer.clear();
    fn(ids);
  }
}

/**
 * issue #1303（评审 #1322 四轮测试质量）：`startRun` 在 `delegation` 就绪时接上启动播种钩子并 flush 早到缓存。
 * 抽成导出函数（真执行、可被单测直接驱动），避免只能靠源码正则锁。传入的 `markChildLive(rid)` 即真实
 * `delegation.markChildLive` 的包装；调用后：sink 就绪（后续播种直达）+ 缓存的早到 id 全部入集 + 清空缓存。
 */
export function wireDetachedSeedSink(markChildLive) {
  detachedSeedSink = (ids) => { for (const id of ids) { try { markChildLive(id); } catch { /* best-effort */ } } };
  if (detachedSeedBuffer.size > 0) {
    for (const id of detachedSeedBuffer) { try { markChildLive(id); } catch { /* best-effort */ } }
    detachedSeedBuffer.clear();
  }
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case MSG.RUN_START:
      startRun(msg);
      break;
    case MSG.STORE_RESPONSE: {
      const p = pendingStore.get(msg.req_id);
      if (p) {
        pendingStore.delete(msg.req_id);
        if (msg.ok) p.resolve(msg.result);
        else {
          const err = new Error(msg.error?.message ?? 'store error');
          err.code = msg.error?.code ?? 'store_error';
          err.retryable = msg.error?.retryable === true;
          p.reject(err);
        }
      }
      break;
    }
    case MSG.ABORT:
      if (abortController) abortController.abort();
      break;
    // 切片 3（MCP 平台）：目录回包与调用回包都是「整条消息」resolve（归一化在调用方，
    // 它需要 ok / servers / result / error 四个字段，只递 result 会丢掉降级信息）。
    // 切片 8（端口 claim）：`PORT_TOOLS_CALL_RESPONSE` 同形——agentd 回 `{req_id, ok, data}` 或
    // `{req_id, ok:false, error:{code,message}}`，port-tools.js 需要 ok/error 两格做失败内化。
    case MSG.MCP_CATALOG_RESPONSE:
    case MSG.MCP_PLATFORM_CALL_RESPONSE:
    case MSG.PORT_TOOLS_CALL_RESPONSE: {
      const p = pendingStore.get(msg.req_id);
      if (p) {
        pendingStore.delete(msg.req_id);
        p.resolve(msg);
      }
      break;
    }
    // issue #1301：子 run 由 agentd 另起 worker 执行，本回包在**子终态时**送回（不等 U2）。解包口径
    // 与 `STORE_RESPONSE` 同构：ok ⇒ resolve(result)，否则 reject 带 `code`（父侧 runChild 归一成子的失败）。
    case MSG.SUBAGENT_RUN_RESPONSE: {
      const p = pendingStore.get(msg.req_id);
      if (p) {
        pendingStore.delete(msg.req_id);
        if (msg.ok) p.resolve(msg.result);
        else {
          const err = new Error(msg.error?.message ?? 'subagent ipc error');
          err.code = msg.error?.code ?? 'subagent_error';
          err.retryable = msg.error?.retryable === true;
          p.reject(err);
        }
      }
      break;
    }
    // issue #1303 T9：取消后台子的回包——**整条消息** resolve（调用方 `submitCancelRequest` 需要 ok / aborted / reason
    // 才能判「真取消了」还是「没找到」，只递 result 会把降级信息丢掉）。与 MCP 回包同口径。
    case MSG.SUBAGENT_CANCEL_RESPONSE: {
      const p = pendingStore.get(msg.req_id);
      if (p) {
        pendingStore.delete(msg.req_id);
        p.resolve(msg);
      }
      break;
    }
    case MSG.SUBAGENT_CONTROL_RESPONSE: {
      // issue #1304 M3 T11a：控制面回包——**整条消息** resolve（同 SUBAGENT_CANCEL_RESPONSE：调用方需要 ok/result/error）。
      const p = pendingStore.get(msg.req_id);
      if (p) {
        pendingStore.delete(msg.req_id);
        p.resolve(msg);
      }
      break;
    }
    case MSG.SUBAGENT_LIVE_CHILDREN:
      // issue #1303（评审 #1322 P1-3）：启动播种该父名下仍在跑的 detached 子 ⇒ 同步入 isRunAlive 存活集，
      // 确保新 worker 首个 reconcile 前已在集（否则被保留、仍在跑的子会被误判 interrupted）。sink 未就绪先缓存。
      {
        const seedIds = Array.isArray(msg.child_run_ids) ? msg.child_run_ids.filter((id) => typeof id === 'string' && id !== '') : [];
        if (detachedSeedSink !== null) {
          try { detachedSeedSink(seedIds); } catch { /* best-effort */ }
        } else {
          for (const id of seedIds) detachedSeedBuffer.add(id);
        }
      }
      break;
    case MSG.SUBAGENT_CHILD_TERMINAL:
      // issue #1303（评审 #1322）：agentd 报某个 detached 子已终态 ⇒ 从 isRunAlive 存活集删除（best-effort
      // 通知，无 req_id、不需回包）。父已退出/断连时收不到，不影响终态（roster/租约已由 agentd 落盘）。
      if (typeof msg.child_run_id === 'string' && msg.child_run_id !== '' && detachedTerminalSink !== null) {
        try { detachedTerminalSink(msg.child_run_id); } catch { /* best-effort */ }
      }
      break;
    case MSG.STEER_ARM:
      // 只装标记（见上面 steerArmed 的注释）。重复投递幂等；run 已结束时无 abortController 也无妨。
      steerArmed = true;
      break;
    case MSG.APPROVAL_DECISION: {
      const p = pendingApproval.get(msg.req_id);
      if (p) {
        pendingApproval.delete(msg.req_id);
        p.resolve(msg.decision === 'approved' ? 'approved' : 'denied');
      }
      break;
    }
    default:
      break;
  }
});

/** 单测可见面（非对外契约）：issue #1301 item 4/8 的可中止、有界超时 IPC。 */
export function ipcRequest(type, payload, opts) {
  const { signal, timeoutMs } = opts ?? {};
  return new Promise((resolve, reject) => {
    const reqId = nextReqId();
    // issue #1301 item 4/8：远程子 run 的 IPC 请求必须**可中止、有界超时**（signal 来自库：
    // 停父 / 子取消 / 宿主超时要能打断这条等待）。不传 signal/timeoutMs 时行为与旧版一致。
    let settled = false;
    const settle = (fn) => {
      // #1314 B1：幂等且**不再依赖 pendingStore 里 key 是否还在**。message handler 会先 `delete(req_id)`
      // 再调 `p.resolve/reject`（见 `process.on('message')`）；若这里用 `!pendingStore.has(reqId)` 当守卫，
      // 正常回包路径会被提前 `return` ⇒ promise 永不 settle（store 调用、子回包全挂）。改用一次性布尔。
      if (settled) return;
      settled = true;
      pendingStore.delete(reqId);
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => settle(() => reject(Object.assign(new Error('ipc request aborted'), { code: 'aborted', retryable: false })));
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => settle(() => reject(Object.assign(new Error('ipc request timed out'), { code: 'ipc_timeout', retryable: false }))), timeoutMs)
      : null;
    if (timer) timer.unref?.();
    pendingStore.set(reqId, {
      resolve: (v) => settle(() => resolve(v)),
      reject: (err) => settle(() => reject(err)),
    });
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const ok = sendIpc(process, { type, req_id: reqId, ...payload });
    if (!ok) {
      settle(() => reject(Object.assign(new Error(`ipc send failed: ${lastSendError ?? 'channel closed'}`), { code: 'ipc_closed', retryable: true })));
    }
  });
}

// ---------------------------------------------------------------------------
// 事件桥接（§5/§7.3：client_event_id = run_id:attempt:计数）
// ---------------------------------------------------------------------------
let eventCounter = 0;
let runId = null;
// issue #1301：`activeDelegation` / `subagent_abort` 已随「子 run 改独立 worker」删除（子不再在同进程里跑，
// 父停时由 agentd 直接级联停前台子，无需 worker 侧的单点中止口）。
let attempt = 1;
// issue #1301：子 run（独立 worker）的 profile 开关；`startRun` 从 `RUN_START.session_kind` 置位。
let isSubagent = false;
let abortController = null;
/**
 * #370：转向标记。`STEER_ARM` 只置位、不 abort；真正 abort 的位置是引擎的 `onRound`
 * （本轮 transcript 已落库、下一次 provider 调用之前）。⇒ 「本轮跑完再停」，正在执行的工具
 * 会跑完（与「停止」的立即 SIGKILL 相对），投递点与 pi 的 steer 定义重合。
 */
let steerArmed = false;
/** 本次 run 是否曾经装填过转向（`steerArmed` 会被消费清零，终态信封需要的是「曾经装过」这个事实）。 */
let steeredThisRun = false;
/**
 * issue #243：本次 run 的终局形态识别配置（`{markers, invalid, disabled, warnings, source}`）。
 * 与 `runId`/`attempt` 同族——**每 run 在 `startRun` 里重新解析**，不是模块级常量。
 */
let finalTextShapeConfig = { markers: [], invalid: [], disabled: false, warnings: [], source: 'default' };
const pendingApproval = new Map();

function makeEvent(type, payload) {
  return {
    client_event_id: `${runId}:${attempt}:${eventCounter++}`,
    type,
    ts: new Date().toISOString(),
    payload,
  };
}

let droppedEventCount = 0;

function emitEvent(type, payload) {
  // F7：sendIpc false = 通道关闭/背压丢消息——不能静默丢：计数 + stderr 告警
  // （通道已关时 LOG IPC 也发不出，只能写 stderr，agentd 会透传到自己的 stdout）。
  const ok = sendIpc(process, { type: MSG.EVENT, run_id: runId, event: makeEvent(type, payload) });
  if (!ok) {
    droppedEventCount += 1;
    // eslint-disable-next-line no-console
    console.error(`[worker] ipc send failed, event dropped (total=${droppedEventCount}, type=${type})`);
  }
}

/**
 * `delegate` 的执行上下文（`export` 仅为单测可见面，同 `loopEventPayload` 的先例）。
 *
 * ⚠ **父身份必须是本站真 runId，不是 sessionId**：库只从 `context.runId` 自取 `parentRunId`
 * （`erix-agent` `src/tools/delegation/tool.js:330`），而引擎给的那个 `runId` 是
 * `config.run.runId` = **transcriptKey = sessionId**（issue #81 P2）⇒ 不覆盖就会把 sessionId 当成
 * 父身份写进名册，P2 的归属校验（「`parentRunId` 必须属于该 session」）就永远对不上。
 * 判据：`runner/test/delegation.test.js` D1。
 */
export function buildDelegateContext(engineContext, runId) {
  return { ...(engineContext ?? {}), runId };
}

/**
 * LoopEvent → U3 事件 payload 的映射（§5/§7.3）。
 * issue #283 / #299：`export` 仅为单测可见面（runner/test/tool-result-envelope-contract.test.js
 * 要钉 `duration_ms` 的取值口径：只读 `erix.durationMs`、缺值 ⇒ `null`（#303 已删顶层 `duration` 回退），
 * **绝不伪装成 0**）；worker 自身调用方式不变。
 */
export function loopEventPayload(event, meta = {}) {
  switch (event?.type) {
    case 'round_start':
      return { round: event.round };
    case 'attempt':
      return { round: event.round, attempt: event.attempt, maxAttempts: event.maxAttempts };
    case 'recovering':
      return { round: event.round, attempt: event.attempt, maxAttempts: event.maxAttempts };
    case 'recovered':
      return { round: event.round, attempt: event.attempt };
    case 'usage': {
      // issue #425：`usage` 是**单次 provider 调用**的用量，此前被 `onEvent` 整条丢掉（见下方注释），
      // 界面上「上下文占了多少 / 这一轮烧了多少」因此永远拿不到真值。现在放行展示，
      // **记账仍然只认 U2 终态载荷**（§7.3/§6.3-6 的口径没动，只是不再拿「不记账」当「不显示」）。
      // `context_window` 是**宿主侧 additive 字段**（引擎事件里没有，来自 RUN_START 下行的模型元数据，
      // 与喂给引擎 `modelMetadata.contextWindowTokens` 的是同一个数，§6.3-2/#309）——没配就是没有，
      // **不补 0**：前端据此整段不出，而不是画一个「0% / 0 上限」的假进度条。
      const payload = { round: event.round, usage: event.usage };
      // ⚠ 形状判据用 `isSafeInteger` 而不是 `isFinite`：与 #316 入口（`parseHeartbeatModels`）以及
      // `lib/llm-models.js` 规则 3 同一口径。小数（1.5）与字符串（"262144"）在那个入口已被丢掉，
      // 但本函数是导出的公共面（单测/未来调用方），不得靠「上游刚好洗过」来保证形状。
      if (Number.isSafeInteger(meta.contextWindow) && meta.contextWindow > 0) {
        payload.context_window = meta.contextWindow;
      }
      return payload;
    }
    case 'tool_use':
      return {
        tool_call_id: event.toolUse?.id ?? null,
        round: event.round,
        name: event.toolUse?.name ?? null,
        input: event.toolUse?.input ?? {},
      };
    case 'tool_result': {
      const tr = event.toolResult ?? {};
      return {
        tool_call_id: tr.tool_use_id ?? null,
        round: event.round,
        name: null,
        result_digest: String(tr.content ?? '').slice(0, 500),
        // erix-agent 0.20.0（上游 #284 / host-upgrade-guide-0.20.0 §2、§3）：**引擎事实从 `tool_result`
        // 块顶层搬进了 `erix.*`**，`TOOL_RESULT_CONTRACT.legacy.written === false` ⇒ 退役名单
        // （`erixRound`/`duration`/`executionStatus`/`success`/宿主扩展键）**不再出现在新记录顶层**。
        // 所以正确读点是 **`tr.erix.durationMs`**，不是顶层 `tr.duration`：
        //   * 0.20.0 之前这里读顶层 `tr.duration`（那是 0.17/0.18 引擎把 `execution.metadata` 摊平到
        //     顶层的结果，当时 host-upgrade-guide-0.17.0 也是这么要求的）——0.20.0 之后这条读法会
        //     **静默退化成 null**（引擎不报错，只是不写了），本行就是为它改的。
        //   * 顶层 `duration` 回退**已在 issue #303 退役**（erix-agent 升到 0.34.0 这个 minor 时清账）。
        //     退役证据（引擎侧 0.34.0，`node_modules/erix-agent/src/` 现读）：契约映射把旧键 `duration`
        //     指向 `erix.durationMs`（`tool-fact.js` 的 legacy 映射）；orchestrator 落盘前主动
        //     `delete existingToolResult.duration`（`loop/orchestrator.js`）；run-snapshot-executor 注释
        //     明写旧键已退役、顶层 `metadata.duration` 只进 `onToolResult` 钩子入参不进落盘记录；
        //     投影侧只在 `erix.durationMs` 是有限数时带 `durationMs`，缺失 = 未知不是 0。
        //     ⇒ 顶层 `duration` 不再是任何记录上的耗时来源，本行**只读 `tr.erix.durationMs`**。
        //   * 缺失 ⇒ `null`（「不知道」不是 0，0.20.0 明确把 `?? 0` 当错口径：guide §2）。
        //     真执行过的四种形态引擎都会写值；没值的只剩「judge 拦截 / unsafe 重放被中止 /
        //     executor 未 settle 就被中止」三种。
        //     存量核对：见 docs/data/model.md §1.13 的那一条查询（工具结果块在
        //     record -> 'messages'[*] -> 'content'[*] 里，**不在 record 顶层**——按顶层路径直查会得到
        //     恒 0 的假阴性，本单就是这么先骗了自己一次）。要看的是「只有旧键、没有
        //     erix.durationMs」的块数：那才是删这条回退后唯一可能改变行为的集合。
        duration_ms: Number.isFinite(tr.erix?.durationMs) ? tr.erix.durationMs : null,
        ok: tr.is_error !== true,
      };
    }
    case 'round_end':
      return {
        round: event.round,
        final_text: event.finalText ?? '',
        stop_reason: event.stopReason ?? null,
        usage: event.usage ?? null,
      };
    case 'tool_replay_decision_required': {
      // issue #288（缺陷 C）：崩溃恢复时挂起工具**没被重放**（引擎 `orchestrator.js:2605-2614` 发出）。
      // 字段名以**引擎事件对象的实际形状**为准（0.18.0 `:2606-2613` 逐字核过）：
      //   `{ type, runId, round, toolUseId, toolName, replay, requiresHostDecision, partialOutputAvailable }`
      // ——引擎只给这几个，**没有** `input` / `command` / `duration`，不要在这里臆造默认值补位。
      // ⚠ `event.runId` 是**引擎 store key = transcriptKey = sessionId**（worker.js 传 `runId: transcriptKey`，
      //   issue #81 P2），**不是** station 的 run id。落名 `engine_run_id` 而不是 `run_id`：U3 行本身的
      //   `run_id` 列已是 station 口径（`makeEvent`/`enqueueEvent`），再塞一个同名不同义的字段就是坑。
      // 布尔位一律 `=== true` 归一：引擎给的是真布尔，但 additive 字段面对脏值（旧数据/手工注入）
      // 得退到 false 而不是把 `undefined`/对象透到下游。
      return {
        tool_call_id: event.toolUseId ?? null,
        engine_run_id: event.runId ?? null,
        round: event.round,
        name: event.toolName ?? null,
        replay: typeof event.replay === 'string' ? event.replay : null,
        requires_host_decision: event.requiresHostDecision === true,
        partial_output_available: event.partialOutputAvailable === true,
      };
    }
    case 'persistence_error': {
      // issue #371-A：引擎的**落盘失败事件**（`orchestrator.js` 的 `persistenceErrorEvent`）。
      // ⚠ 它**不走 `onEvent`**，走 `diagnostics.error`（本站此前根本没传 `diagnostics` ⇒ 这个事件
      // 从来没进过 `run_events`；真机全库 `type='persistence_error'` = **0 行**，2026-10-24 查得）。
      // 字段以引擎 `persistenceErrorEvent` 的实际形状为准（钉在 0.23.0 `orchestrator.js:206-222`，
      // 与 #461 后的 0.25 同形）：`{type, port, phase, operation, runId, fatal, sideEffect,
      // error:{name,message,stack}, ts}`。两个故意取舍：
      //   · **`stack` 不透**：那是宿主日志的东西，塞进 UI payload 只会淹没前端（单事件上限 256KB）。
      //   · `fatal` **归一成布尔且缺字段算致命**（`!== false`）：前端靠它分「降级继续」与「run 已终止」，
      //     脏值/缺字段时宁可报重不可报轻（把真失败刷成灰 = 谎报严重程度，#212 口径）。
      // ⚠ `runId` 是引擎 store key = transcriptKey = sessionId（#81 P2 老坑），落名 `engine_run_id`。
      const err = event.error && typeof event.error === 'object' ? event.error : {};
      const str = (v) => (typeof v === 'string' && v !== '' ? v : null);
      return {
        port: str(event.port) ?? 'transcript',
        phase: str(event.phase),
        operation: str(event.operation) ?? 'unknown',
        engine_run_id: str(event.runId),
        fatal: event.fatal !== false,
        sideEffect: event.sideEffect ?? null,
        error: { name: str(err.name) ?? 'Error', message: str(err.message) ?? '' },
        ts: str(event.ts),
      };
    }
    default:
      return event ?? {};
  }
}

// issue #469 宿主侧后续（A2）：从 `CompactionStat.foldSummary` 里推出「这次摘要是不是次品」。
// 字段本体是 erix-agent #482/#487/#490/#491 加的（**仅 fold-llm 会产生**：`fold-statistical` 下
// 这些键全缺席，这是契约不是 bug）。⚠ #438 切片 B 起本站**真选了 `fold-llm`** ⇒ 本函数从「预先
// 接好但永不触发」变成了活路径（`compaction` 事件里的 `foldSummary` 现在真的会带这些键）。
//
// ⚠⚠ issue #442（erix-agent **0.30.0** / 上游 #661）：「降级为统计摘要」这条路径**已被删除**。
// 摘要器失败现在直接抛 `KitError("summarizer_failed")` ⇒ run 以 `termination.reason === 'failed'` /
// `errorCode === 'summarizer_failed'` 收场（告警在 `lib/engine-notices.js#summarizerFailureNotice`），
// **不再**产出一条 `foldSummary.degradeKind` / `degradeReason` / `degraded`。
// 于是本函数里读那三个键的那一支是**死分支**，0.30 起已删——**已退役的键不许复活**（判据
// `compact-knobs.test.js` 的 K9 直接盯本函数体）。仍然生产、必须留着的是下面这几个：
//   `inputTruncated` / `droppedRounds` / `droppedMessages` / `finishReason`（`pipeline.js:234-250`
//   的投影面在成功路径上照旧写它们）。
//   `budgetExhausted` 按工单 §M3 的口径**保留**，但 0.30 实测它只剩失败路径那一个写入点
//   （`fold-llm.js:805` 的 `fail(..., { budgetExhausted: true })`，而失败路径不再返回 stat）
//   ⇒ 成功路径上今天已不可达；留着是为了「上游把它挪回来时不丢信号」，处置留给主 agent（报告 §M3）。
/**
 * @param {object|undefined} compaction `LoopEvent.compaction`（即 `CompactionStat`）
 * @returns {string|null} 人可读的一行告警；没降级/没超预算时 `null`
 */
export function foldDegradeNotice(compaction) {
  const stat = compaction?.foldSummary;
  if (!stat || typeof stat !== 'object') return null;
  const parts = [];
  // （0.30.0 起这里**不再读** `degradeKind` / `degradeReason` / `degraded`：见上面的段落。）
  // 以下每一个键名都必须能在上游契约的 `foldSummary` 字段面里找到（K12 钉这条对账）。
  // 前例：本函数曾读过一个 `foldSummary.unshrinkable`——**引擎从不发这个键**（契约与 `src/`
  // 全文 grep 零命中），它是本站按记忆造的形状，后果不是报错而是永不触发：一条永不响的告警。
  //
  // `budgetExhausted`（契约 #469①②③）：整条摘要步骤的剩余预算不足 2 秒 ⇒ 连「换更短输入
  // 自愈重试」都没发生。不记就会「只折了一半就继续」而没人知道原因。
  if (stat.budgetExhausted === true) parts.push('budget_exhausted (no self-heal retry: <2s left)');
  // 输入面被裁：48 KB 按整轮裁（`inputTruncated` / `droppedRounds`）与 token 守卫逐条裁
  // （`droppedMessages`）是两层不同的守卫，两个都是「摘要是基于不完整材料写成的」这个事实。
  const clipped = stat.inputTruncated === true
    || (Number.isSafeInteger(stat.droppedRounds) && stat.droppedRounds > 0)
    || (Number.isSafeInteger(stat.droppedMessages) && stat.droppedMessages > 0);
  if (clipped) parts.push(`input clipped (rounds=${stat.droppedRounds ?? 0} messages=${stat.droppedMessages ?? 0})`);
  if (stat.finishReason === 'max_tokens') parts.push('summary truncated at max output tokens');
  if (parts.length === 0) return null;
  const strategy = typeof compaction?.strategyName === 'string' && compaction.strategyName !== ''
    ? compaction.strategyName : '?';
  return `fold summary weak: strategy=${strategy} foldedRounds=${compaction?.foldedRounds ?? '?'} ${parts.join(' ')}`;
}

/**
 * 工单 261204-09 / 261204-10：recall 能力的纯装配 helper（无副作用、不起真容器 ⇒ 可直接单测）。产出两个工具
 * （`recall_read` 零模型成本 + `recall_ask` 回忆子代理，都需宿主显式挂载）与 `recall_ask` 的 `recallProvider` 端口。
 * 四条隔离/降级纪律（#943 裁定 + 工单 261204-10 修的两个缺陷）：
 *  · **审查 run 连工具带端口一起不给**（`reviewOnly` ⇒ 空工具面 + 端口 undefined）：审查 run 是本站机制
 *    （`RUN_REVIEW_ONLY=1`，工具面已砍成只读三件套），它审活目录 + 工作包、不翻自己历史 ⇒ 同一条隔离纪律。
 *  · **recall 用 `fold` 槽的模型**，端口取不到就**不接端口**、**绝不拿 main 顶**（决策 #7：`recallProvider`
 *    无主 provider 兜底）。⚠ 261204-10 改源：`fold` **不在心跳下行里**（`parseHeartbeatModels` 只遍历
 *    `main`/`embedding`/`vision` ⇒ `msg.models?.fold` 恒 undefined），**但在容器 config.json 里**（portal
 *    `src/materializer.js` 的 `renderConfigJson` 写 `slots.{default,audit,fold}`，worker 读的就是这个文件）
 *    ⇒ 正确取法是调用方 `await modelProvider.resolve('fold')`（同一个 provider 实例、同一个文件）；`resolve()`
 *    缺槽即抛（`lib/model-config.js` 绝不回落 default）⇒ 调用方包 try/catch、缺了传 `undefined` 进来。
 *  · **工具与它的依赖同生共死**（261204-10）：`recall_ask` 只在端口真接上时才进 `schemas`——端口不给时引擎让它恒返
 *    `status:"unavailable"`，还挂就是白占工具位、诱导模型去调。`recall_read` 零模型成本 ⇒ 恒挂（与端口无关）。
 *  · **`record.recallEvidence` 不接**（决策 #6）：它是轮记录里的字段（非 store 层）、引擎零读者、宿主无注入点，
 *    落账只能 merge record ⇒ 违反「`transcript_rounds.record` 全量原样」红线；代价：`evidenceRef` 回验不跨 run。
 * @param {{ reviewOnly: boolean, foldSlot?: {model: string, endpoint: string, apiKey: string}|null, readLedgerRows: () => Promise<any[]>|any[] }} args
 * @returns {{ schemas: object[], readTools: any|null, askTools: any|null, recallProviderPort: any|undefined }} —— `schemas`：`recall_read` 恒在，`recall_ask` 仅当端口接上时在内
 */
/** #1314 Y5：子 profile 对「折叠写注 sink」与「notes 语义态 provider」的门控（抽成可测纯函数）。
 *  子 run（isSubagent）两者都关：onFoldSummary 不接线（缺席）、semanticStateProvider=undefined。
 *  返回布尔位；worker 调用点据此接 sink / 透传 provider（撤门控⇒子变 true ⇒ 行为测红）。*/
export function foldSemanticGating({ isSubagent, reviewOnly, noteTools }) {
  const hasExec = typeof noteTools?.executors === 'function';
  return {
    foldNoteSinkEnabled: !reviewOnly && !isSubagent && hasExec,
    semanticStateProviderEnabled: !isSubagent,
  };
}

export function buildRecallAssembly({ reviewOnly, foldSlot, readLedgerRows }) {
  // 审查 run：连工具带端口一起不给（决策 #3）——不构工具、不造端口，与只读三件套同纪律。
  if (reviewOnly) {
    return { schemas: [], readTools: null, askTools: null, recallProviderPort: undefined };
  }
  // `readLedgerRows` = `() => store.load(transcriptKey)`：store.load 返回的就是折叠后的账本行数组
  // （store.js:105 `return foldLedgerRecords(records)`），不是包了一层的对象（两个工具工厂都校
  // `typeof accessor === 'function'`，否则抛 TypeError）。
  const readTools = createBuiltinRecallTools({ readLedgerRows });
  // `createRecallAskTool` **不传** `recordEvidence`：见上方决策 #6，不接 record.recallEvidence。
  const askTools = createRecallAskTool({ readLedgerRows });
  // fold 槽 → provider：**与主 provider 同一条构造路径**（同一个 `createOpenAIProvider`），但入参**分两类来源**：
  // **身份字段**（model / endpoint / apiKey）取自 `resolve('fold')` 那一行（不从主 provider 借）；`timeouts` **不是槽字段**
  // （`materializer.js` 的槽只有 apiKey / endpoint / model，无 timeout 字段 ⇒ 不许改成从槽读），用的是与主 provider **同一份共享配置** `resolveLlmTimeouts(process.env)`（R2-3）。
  // 三个身份字段**任一**取不到（非字符串 / 空 / 全空白）⇒ 整支不接端口、**绝不拿 main 顶**（决策 #7）。必连 apiKey 一起检：
  // `createOpenAIProvider` 同步跑 `validateProviderConfig`（erix-agent providers/openai.js:248 → providers/errors.js:72-86，三者一律要求非空字符串），而本函数的调用点在 `resolve('fold')` 的 try/catch **之外** ⇒ 少检一个字段不是「不接端口继续跑」，而是抛出去打死**整条 run**（R2-1）。
  const foldIdentityField = (value) => (typeof value === 'string' && value.trim() !== '' ? value : null);
  const foldModel = foldIdentityField(foldSlot?.model);
  const foldEndpoint = foldIdentityField(foldSlot?.endpoint);
  const foldApiKey = foldIdentityField(foldSlot?.apiKey);
  const recallProviderPort = foldModel === null || foldEndpoint === null || foldApiKey === null ? undefined : createOpenAIProvider({ endpoint: foldEndpoint, apiKey: foldApiKey, model: foldModel, timeouts: resolveLlmTimeouts(process.env) });
  // 工具与端口同生共死：端口缺席 ⇒ `recall_ask` 不进工具面（恒返 `unavailable` 的工具是白占工具位）。
  return {
    schemas: recallProviderPort === undefined ? [...readTools.definitions] : [...readTools.definitions, ...askTools.definitions],
    readTools,
    askTools,
    recallProviderPort,
  };
}

/**
 * 工单 261214-17（**真机回归 0.1.86**）：把 `buildSkillTools({perSkillScenes:true})` 产出的场景
 * 改名成 `skill:<id>`，同时把**执行**重新接回去。
 *
 * 为什么不能只 `createScene({id, tools: s.definitions})`（0.1.86 的真机崩点，已复现）：
 * 引擎的 `createScene` 把传入的 tools 拆成两份——`definitions`（**只留 schema**，`execute` 被剥掉）
 * 与内部的按名分发表。所以拿一个**已建好的场景**的 `definitions` 再喂一次 `createScene`，
 * 每条工具都缺 `execute` ⇒ `createScene` 当场 `TypeError` ⇒ worker 起不来 ⇒ `worker_crashed`。
 * 本机的 fixture 一直是自己造带 `execute` 的工具，所以判据没抓到（评审 nit 说的正是这个盲区）。
 * 修法：逐条把 `execute` 桥回原场景的 `executeTool`（它内部已绑到该技能自己的 registry
 * ⇒ 输入校验口径不变）。判据 K9 用**真** `createScene` 产物（definitions 无 execute）钉它。
 * @param {any[]} scenes `buildSkillTools({perSkillScenes:true}).scenes`
 * @returns {any[]} 改名后的场景（id = `skill:<原 id>`）
 */
export function buildSkillScenes(scenes = []) {
  return scenes.map((s) => createScene({
    id: `skill:${s.id}`,
    summary: s.summary,
    tools: s.definitions.map((d) => ({
      ...d,
      execute: (input, context) => s.executeTool(d.name, input, context),
    })),
  }));
}

/**
 * 工单 261214-17（评审 PR #1139 的 **blocker**）：每轮 `tools` 回调里、场景面之外还要补的那一拨。
 *
 * 为什么必须单独立一个纯函数并导出：`sceneSurface.tools()` **不包含 `scene_tools` 自己**（装载器不属于
 * 任何场景），而 `tools` 又是从 `baseToolSchemas` 派生的 ⇒ 少这一步，装载器永远到不了模型面前：
 * 目录里列着场景、模型也看得见，却没有任何工具能装载它们，技能与 `mcp__*` 就**彻底消失**。
 * 这正是评审在 `[...sceneSurface.tools(), ...extraDirectSchemas]` 那一行抓到的缺口（K1/K2 都抓不到，
 * 因为它们只看 `baseToolSchemas` 与直接调装载器）。
 * @param {{ baseToolSchemas?: object[], tools?: object[], sceneToolsLoader?: any }} args
 * @returns {object[]}
 */
export function buildExtraDirectSchemas({
  baseToolSchemas = [], tools = [], sceneToolsLoader = null,
} = {}) {
  return [
    // `tools` 里不在 `baseToolSchemas` 的那些（目前只有 `delegate`：它恒在场，不进场景）。
    ...tools.filter((t) => !baseToolSchemas.includes(t)),
    // 装载器：**只有非审查 run 才有**（`sceneToolsLoader === null` ⇒ 声明也不下）。
    ...(sceneToolsLoader !== null ? [SCENE_TOOLS_DEFINITION] : []),
  ];
}

/** 直接声明集所在的场景 id（工单 261214-17：它是 `selected` 里**唯一必须**的那个）。 */
export const CORE_SCENE_ID = 'station-core';

/**
 * 工单 261214-17：把「每轮全量重发所有工具 schema」改成「直接声明常用面 + 其余进场景按需装载」。
 * 纯函数（不起 IPC / 不读 env / 不连网）⇒ `runner/test/scene-surface.test.js` 能直接调。
 *
 * 三个要点（都是引擎 0.38 的形状逼出来的，不是随意选的）：
 *  · **`selected` 必须把 deferred 场景也包含进去**：`createSceneSurface` 的 `catalog()` /
 *    `deferredByScene()` / `scene_tools` 的装载目录全部走 `store.resolve(selected)`——没 selected
 *    的场景既不进目录也装不上（实测 `selected=['station-core']` 时 `catalog()` 是 `undefined`）。
 *    「不进工具面」靠的是工具条目上的 `exposure: 'deferred'`，不是靠不 selected。
 *  · **`tools()` 每轮现算** ⇒ `scene_tools` 装载的下一轮就真声明（`runToolLoop` 的 `tools` 给函数）。
 *  · **审查 run 不给装载器**：`sceneTools === null`，`selected` 只有文件那一个场景，也不注册任何
 *    deferred 场景——与 recall 的三面隔离同纪律（工具面 + 路由 + 目录一起断）。
 * @param {{ reviewOnly?: boolean, directTools?: object[], scenes?: any[], selected?: string[]|null }} args
 *   `directTools`：直接声明的 schema（**可以没有 `execute`**：执行全部走 worker 的 `executeTool` 路由，
 *   这里只给一个“没人路由到它”就会响的占位执行器，因为 `createScene` 要求每条工具都有 execute）。
 * @returns {{ surface: any, sceneTools: any|null, loadState: any, baseToolSchemas: object[] }}
 */
export function buildSceneSurface({
  reviewOnly = false, directTools = [], scenes = [], selected = null,
} = {}) {
  const store = createSceneStore();
  const coreScene = createScene({
    id: CORE_SCENE_ID,
    summary: '本站直接声明的常用工具（常驻，不按需装载）',
    tools: directTools.map((schema) => ({
      ...schema,
      execute: typeof schema.execute === 'function' ? schema.execute : async () => {
        throw new Error(`直接声明工具 ${schema.name} 没有执行路由（worker executeTool 里缺一条分支）`);
      },
    })),
  });
  store.register(coreScene);
  for (const scene of scenes) store.register(scene);
  const loadState = createToolLoadState();
  const selectedIds = selected !== null
    ? [...selected]
    // 审查 run：只有文件工具那一个场景（宁严勿宽）；正常 run：core + 所有 deferred 场景。
    : (reviewOnly ? [CORE_SCENE_ID] : [CORE_SCENE_ID, ...scenes.map((s) => s.id)]);
  const surface = createSceneSurface({ store, selected: selectedIds, loadState });
  // 装载器只在**非审查 run**存在；它的 `getDeferredByScene` 必须现取（装载后目录会缩小）。
  const sceneTools = reviewOnly ? null : createSceneToolsTool({
    getDeferredByScene: () => surface.deferredByScene(),
    getLoaded: () => loadState.loaded,
    load: (names) => loadState.load(names),
  });
  return {
    surface,
    sceneTools,
    loadState,
    // 语义（工单任务二）：**直接声明集 + `SCENE_TOOLS_DEFINITION`**；装载器不下发时该定义也不在。
    baseToolSchemas: [
      ...surface.tools(),
      ...(sceneTools !== null ? [SCENE_TOOLS_DEFINITION] : []),
    ],
  };
}

// ---------------------------------------------------------------------------
// run 主流程（§6.3 组装 runToolLoop 参数）
// ---------------------------------------------------------------------------
/**
 * 确保项目目录是 git 仓库（issue #84 P5 配套，2026-09-24 用户要求强制）：
 * cwd/.git 不存在 → git init -b main（以 worker 身份跑，属主天然正确；幂等；失败仅 warn 不阻断）。
 * 动机：①产物快照对所有项目走 diff 模式（只拍变化，天然小）；②用户 git 自治的基线。
 * 已是仓库（含 clone 来的）→ 零操作。execFileSync 导入自 child_process 的 spawnSync 不依赖 PATH 外组件。
 */
function ensureGitRepo(cwd, log2) {
  if (fs.existsSync(path.join(cwd, '.git'))) return;
  const r = spawnSync('git', ['init', '-b', 'main'], { cwd, timeout: 10_000, stdio: 'ignore' });
  if (r.error || r.status !== 0) {
    sendIpc(process, {
      type: MSG.LOG, run_id: runId, level: 'warn',
      msg: `git init failed (continuing without repo): ${String(r.error?.message ?? `exit ${r.status}`)}`,
    });
    return;
  }
  sendIpc(process, { type: MSG.LOG, run_id: runId, level: 'info', msg: `git init -b main in project dir (was not a repo)` });
}

async function startRun(msg) {
  runStart = msg;
  runId = msg.run_id;
  attempt = Number(msg.attempt ?? 1);
  // issue #243：终局形态识别的特征集，**每 run 解析一次**（同一个 worker 进程会被复用给下一个 run，
  // 所以既不读全局缓存也不许在模块顶层解析一次就完事）。非法条目**不许静默**：`warnings[]` 里
  // 每一条都点名「是哪个值 + 为什么」，这里逐条落 `warn` LOG（本模块自己不打日志：纯函数零 IO）。
  finalTextShapeConfig = toolCallMarkersFromEnv(process.env);
  for (const warning of finalTextShapeConfig.warnings) {
    sendIpc(process, { type: MSG.LOG, run_id: runId, level: 'warn', msg: warning });
  }
  abortController = new AbortController();
  steeredThisRun = false;
  // #370：每个 run 自己一份标记。⚠ 必须在 `startRun` 里复位——同一个 worker 进程会被 agentd
  // 复用给下一个 run（`RUN_START` 再次进来），漏复位就等于「上个 run 的转向把下个 run 也停了」。
  steerArmed = false;
  // issue #1301（M1）：子 run 现在是一个**独立的 worker 进程**，agentd 用子 ticket 起它。
  // `RUN_START.session_kind === 'subagent'` 是子 profile 的唯一开关（声明层去 delegate/note_*/skills/
  // MCP/recall、关 reflection 与 judge、子系统提示词；deadline 由 agentd 计时）。⚠ 本行必须留在
  // `steerArmed = false` 之后：#370 的接线锁对 `startRun` 前 900 字定长切片断言两个标记复位，往上插行会把它们挤出窗。
  isSubagent = msg.session_kind === 'subagent';

  const { task, cwd } = msg;
  const modelConfigPath = msg.config?.model_config_path || '/home/erix/.erix/config.json';

  // issue #451：**AGENTS.md 链注入**（契约 docs/design/runner-integration.md §6.3 第 2b 条）。
  // 让模型不必自己 `cat`（真机 86% 的 run 压根没读，读了的 4/5 还自带 head -N 截断）。
  // ⚠ **必须在 startRun 里采集**：同一个 worker 进程会被 agentd 复用给下一个 run（`RUN_START` 再次进来，
  //   同上面 `steerArmed` 那条老账）⇒ 提到模块顶层 = 第二个 run 沿用第一个 run 的内容（或启动时的空快照）。
  // ⚠ 渲染禁时间戳 / run id / generation：system 是引擎标记的 prompt 缓存稳定前缀（`markStablePrefix`
  //   给 system 打 `cacheBoundary`），任何每次变化的内容都会让整条前缀缓存失效 ⇒ 文件不变则逐字节不变。
  // ⚠ 失败一律降级（lib/agents-md.js 内部兜住：跳过 + note），**绝不让 run 因为读不到约定文件而失败**。
  //   返修 F1b：采集/渲染整段再包一层 try/catch —— 采集器自己的 bug、注入的 fs 门面抛、
  //   未来重构引入的意外，都只降级成「不注入 + 一条 warn」，**不允许从 catch 里再抛**。
  //   为什么必需：本段在 `startRun` 里、`runToolLoop` 之前，抛出去 = worker 进程死 ⇒ agentd 当崩溃处理
  //   → requeue → 3 次 attempt 耗尽，用户只看到「attempts exhausted」（工单 §4.5 红线的反例）。
  // 记账走现成 IPC `MSG.LOG`（不新增事件类型）：文件数 / 总字节 / 是否截断，供 §6.2 D4 量成本。
  let agentsMd = { blocks: [], totalBytes: 0, notes: [], subdirHints: [] };
  let agentsMdSection = '';
  let agentsMdOk = true;
  try {
    // 工单 261214-21：**平台提示词只来自注入**（DB 一份，经 RUN_START.agents_md 下发）。
    // 家目录那份 `~/AGENTS.md` 不再物化、也不再读 ⇒ 采集器只负责**项目链**
    // （`$HOME/projects/AGENTS.md` → … → `<cwd>/AGENTS.md` + 子目录索引），平台节整块从采集结果里剔掉。
    // 为什么必须剔：旧文件可能还残留在盘上（reconcile 之前），读它就会与注入正文并存 ⇒ 两本账。
    // ⚠ 这里用解构取值而不是点号直取：`runner/test/agents-md.test.js` 有一条「不得新增事件类型」的
    // 源码锁（它按 IPC 事件常量的点号形态做零命中），点号直取会被那条锁误判。
    const { agents_md: injectedPlatformPrompt } = msg ?? {};
    agentsMd = collectAgentsMd({ cwd, home: process.env.HOME || '/home/erix' });
    const projectBlocks = (agentsMd.blocks ?? []).filter((b) => b.scope !== 'platform');
    agentsMdSection = renderPlatformPromptSection(injectedPlatformPrompt)
      + renderAgentsMdSection({ ...agentsMd, blocks: projectBlocks });
  } catch (err) {
    agentsMdOk = false;
    agentsMdSection = '';
    sendIpc(process, {
      type: MSG.LOG, run_id: runId, level: 'warn',
      msg: `agents-md collection failed, run continues without injection: ${String(err?.message ?? err)}`,
    });
  }
  // 记账**无论注入几份都发**（files=0 也是有效信息：证明这条路径真跑过，供 §6.2 D4 量成本）；
  // 只有采集失败那一支不发（免得一条 warn 后面跟一条看起来正常的 injected）。
  if (agentsMdOk) {
    // #451 评审 M2：`blocks` 为空时整个注入段是空串（口径 8「无 blocks ⇒ 逐字节不变」压过口径 7
    // 「子目录索引」，取舍已写进设计稿 §4.1 规则 7 / user-space.md / §8.91）⇒ `notes` 与 `subdirHints`
    // 都进不了 prompt。只看 prompt 分不清「采集跑过但一份都没注」和「整段根本没跑」
    // ⇒ 把前 2 条 note 摘要拼进这条 info（**仍是现成 IPC `MSG.LOG`，不新增事件类型**）。
    const noteSummary = agentsMd.notes.length > 0
      ? `(${agentsMd.notes.slice(0, 2).join('; ')}${agentsMd.notes.length > 2 ? '…' : ''})`
      : '';
    sendIpc(process, {
      type: MSG.LOG, run_id: runId, level: 'info',
      msg: `agents-md injected: files=${agentsMd.blocks.length}`
        + ` bytes=${agentsMd.totalBytes}`
        + ` truncated=${agentsMd.blocks.some((b) => b.truncated) ? 1 : 0}`
        + ` subdir_hints=${agentsMd.subdirHints.length}`
        + ` notes=${agentsMd.notes.length}${noteSummary}`,
    });
  }

  // 决策者 2026-12-14 口头指令：把「本次 run 在哪个 folder 工作」写进 system。
  // 为什么需要：`SYSTEM_PROMPT` 里只有**形状**（`~/projects/<project>` 这个占位符逐字进提示词、
  // 从不替换）⇒ 模型不知道自己的真实目录名，只能靠 `pwd` / `ls ~/projects` 去探，那一步正是
  // 「一开新目录就跑到别的目录里去读」的来源（口径与四条纪律见 `lib/run-context.js` 头注）。
  // ⚠ 这里**只讲路径**，不写「不翻别的 folder」那条规则：它住在平台约定里（materializer 的
  // 目录约定节，单一真相）—— 同一句抄两份就是两份会漂的真相（#258）。
  // 不需要 try/catch：该函数是全函数（入参脏 ⇒ 返回 `''`，system 逐字节等于没这一段）。
  // ⚠ 别在这里写「cwd 在一个会话内固定」：会话 cwd 可以被 postMessage 改绑（sessions.js #627）⇒
  // 改绑那一次 prompt 前缀会重算（一次性代价，之后又稳定）。
  const runContextSection = renderRunContextSection({ cwd, home: process.env.HOME || '/home/erix' });

  // issue #595 §6：能力市场的两面注入。**一次采集、两处消费**：
  //   L3 → `capabilitySection`（只列启用的，拼到提示词末尾）；
  //   L2 → `capabilityExclude`（停用项的 id，送给 `buildSkillTools({excludeSkillIds})`）。
  // 为什么两处必须同一次采集：分两次读就有两个时刻，文件在两刻之间被物化重写 ⇒ 提示词说有三条、
  // 工具面只装了两条，模型会去调一个 Unknown tool（#451 定下的「采集点唯一」是同一个病）。
  // 降级口径与 #451 逐字同构：抛不出去、不新增事件类型，只有失败时一条 warn + 成功时一条 info 记账。
  let capabilitySection = '';
  let capabilityExclude = [];
  let caps = { status: 'ok', skills: [], note: null };
  let capsOk = true;
  try {
    caps = buildCapabilityIndex({ home: process.env.HOME || '/home/erix' });
    capabilitySection = caps.section;
    capabilityExclude = caps.excludeSkillIds;
  } catch (err) {
    // `buildCapabilityIndex` 自己已经兜住了；这一层是**判据不同源**的冗余防线（采集器自己的
    //  bug 也不允许把 run 打死：本段在 `runToolLoop` 之前，抛出去 = worker 死 = requeue）。
    capsOk = false;
    capabilitySection = '';
    capabilityExclude = [];
    sendIpc(process, {
      type: MSG.LOG, run_id: runId, level: 'warn',
      msg: `capability index collection failed, run continues without it: ${String(err?.message ?? err)}`,
    });
  }
  // 记账（与 #451 同形态的现成 IPC `MSG.LOG`，**不新增事件类型**）：status / 条数 / 段字节 / 是否截断。
  // 为什么无论有没有技能都发：`status=missing` 也是有效信息（它区分「市场还是空的」与「读不到」）。
  if (capsOk) {
    sendIpc(process, {
      type: MSG.LOG, run_id: runId, level: 'info',
      msg: `capabilities injected: status=${caps.status}`
        + ` skills=${caps.skills.length}`
        + ` excluded=${capabilityExclude.length}`
        + ` section_bytes=${Buffer.byteLength(capabilitySection, 'utf8')}`
        + ` truncated=${/还有 \d+ 项未列出/.test(capabilitySection) ? 1 : 0}`
        + (caps.note ? ` note=${caps.note}` : ''),
    });
  }

  // issue #81 P2（conversation-state.md §4.1）：transcript key = sessionId（引擎 runToolLoop 的
  // store key），runId 退回纯运维身份（事件流/IPC）。store adapter 双身份：engine 面 key=sessionId，
  // U2 'running' 面真 runId（makeStore 第二参，见 store.js 头注释）。旧 ticket 无 session_id →
  // 回退 runId（旧 portal 兼容，agentd 侧走 run 作用域旧端点）。
  const sessionId = typeof msg.session_id === 'string' && msg.session_id.length > 0 ? msg.session_id : null;
  const messageId = typeof msg.message_id === 'string' && msg.message_id.length > 0 ? msg.message_id : null;
  const transcriptKey = sessionId ?? runId;
  let store = makeStore(transcriptKey, {
    request: (method, args) => ipcRequest(MSG.STORE_REQUEST, { method, args }),
    runId,
  });
  // issue #1301 item 11：`delegate tail` 与 portal 读侧仍靠这份**账本镜像文件**（直到 #1304/T11 改读 DB）。
  // 远程子 worker 用自己的 ctx 签名写 DB store，同时把每轮镜像到共享 delegation 目录的
  // `<delegation_dir>/transcripts/<subagent_child_key>.json`（父名册的 transcriptPath 指的就是这一份）。
  if (isSubagent && typeof msg.subagent_child_key === 'string' && msg.subagent_child_key !== ''
      && typeof msg.delegation_dir === 'string' && msg.delegation_dir !== '') {
    store = withLedgerMirror(store,
      createFileTranscriptStore({ dir: `${msg.delegation_dir}/transcripts` }),
      msg.subagent_child_key,
      (err) => sendIpc(process, { type: MSG.LOG, run_id: runId, level: 'warn',
        msg: `delegate ledger mirror failed: ${String(err?.message ?? err)}` }));
  }

  // 1) provider（§6.3-1：config.json 占位 key + endpoint；真实 key 由 Traefik 注入）。
  const modelProvider = createModelConfigProvider({ path: modelConfigPath });
  const defaultCfg = await modelProvider.resolve('default');
  // issue #38 Phase B2：RUN_START 带下行模型集（run 边界生效的快照）→ 请求体 model 字段用下行真模型名；
  // 旧 agentd / 无配置（msg 无 models）→ 占位 config 的 model 名（现状行为）。endpoint/key 始终走占位文件。
  // models 只经 IPC 内存传递，**不写任何文件/日志**。
  const modelName = resolveRunModel(defaultCfg.model, msg.models);
  // issue #802：心跳的 `models` 为 `null` = 该 FDE **没有 active LLM binding**（portal
  // `getFdeLlmHeartbeatModels` 查不到 `state='active' AND gateway='litellm' AND api_key <> ''` 的行）。
  // 而上面的 endpoint / apiKey **恒取占位 config 文件** ⇒ 这次 run 会往**占位 endpoint**发请求，上游回
  // 裸 404（`{"code":"not_found","message":"404 page not found\n"}`）——那句 404 既不说「没有 binding」
  // 也不指到该看的那一格。这里只补**可诊断性**：不改行为、不改 reason、不升格成硬 409（产品判据不在本单）。
  // ⚠ 判据是 `msg.models == null`（旧 agentd 不带该键也算），**不是**「models.main 缺失」——后者是
  //   另一种形状（有 binding 但没主模型名），别混。字面 `no_llm_binding` 是运维 grep 锚点，与
  //   `termination.detail` 同一个串（lib/termination.js）。
  // ⚠ 只在 run 开头调**一次**（不在重试/循环里），也**不新增事件类型**（同一个 MSG.LOG，#309 先例）。
  const noLlmBinding = msg.models == null;
  if (noLlmBinding) {
    sendIpc(process, {
      type: MSG.LOG, run_id: runId, level: 'warn',
      msg: 'no_llm_binding: heartbeat models is null ⇒ this FDE has no active LLM binding; '
        + 'the run will use the placeholder endpoint and is expected to fail with an upstream 404',
    });
  }
  // issue #309 切片 2：把下行元数据（context_window / max_output_tokens）喂给引擎，并**显式**发输出上限。
  // 为什么值得接：缺这两个数时引擎的压缩总开关不进入（budgetTokens 未定义→overBudget 恒 false）、
  // 单轮聚合输出预算整体关闭、输出截断上限退回 4096，而此前全链路零告警（真机 92 轮 run compaction=0）。
  // ⚠ 校验判据**全在 lib/llm-models.js 的纯函数 resolveModelMetadata 里**（那里能单测），本处只做装配
  // + 告警，**不要再算一遍**。#1181：**不钳制、不兜底**——任何不合法（非正整数 / 超 floor(ctx/4) /
  // 预算非正）纯函数一律返回 null ⇒ 这里就「什么都不传」（引擎压缩关、run 照跑）。为什么绝不把坏值发下去：
  // 引擎启动期算预算无 try/catch（erix-agent 0.20.0 src/loop/orchestrator.js:1141-1148），越界值抛
  // KitError invalid_budget ⇒ **每个 run 第 1 轮之前就死**（比「不压缩」更糟），所以宁可不传。
  // 切片 2b：第二入参把**上游那道闸**注进去（包根 computeBudget，公式不复制到本站）——即使 ctx 与
  // max_output_tokens 形态都合法、且未超 1/4，小窗口预算仍可能非正，闸抛 ⇒ 纯函数返回 null ⇒ 同样「什么都不传」。
  // 本处不传 probe 则守卫失效（小窗口元数据会把每个 run 炸死），所以**必须传**（源码级锁：
  // runner/test/model-metadata.test.js）。
  const engineModelMetadata = resolveModelMetadata(msg.models, { computeBudget });
  // 261214-29：尺寸阈值按上下文窗口比例算（见 lib/fold-knobs.js 头注）。
  const foldMinTokens = foldMinTokensFor(engineModelMetadata?.context_window);
  if (!engineModelMetadata && msg.models?.main) {
    // #1181：不再有钳制分支——元数据不可用只有「设置不合理 ⇒ 纯函数返回 null」一种结局 ⇒ run 照跑、
    // 压缩关。warn 点名「max_tokens 设置不合理」并说清具体成因（走现成 IPC LOG，**不新增事件类型**）。
    // 判据与 resolveModelMetadata 同源：本站只允许 floor(ctx/4) 这一条产品判据，引擎那两个常量一个也不抄；
    // 只点名、不重算预算公式（预算非正是「上游闸抛」这一事实，不在此复算）。
    const mainRaw = msg.models.main;
    const ctxRaw = mainRaw.context_window;
    const maxOutRaw = mainRaw.max_output_tokens;
    const isPosInt = (v) => Number.isSafeInteger(v) && v > 0;
    const ctxShapeOk = isPosInt(ctxRaw);
    const maxOutShapeOk = isPosInt(maxOutRaw);
    let reason;
    if (!ctxShapeOk) {
      reason = `context_window 缺失或形态非法（下行值=${String(ctxRaw)}；token 数须为正整数，数字串/整值浮点已在入口归一，真小数/≤0/非数字会被 parseHeartbeatModels 丢弃）`;
    } else if (!maxOutShapeOk) {
      reason = `max_tokens(max_output_tokens) 缺失或形态非法（下行值=${String(maxOutRaw)}；#1181 起缺值不兜底）`;
    } else if (maxOutRaw > Math.floor(ctxRaw / 4)) {
      reason = `max_tokens 超过 context_window 的 1/4（上限 ${Math.floor(ctxRaw / 4)}，传入 ${maxOutRaw}，context_window=${ctxRaw}）`;
    } else {
      reason = '预算非正（context_window 与 max_output_tokens 形态都合法且未超 1/4，但引擎 computeBudget 上游闸在本对值上抛错）';
    }
    sendIpc(process, {
      type: MSG.LOG, run_id: runId, level: 'warn',
      msg: `max_tokens 设置不合理：${reason}`
        + ' → 引擎模型元数据与显式输出上限都不下发；run 照跑，引擎压缩保持关闭（= 现状）',
    });
  }
  // issue #261：显式传相超时（四项默认与 env 覆盖见 lib/llm-timeouts.js）。真正要的效果不是数值本身，
  // 而是「传了显式相 ⇒ 引擎 hasExplicitPhase=true ⇒ legacyTimeoutMs=undefined」，关掉那条从请求发起
  // 就定死的 120s 绝对死线（重型轮子必撞）。回归门：runner/test/llm-timeouts.test.js ②。
  const provider = createOpenAIProvider({
    endpoint: defaultCfg.endpoint,
    apiKey: defaultCfg.apiKey,
    model: modelName,
    timeouts: resolveLlmTimeouts(process.env),
  });

  // 3) tools（§6.3-3：jail + 文件工具（issue #228 起 = 上游 erix-agent createFileTools 的薄装配，
  //    边界谓词与 jail **相与**；0.6.0 起库不提供沙箱，牢笼仍由本项目提供，不变式 1）
  //    + note 工作流工具（0.8.0 recall 退役，档案取回归 note_list→note_read；issue #46 起走
  //    0.10.0 装配工厂，notesDir 为 agentd 下行的 run 数据目录，logical-run 作用域跨 attempt 保留）；
  //    approvals 钩子 P2 留空）。
  // issue #259：读边界 = 项目根 ∪ **平台侧只读例外**（`~/AGENTS.md`、`~/.erix/`）；
  //   **写边界仍是 `writable: [cwd]` 一个**（红线：agent 改平台文件 = 下一轮对账覆盖回去，
  //   用户以为改掉了 ⇒ 新的困惑源）。例外清单只放平台自己生成的文档，不含运行期事实。
  ensureGitRepo(cwd);
  // issue #231：把 `maskedPaths` 首次接进生产链路。此前这两处调用**从未传过** maskedPaths（`grep -c maskedPaths
  // runner/worker.js` = 0），而 `lib/file-tools.js` 里的遮蔽能力一直存在并有单测——能力在、装配没接，
  // 于是「密钥遮蔽」在生产里等于没开（真机表现：模型 `readFile .env` 直接拿到数据库密码全文，进 transcript）。
  // 名单单一真相 = `STATION_MASKED_PATHS`（只针对**项目目录以内**；家目录 `~/.ssh` 等在 jail 外，本就读不到）。
  // ⚠ 不对称（不是漏了，是设计）：**只挡文件工具，不挡 shell**——`lib/shell-tools.js` 头注与不变式 1
  //   把容器当信任边界，shell 有意越过文件牢笼 ⇒ `cat .env` 仍读得到。本遮蔽的定位是「防止敏感内容被
  //   主动读进 transcript / 上下文」，**不是安全加固**。判据：runner/test/masked-paths.test.js（含那条
  //   钉现状的 shell 用例，不许当 bug 修）；口径：docs/design/runner-integration.md §17.1。
  // ⚠ **必须写成一行**（本文件唯一超过 100 字节的一行，理由是判据形状）：#259 的接线锁按
  //   「整个 createJail 调用在同一行」的形状抓取（正则里带「不含换行」那一类），拆成多行会一个都抓不到
  //   ⇒ 它会红（不是静默降级，但白费一次往返）。#231 与 #259 在**同一处**装配是硬要求：
  //   少任何一个都是静默降级，两侧各有一把锁。锁的原文见 runner/test/system-prompt.test.js 的 #259 一节。
  // issue #537（W4a 审查快照与隔离）：审查 run 开关（env RUN_REVIEW_ONLY=1）。worker 里**读一次**，
  // 两处装配点（registry / baseToolSchemas）共用同一个常量。审查 run 只留只读三件套 ⇒ 隔离由
  // 「无 shell / 无 write / 无 note」在**工具装配层**保证（见下 registry / baseToolSchemas）。
  // ⚠ jail 的 `writable: [cwd]` **刻意不动**：#259 的锁（runner/test/system-prompt.test.js:315-319）
  //   钉住「worker 只有一处 createJail 且该行字面含 `writable: [cwd]`」。审查 run 的 cwd 就是项目目录，
  //   而只读装配不含 writeFile/edit/shell ⇒ 无任何工具能触发写 ⇒ `writable: [cwd]` 与 `[]` 对 agent
  //   的**可观测写面相同（皆空）**。这是有意取舍（详见交付报告偏差说明）。
  const reviewOnly = isReviewOnly();
  // issue #1177 片 B：引擎提示词经 `ticket.run.engine_prompts` → `RUN_START.engine_prompts` 下行。
  // 用**解构取值**而非点号直取（同上面 agents_md 那一处：`runner/test/agents-md.test.js` 的源码锁按
  // 事件常量点号形态做零命中）。派生两个只在**非空纯对象**时才非 undefined 的量：
  //   · engineJudgePrompt       → `config.run.reflection.judgePrompt`（非空才写该键）
  //   · engineSummarizerPrompt  → `config.folding.context.summarizerPrompt`（非空才写该键）
  // 旧 portal / 未配置 ⇒ engine_prompts 缺 ⇒ 两量都是 undefined ⇒ 两键都不出现 ⇒ config 逐字节等于今天。
  const { engine_prompts: enginePromptsIn } = msg ?? {};
  // issue #1182 缺陷 1(c)：`pruneBlankPromptKeys` 先剔掉「非字符串或 trim 后为空」的键，剔完为空 ⇒
  //   undefined ⇒ 对应 config 键不出现（与「旧 portal / 未配置」同形）；非空纯对象的判定也收进同一函数。
  const engineJudgePrompt = pruneBlankPromptKeys(enginePromptsIn?.judge);
  const engineSummarizerPrompt = pruneBlankPromptKeys(enginePromptsIn?.summarizer);
  const jail = createJail({ root: cwd, writable: [cwd], maskedPaths: STATION_MASKED_PATHS, readExceptions: platformReadExceptions(), readOnlyRoots: projectsRoReadOnlyRoots() });
  const fileTools = createStationFileTools({ jail, cwd, maskedPaths: STATION_MASKED_PATHS });
  // 一次性 info 记账（与 #451 的 AGENTS.md 注入记账同形态，走现成 MSG.LOG、**不新增事件类型**）：
  // 运维遇到「agent 说读不到 .env」时，这条能直接区分「遮蔽生效」与「jail 越界」。
  sendIpc(process, {
    type: MSG.LOG, run_id: runId, level: 'info',
    msg: `maskedPaths active: ${STATION_MASKED_PATHS.length} entries [${STATION_MASKED_PATHS.join(', ')}]`
      + ' (file tools only; shell bypasses the file jail by design — invariant 1)',
  });
  // issue #46（选项 A）+ #392（B 片）：notesDir 由 agentd 下行。作用域已从 **logical-run**
  // 改为**会话**：下行的是 `<home>/sessions/<sessionId>/notes`，同一会话的每个 run 看到的是
  // **同一个** notes 目录 + 同一个 scopeRef ⇒ `note_list` 与引擎 run-state 小抄目录跨 run 可见。
  // （旧语义：笔记跟 run 同生同灭，而本站**一条用户消息就是一个 run** ⇒ 笔记天然无效。）
  // 旧 agentd 无 notes_dir 字段 → 回退 cwd 内 .notes（旧语义，resume 仍会丢，warn 明示）。
  let noteTools = { schemas: [], executeTool: null, lifecycle: null };
  try {
    const notesDir = typeof msg.notes_dir === 'string' && msg.notes_dir.length > 0
      ? msg.notes_dir
      : path.join(cwd, '.notes');
    if (typeof msg.notes_dir !== 'string' || msg.notes_dir.length === 0) {
      sendIpc(process, {
        type: MSG.LOG, run_id: runId, level: 'warn',
        msg: 'notes_dir missing from RUN_START (old agentd?), fallback to cwd-local .notes; notes will NOT survive resume',
      });
    }
    // issue #392（B 片）：`scopeRef = sessionId` ⇒ 笔记作用域 = 会话。
    // 真机依据（会话 `bdef6dd7`，195 轮 / 12 run）：`note_take` 共 3 次，而每次写的都是
    // `scopeRef=runId` ⇒ **下一个 run 一行也读不到**（笔记与它想救的那个上下文同命）。
    // 并发安全：`runs_one_active_per_session`（同会话同时最多一个活跃 run）⇒ 不会有两个 worker
    // 同时写同一个会话的 notes 目录，引擎那条 single-writer 约定依旧成立。
    // 无 session（旧下行 / 无本子的工单）⇒ `scopeRef` 为 undefined ⇒ **逐字退回旧的 run 作用域**。
    /* #392:notes-session-scope:start */
    noteTools = await createNotesTools({
      runId,
      notesDir,
      scopeRef: sessionId ?? undefined,
    });
    /* #392:notes-session-scope:end */
  } catch (err) {
    sendIpc(process, {
      type: MSG.LOG, run_id: runId, level: 'warn',
      msg: `notes tools unavailable, run continues without note workflow: ${String(err?.message ?? err)}`,
    });
  }
  // issue #72：shell 工具（进程内命令执行，v1 自动执行 + tool 事件审计）——与 file 工具
  // 同为纯 {executors, schemas} 形态（issue #228：file 侧的 executors 是 name→fn 对象，上游
  // 原生那个 executors 是**函数**、铺进对象会铺出空集），并入 registry 最简；note_* 例外走工厂
  // 结构化 executeTool（工厂内部强制宿主作用域），保持独立分支不动。
  // issue #288（缺陷 A + D）：liveness = shell 执行期的宿主侧信号上行（默认 30s 一跳，env
  // `ERIX_SHELL_LIVENESS_MS` 可下调、钳 ≤60s）。本工具执行期间引擎侧**零 IPC**（无 round/tool 回调），
  // agentd 的 F6 watchdog（默认 300s）会把一条真在跑的长命令当死循环误杀（dev 真机：`sleep 360`
  // + `timeout_ms:420000` 在 300s 整被杀 → requeue → **同一条命令再跑一遍**，3 次后只给一句
  // 「没有原因的 attempts exhausted」）。走现有 IPC 通道 ⇒ agentd 天然刷 `lastIpcAt`。
  // ⚠ `MSG.SHELL_LIVENESS` 是宿主内部信号：走 sendIpc 直发，**绝不得走 emitEvent**
  //（否则多出一条 run_events/U3 事件，污染用户可见事件流）；工具返回正文逐字节不变。
  const shellTools = createShellTools({
    worktreeRoot: cwd,
    liveness: {
      onEvent: (ev) => sendIpc(process, {
        type: MSG.SHELL_LIVENESS,
        run_id: runId,
        phase: ev.phase,
        pgid: ev.pgid,
        // 只有 spawn/exit 需要带命令文本（agentd 侧 debug 记账用）；心跳不带，避免长命令反复上送。
        command: ev.phase === 'heartbeat' ? undefined : ev.command,
        elapsed_ms: ev.elapsed_ms,
      }),
    },
  });
  // issue #537 装配点①（registry）：审查 run 时只留只读三件套、**不给 shell**。
  const registry = createToolRegistry({
    executors: reviewOnly ? filterReviewExecutors(fileTools.executors) : { ...fileTools.executors, ...shellTools.executors },
    schemas: reviewOnly ? filterReviewSchemas(fileTools.schemas) : [...fileTools.schemas, ...shellTools.schemas],
  });
  // #946 阶段2：平台技能 = 「平台持有、按 FDE 授权物化的只读快照」（不再从镜像 COPY，也不再开用户通道）。
  // loader 语义（`erix-agent` src/skills/loader.js）：`skillsDir` 一旦被传就**只认那一个目录**
  // （忽略 ~/.erix/skills + 项目 .erix/skills + bundled）。所以这里传 skillsDir 而**不传 bundledDir**：
  // 用户/项目两条可写通道由此关闭（用户裁决：只允许平台审核发布的技能）。
  // skillsDir = 挂载根（STATION_SKILLS_DIR，默认容器 /run/erix/skills，ro bind）下 active.json 指向的
  // 快照目录；没有 active 快照时 platformSkillsDir 返回一个不存在的占位路径 ⇒ loader 扫到零技能、
  // 通道仍是关的（绝不能传 undefined，否则 loader 回到默认三目录、用户通道又开）。
  // 目录缺席 / 快照坏 = 静默降级（notes 同款 warn 不阻断）。工具名冲突 builtin 优先（#65 语义）。
  // 工单 261214-17：`perSkillScenes: true` 之后返回形状是 `{scenes, conflicts, errors}`——**没有**
  // `definitions` / `executeTool`（一技能一场景），工具名与执行都要从 `scenes` 取（见下面两个索引）。
  let skillTools = { scenes: [], conflicts: [], errors: [] };
  const platformSkillsRoot = process.env.STATION_SKILLS_DIR || '/run/erix/skills';
  const skillsDir = platformSkillsDir({ root: platformSkillsRoot });
  // 把生效快照目录发一条 debug LOG：真机 C1/C2/C3 从 run 日志断言「到底从哪个目录装技能」。
  sendIpc(process, {
    type: MSG.LOG, run_id: runId, level: 'debug',
    msg: `skills source: skillsDir=${skillsDir}`,
  });
  try {
    skillTools = await buildSkillTools({
      home: process.env.HOME || '/home/erix',
      cwd,
      skillsDir,
      builtinNames: [...fileTools.schemas, ...shellTools.schemas, ...noteTools.schemas].map((s) => s.name),
      // 工单 261214-17：技能不再是「每轮全量重发 schema」的常驻工具——**一技能一场景**，且整场景
      // `deferred`（只进目录，模型拿 `scene` 参数点技能 id 调 `scene_tools` 才装载）。`exposure: 'deferred'`
      // 是必需的：0.38 的 catalog 与装载器都只看 `store.resolve(selected)` 里的 deferred 条目，
      // 缺省 `direct` 的技能既不会出现在目录里、也不会被装载（等于彻底看不见）。
      perSkillScenes: true,
      exposure: 'deferred',
      // #595 §6 L2 / #946：市场停用的技能**目录仍在快照里**（启停只改库一行，磁盘不动），
      // 不显式排除就会被 loader 照装——用户页面里关了，模型却还调得到。
      excludeSkillIds: capabilityExclude,
    });
    for (const e of skillTools.errors) {
      sendIpc(process, {
        type: MSG.LOG, run_id: runId, level: 'warn',
        msg: `skill ${e.skillId ?? '?'} skipped: ${e.error}`,
      });
    }
  } catch (err) {
    sendIpc(process, {
      type: MSG.LOG, run_id: runId, level: 'warn',
      msg: `skills unavailable, run continues without them: ${String(err?.message ?? err)}`,
    });
  }
  const skillScenes = buildSkillScenes(skillTools.scenes);
  const skillToolNames = new Set(skillScenes.flatMap((s) => s.definitions.map((d) => d.name)));
  // 装载后的执行路由：工具名 → 它所属的技能场景（`scene.executeTool` 内部已绑到该技能自己的
  // registry ⇒ 输入校验口径与今天逐字一致）。
  const skillSceneByTool = new Map(
    skillScenes.flatMap((s) => s.definitions.map((d) => [d.name, s])),
  );
  // 切片 3（MCP 平台，§5）：网关工具装配。三个设计点：
  //   ① **一次 run 只取一次目录**（经 agentd 代取，worker 不持 token）；
  //   ② 取不到只降级：本段在 `runToolLoop` 之前，抛出去 = worker 死 = requeue；
  //   ③ 只有 `mcp` 一个网关工具，**不做 direct 展开、不进场景**（形状不随服务器数变化）。
  // reviewOnly 一律不给：审查快照的隔离靠「工具面没有能改外部世界的口」，
  // 而 `mcp call` 能删仓库、能发 PR，正是那种口。
  let mcpPlatformTool = null;
  let mcpServers = [];
  const mcpLog = (level, text, extra) => sendIpc(process, {
    type: MSG.LOG, run_id: runId, level,
    msg: extra && Object.keys(extra).length > 0
      ? `${text} ${Object.entries(extra).map(([k, v]) => `${k}=${v}`).join(' ')}`
      : text,
  });
  if (!reviewOnly && !isSubagent) {
    try {
      // 给 IPC 一个上限：agentd 卡住不应让本 worker 永远停在「等目录」上（同旧配置代取的手法）。
      const resp = await Promise.race([
        ipcRequest(MSG.MCP_CATALOG_REQUEST, { run_id: runId }),
        new Promise((resolve) => setTimeout(() => resolve({
          ok: false, error: 'mcp catalog request timed out',
        }), MCP_CONFIG_TIMEOUT_MS).unref()),
      ]);
      if (resp && resp.ok === true) {
        mcpServers = Array.isArray(resp.servers) ? resp.servers : [];
      } else {
        mcpServers = [];
        mcpLog('warn', 'mcp catalog unavailable, run continues without it', {
          error: String(resp?.error ?? 'unknown'),
        });
      }
      // 没服务器 ⇒ 工具面逐字不变（一个只会回「没有可用 MCP」的工具白占 schema 字节）。
      if (mcpServers.length > 0) {
        mcpPlatformTool = createMcpPlatformTool({
          servers: mcpServers,
          // 凭据在平台侧：worker 只递 mark/tool/args，由 agentd 代发
          // `POST /api/internal/mcp/call`（worker 无 token，也看不到任何凭据值）。
          callPlatform: (payload) => ipcRequest(MSG.MCP_PLATFORM_CALL, { run_id: runId, ...payload }),
          log: mcpLog,
        });
      }
      mcpLog('info', 'mcp platform assembled', {
        servers: mcpPlatformTool ? mcpPlatformTool.servers.length : 0,
        tools: mcpPlatformTool ? mcpPlatformTool.schemas.length : 0,
      });
    } catch (err) {
      // 组装层已经兜住了失败；这里只是防「装配自己抛」（同 AGENTS.md/capabilities 冗余防线）。
      mcpPlatformTool = null;
      mcpServers = [];
      mcpLog('warn', 'mcp platform unavailable, run continues without it', {
        error: String(err?.message ?? err),
      });
    }
  }
  // application-shelf 切片 8（§10.1/§11）：端口 claim 工具装配（port.list / port.claim / port.revoke）。
  // 与 MCP 同口径「worker 不持容器 token」：调用经 `MSG.PORT_TOOLS_CALL` 由 agentd 代发 internal API；
  // 装配本身零 IO（目录不用代取），审查 run / 子 run 不给（工具面隔离，同 mcp/recall 三面口径）。
  const portTools = (reviewOnly || isSubagent) ? null : createPortTools({
    callInternal: (tool, args) => ipcRequest(MSG.PORT_TOOLS_CALL, { run_id: runId, tool, args }),
    log: (level, text, extra) => sendIpc(process, {
      type: MSG.LOG, run_id: runId, level,
      msg: extra && Object.keys(extra).length > 0
        ? `${text} ${Object.entries(extra).map(([k, v]) => `${k}=${v}`).join(' ')}`
        : text,
    }),
  });
  // 工单 261204-09 / 261204-10：recall 工具 + recallProvider 端口装配（纯 helper 见上方 `buildRecallAssembly`）。
  //   `foldSlot` **取自容器 config.json 的 `fold` 槽**（`resolve('fold')`，与主 provider 同一个实例、同一个文件）——
  //   心跳下行里没有 fold（`parseHeartbeatModels` 只认 main/embedding/vision），但 portal 的 `renderConfigJson`
  //   确实写了 `slots.fold`。取不到（旧容器 / 手改缺该槽 / JSON 坏）是**正常形态** ⇒ try/catch 里只置 `undefined`：
  //   不抛到 run 层、**不新增事件类型**、不刷 LOG（缺了不算错），**绝不拿 main 顶**（决策 #7）；端口缺席时 `recall_ask`
  //   也不挂（工具与依赖同生共死）。审查 run 三样一起不给。
  /* #261204-10:fold-slot:start */
  let foldSlot;
  if (!reviewOnly) {
    try { foldSlot = await modelProvider.resolve('fold'); } catch { foldSlot = undefined; }
  }
  // 装配点（可测面：本块只用注入形参 reviewOnly/store/transcriptKey，**不得**引用模块级 isSubagent）。
  // 子 run 不给 recall 的收控在块外按 isSubagent 覆盖（见下方 `recallUse`），以免本可测块 ReferenceError。
  const recallAssembly = buildRecallAssembly({ reviewOnly, foldSlot, readLedgerRows: () => store.load(transcriptKey) });
  /* #261204-10:fold-slot:end */
  // #1301：子 run（isSubagent）与审查 run 一样不给 recall（子 profile 只留 file + shell）。
  // 块内只能用注入的 reviewOnly，故在块外按 isSubagent 覆盖成「审查同构」的空装配（schemas 空、无端口）。
  const recallUse = isSubagent ? buildRecallAssembly({ reviewOnly: true, foldSlot: undefined, readLedgerRows: () => [] }) : recallAssembly;
  // 路由集与工具面同源：`recall_ask` 未挂（端口缺席）时不在集里 ⇒ 即使被叫到也不走 recall 分支。
  const recallToolNames = new Set(recallUse.schemas.map((s) => s.name));
  // issue #537 装配点②（baseToolSchemas，送给模型的面）：**必须与装配点①同口径**——只改一处等于没改。
  // 工单 261214-17：只有技能进场景（MCP 侧只留 `mcp` 网关一个直接声明工具，
  // 不再有 `mcp__*` 的 direct 展开与 deferred 场景）。
  const sceneAssembly = buildSceneSurface({
    // 子 run（isSubagent）走「无场景 + 无装载器」这条路（`sceneTools === null` ⇒ baseToolSchemas 只有直接声明集），
    // 但直接声明集与审查 run 不同：子要 file + shell（写权限随父 review_only 继承）。
    reviewOnly: reviewOnly || isSubagent,
    directTools: reviewOnly
      ? filterReviewSchemas(fileTools.schemas)
      : isSubagent
        ? [...fileTools.schemas, ...shellTools.schemas]
        : [
          ...fileTools.schemas, ...shellTools.schemas, ...noteTools.schemas,
          ...(mcpPlatformTool ? mcpPlatformTool.schemas : []),
          // 工单 261204-09 / 261204-10：两个 recall 工具；审查 run 已在上面的 `filterReviewSchemas` 分支隔掉。
          ...recallUse.schemas,
          // 切片 8：端口 claim 三工具（审查/子 run 的 portTools === null ⇒ 一个 schema 字节都不多带）。
          ...(portTools ? portTools.schemas : []),
        ],
    scenes: (reviewOnly || isSubagent) ? [] : [...skillScenes],
  });
  const sceneSurface = sceneAssembly.surface;
  const sceneToolsLoader = sceneAssembly.sceneTools;
  const baseToolSchemas = sceneAssembly.baseToolSchemas;
  // issue #1301 item 2：执行层白名单的声明集（子 run 从它自己的 baseToolSchemas 取）。
  const declaredToolNames = new Set(baseToolSchemas.map((s) => s.name));
  const noteToolNames = new Set(noteTools.schemas.map((s) => s.name));
  /** delegation 实例（开关关 ⇒ 恒 null；声明在 executeTool 之前，因为路由分支要读它）。 */
  let delegation = null;
  // erix-agent 0.20.0（#285）：引擎对**四种返回形态真执行过的调用都写 `erix.durationMs`**（string /
  // number / `{content,metadata}` / 招异常），所以下面**不再包一层计时**。
  // issue #283 留下的 `wrapToolResultForDuration` 适配闸已撤（撤闸判据 = .work-orders/probe.md 探针 1：
  // 0.20.0 下四种形态无闸均带 `erix.durationMs`，延时 25ms 的执行器给 25ms）；回装会被
  // `runner/test/tool-result-envelope-contract.test.js` 的防回装断言红掉（`tool-duration.test.js` 已随撤闸删除）。本处只保留两件事：note_* 路由，以及
  // issue #211 的 abort signal 转交（下面注释）。引擎对抛异常自己 catch ⇒ 本处不 catch。
  const executeTool = async (options) => {
    // issue #1301 item 2（执行层白名单）：子 run 只许执行子 profile 声明的工具集（file + shell，
    // 审查子再经 filterReviewSchemas）。即便模型硬叫 note_*/delegate/skills/mcp/recall，这里也响亮拒绝。
    if (isSubagent && !declaredToolNames.has(options?.name)) {
      return { content: `子 run 工具面不含 ${options?.name}（子 profile 只有 file + shell）`, isError: true };
    }
    // delegation 路由（工单 §3-3）：**独立分支，不进 registry.executors**（registry 会先按它自己的
    // schema 校验，形状不对）。`options.context` 必须原样递下去并**用本站真 runId 覆盖 `runId`**：
    // 引擎的 `baseToolContext.runId` = `config.run.runId`，而本站那一格填的是 **transcriptKey(=sessionId)**
    // （issue #81 P2，见上面 `run.runId` 的注释），库又只从 `context.runId` 自取父身份
    // （`erix-agent` `src/tools/delegation/tool.js:330`）⇒ 不覆盖就会把 sessionId 当父身份写进名册。
    // 判据：`runner/test/delegation.test.js` D1（摘掉 context 或不覆盖 ⇒ 名册 `parentRunId` 不对 ⇒ 红）。
    if (delegation !== null && options?.name === 'delegate') {
      return delegation.execute(options.input, buildDelegateContext(options.context, runId));
    }
    // issue #537：审查 run 不给 note（契约 ⑤）——baseToolSchemas 已不下发 note 名，但执行侧
    // 也得挡；这层不该只靠「模型看不到」。
    if (!reviewOnly && noteTools.executeTool && noteToolNames.has(options.name)) {
      return noteTools.executeTool(options);
    }
    // 技能工具：上游 executeTool(name, input) 位置参形态（契约见 loader 契约测试），与 notes 的
    // options 对象形态不同，故单独一段路由。
    // issue #537：审查 run 不给技能（宁严勿宽：技能可自带写/执行能力，与只读承诺相逆）。
    // 工单 261214-17：技能改成**一技能一场景**后这里取的是它所属场景的 `executeTool`（内部已绑该技能
    // 自己的 registry ⇒ 输入校验口径不变）；只被**装载后**才会走到这里（未装载时模型看不见它）。
    const skillScene = skillSceneByTool.get(options.name);
    if (!reviewOnly && skillScene !== undefined) {
      // 评审 PR #1139 的 should-fix：**signal 必须跟着 context 一起下去**——引擎把 run 的 signal
      // 放在结构化 options 的顶层（与 mcp 分支同一个口径），只递 `options.context` 会把它丢掉，
      // 技能里的异步工作就收不到中止（#211 的老账）。
      return skillScene.executeTool(options.name, options.input, {
        ...(options.context ?? {}),
        signal: options.signal,
      });
    }
    // 切片 3（MCP 平台）：**只有网关 `mcp` 一个工具**（不再有 `mcp__*` 的 direct 展开）。
    // 同为**独立分支**：registry 只吃纯 executors，而 MCP 要拿 run 的 `signal`（中止时必须
    // 取消在途请求），那个 signal 只在引擎结构化 options 的顶层。`ctx.signal` 不能丢。
    if (!reviewOnly && mcpPlatformTool !== null && options.name === MCP_GATEWAY_TOOL) {
      return mcpPlatformTool.executeTool(options.name, options.input, {
        signal: options.signal, runId,
      });
    }
    // application-shelf 切片 8（端口 claim）：`port.list` / `port.claim` / `port.revoke`。
    // 同为**独立分支**：port-tools.js 永远返回工具结果（失败内化，不抛），执行经 IPC 由 agentd 代发。
    // 审查/子 run 的 portTools === null ⇒ 不路由；子 run 另有上方 declaredToolNames 白名单兜底。
    if (portTools !== null && PORT_TOOL_NAMES.includes(options.name)) {
      return portTools.executeTool(options.name, options.input);
    }
    // 工单 261204-09 / 261204-10：`recall_read`（零模型成本）吃结构化 options；`recall_ask`（花钱的子代理）要把
    //   signal 搭进 context（引擎把它放在顶层 options.signal，run-snapshot-executor.js:298，而子代理读
    //   `context.signal`）⇒ 用位置形态 executeTool(name, input, {...context, signal})（与 mcp 那行同口径）。
    //   `recallProvider` 仍经 `capabilities.ports.recallProvider` 由引擎注入进 `options.context`（本处只转发）。
    if (!reviewOnly && recallToolNames.has(options.name)) {
      if (options.name === 'recall_ask') {
        return recallUse.askTools.executeTool(
          options.name, options.input, { ...options.context, signal: options.signal },
        );
      }
      return recallUse.readTools.executeTool(options);
    }
    // 工单 261214-17：**第五条路由分支**（与 delegate / notes / skills / mcp / recall 并列）。
    // `scene_tools` 不送进 `createToolRegistry`：registry 会先按它自己的 schema 校验，形状不对。
    // 装载器只在非审查 run 存在（`sceneToolsLoader === null` ⇒ 既不声明也不路由，与 recall 的三面
    // 隔离一致）。引擎侧 `scene_tools` 自带 `replay: "safe"`（src/tools/scene-tools.js:60）⇒ resume
    // 重放不会二次装载。装载结果写进 `loadState`，下一轮 `tools: () => sceneSurface.tools()` 重算就生效。
    if (sceneToolsLoader !== null && options?.name === SCENE_TOOLS_DEFINITION.name) {
      return sceneToolsLoader.executeTool(
        SCENE_TOOLS_DEFINITION.name, options.input, options.context,
      );
    }
    // issue #211：abort signal 必须转交。引擎契约把 run 的 signal 放在 executeTool 的**顶层**
    // options.signal（erix-agent 0.17.0 orchestrator.js:324 声明 + run-snapshot-executor.js:237
    // `signal: ctx.toolSignal` 实传），而 registry.executeTool 只有 (name, input, context) 三个
    // 位置参数、没有 signal 槽位——所以 signal 只能搭 context 下去（registry.js:143
    // `executor(input, context)` 原样转给 executor）。此前包装只转 name/input/context，
    // signal 在这一步被丢弃：shell/rg 完全收不到中止，用户点「停止」后引擎侧靠
    // awaitWithAbort 竞速先返回了，但 spawn 出去的命令没人杀，要等满超时（默认 60s，
    // env 放宽可到 3600s）才停——本行是这条链路的唯一入口，别在重构中再丢一次。
    return registry.executeTool(options.name, options.input, {
      ...options.context,
      signal: options.signal,
    });
  };

  /* #delegate-p1:assembly:start */
  // issue delegation P1（2026-11-08）：**默认关**的 `delegate` 工具（子 run = 同进程嵌套的第二个
  // `runToolLoop`，不是本站 `runs` 表的一行——`runs.session_id NOT NULL` +
  // `runs_one_active_per_session` 把「子 = 真 run」坦死，见
  // `docs/design/runner-integration.md` §18.1）。四个 env 的解析与钳位在 `lib/config.js`，
  // 子 run 本体在 `lib/delegation.js`。
  // 三件不可移动的事实：① **装配在 `runToolLoop` 之前**（子的 provider / 工具实例 / jail 全部复用
  // 父的，重建就多一个可能与父漂移的边界）；② **工具面追加 `definition`**（关 ⇒ `tools` 与今天
  // 逐字相同，2065 字节的 schema 一个字节都不多带）；③ **中止串 `abortController.signal`**
  // （库自己的 `AbortController` 不接外层、前台子 `cancel` 恒 `not_owned` ⇒ 这是「用户点停止 ⇒ 子死」
  // 的唯一通路）。
  // `delegation_dir` 由 agentd 预建并 `runAsWorker` 改属主后下行（同 `notes_dir`）：agentd 跑 1001、
  // worker 跑 1002，1001 建的 755 目录 1002 写不进 ⇒ **不要**在这里自己拼 `process.env.HOME`。
  const delegateEnabled = isDelegateEnabled(process.env.ERIX_DELEGATE_ENABLED);
  // issue #537：审查 run（reviewOnly）**不建 delegation**。子 run 的工具面是
  // `[...fileTools.schemas, ...shellTools.schemas]`（见下 childTools），**不是从父 registry
  // 过滤出来的** ⇒ 父的只读过滤（装配点①②）传不到子；而子 run 自带 shell（`bash -c` 无白名单）。
  // ⇒ 审查 run 只要环境 `ERIX_DELEGATE_ENABLED=1`（FDE 全局开）就能
  // `delegate("跑 shell 把 ~/projects/foo 读出来")` 让子 run 拿 shell 逃逸出**项目目录**（#887 口径：本站没有 worktree 这层）。
  // 关掉后 `delegation` 保持 null ⇒ executeTool 里 `delegation !== null` 那条 delegate 路由自然不通。
  if (delegateEnabled && !reviewOnly && !isSubagent) {
    const delegateMax = parseDelegateMax(process.env.ERIX_DELEGATE_MAX);
    const delegateTimeout = parseDelegateChildTimeoutMs(process.env.ERIX_DELEGATE_CHILD_TIMEOUT_MS);
    for (const [name, parsed] of [
      ['ERIX_DELEGATE_MAX', delegateMax],
      ['ERIX_DELEGATE_CHILD_TIMEOUT_MS', delegateTimeout],
    ]) {
      if (parsed.clamped) {
        sendIpc(process, {
          type: MSG.LOG, run_id: runId, level: 'warn',
          msg: `${name}=${process.env[name]} 越界 ⇒ 钳到 ${parsed.value}（子 run 的超时上限受 agentd watchdog 300s 约束）`,
        });
      }
    }
    const delegationDir = typeof msg.delegation_dir === 'string' && msg.delegation_dir.length > 0
      ? msg.delegation_dir
      : path.join(process.env.HOME || '/home/erix', 'delegation');
    if (typeof msg.delegation_dir !== 'string' || msg.delegation_dir.length === 0) {
      sendIpc(process, {
        type: MSG.LOG, run_id: runId, level: 'warn',
        msg: 'delegation_dir missing from RUN_START (old agentd?), fallback to $HOME/delegation',
      });
    }
    try {
      delegation = createStationDelegation({
        // **本站真 runId**，不是 transcriptKey（工单 §5 判据 1）。
        parentRunId: runId,
        parentCwd: cwd,
        delegationDir,
        maxConcurrent: delegateMax.value,
        childDeadlineMs: delegateTimeout.value,
        // 中止级联的唯一入口（父 abort ⇒ 子请求的 IPC 可中止）。
        parentSignal: abortController.signal,
        // issue #1301（M1）：远程薄壳——把「跑一个子 run」转成一条**可中止、有界超时**的 IPC 给 agentd。
        // `signal` 由 `runChild` 合成（父 abort + 请求 signal + 子取消 + 宿主超时）；`deadlineMs` 交 agentd 计时，
        // worker 侧的 `timeoutMs` 只是“agentd 本身卡死”时的兵（取 deadline + 宽限缓冲，让 agentd 的回包先到）。
        submitRunRequest: ({ childRunId, task, cwd: childCwd, deadlineMs, signal, background }) => ipcRequest(
          MSG.SUBAGENT_RUN_REQUEST,
          // issue #1303 T9：`background` 透传给 agentd——真的后台 ⇒ agentd **立即**回 detached ack（子已起、
          // 在跑），不等子终态；`max_concurrent` 是父侧 delegate 的并发上限，agentd 报终态时用它 `release`
          // （`release` 只扫 `[0,maxConcurrent)` 的槽，不一致就漏还 ⇒ 必须与 acquire 同值）。
          { run_id: runId, child_run_id: childRunId, task, cwd: childCwd, deadlineMs,
            ...(background === true ? { background: true } : {}), max_concurrent: delegateMax.value },
          { signal, timeoutMs: (Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : delegateTimeout.value) + 30_000 },
        ),
        // issue #1303 T9：取消一个不在本进程 owned 的（脱离式）后台子 ⇒ 转交 agentd abort。
        // 整条回包 resolve：`{ok:true,aborted:true}` ⇒ 返回（库展开）；否则抛错 → cancel_failed。
        submitCancelRequest: ({ childRunId }) => ipcRequest(
          MSG.SUBAGENT_CANCEL_REQUEST,
          { run_id: runId, child_run_id: childRunId },
          { timeoutMs: 15_000 },
        ).then((msg) => {
          if (msg?.ok === true) return { ok: true, ...(msg.aborted === true ? { aborted: true } : {}) };
          throw new Error(`cancel child rejected: ${msg?.reason ?? msg?.error?.code ?? 'unknown'}`);
        }),
        // issue #1304 M3 T11a：delegate 控制面（list/status/result/tail/cancel）转交 agentd → portal 读 DB。
        // 整条回包 resolve：`{ok:true,result}` ⇒ 返回 `result`（已是逐字对齐上游形状的控制面结果）；
        // `{ok:false,error}` / IPC 抛错 ⇒ 抛错（`createStationDelegation.execute` 归一成工具错误，不向上抛）。
        submitControlRequest: ({ action, childRunId, limit }) => ipcRequest(
          MSG.SUBAGENT_CONTROL_REQUEST,
          { run_id: runId, action, ...(childRunId !== undefined ? { child_run_id: childRunId } : {}), ...(limit !== undefined ? { limit } : {}) },
          { timeoutMs: 15_000 },
        ).then((msg) => {
          if (msg?.ok === true) return msg.result;
          throw Object.assign(new Error(`control request rejected: ${msg?.error?.code ?? 'unknown'}${msg?.error?.message ? `: ${msg.error.message}` : ''}`), { controlError: msg?.error });
        }),
        logger: (level, logMsg, fields = {}) => sendIpc(process, {
          type: MSG.LOG, run_id: runId, level,
          msg: `${logMsg}${fields.childRunId ? ` [child=${fields.childRunId}]` : ''}`
            + `${fields.reason ? ` reason=${fields.reason}${fields.normalized ? `→${fields.normalized}` : ''}` : ''}`
            + `${fields.err ? ` ${fields.err}` : ''}${fields.notification ? ` ${fields.notification}` : ''}`,
        }),
      });
      // issue #1303（评审 #1322）：接上 detached 子终态通知的去活钩子（agentd 发 SUBAGENT_CHILD_TERMINAL 时调）。
      detachedTerminalSink = (rid) => { delegation?.markChildTerminal(rid); };
      // issue #1303（评审 #1322 P1-3 / 四轮测试质量）：接上启动播种钩子并 flush 早到缓存（仍在首个 reconcile 之前）。
      // 抽成 `wireDetachedSeedSink`（真执行、可被单测直接驱动），startRun 只负责在 delegation 就绪时调它。
      wireDetachedSeedSink((rid) => { try { delegation?.markChildLive(rid); } catch { /* best-effort */ } });
    } catch (err) {
      // delegation 是加分项：装配失败只 warn，**不把 run 打死**（同 notes/skills 的降级口径）。
      delegation = null;
      detachedTerminalSink = null;
      detachedSeedSink = null;
      sendIpc(process, {
        type: MSG.LOG, run_id: runId, level: 'warn',
        msg: `delegate unavailable, run continues without it: ${String(err?.message ?? err)}`,
      });
    }
  }
  // 工具面（工单 §3-2）：**关掉时逐字等于 `baseToolSchemas`**（判据 7），开了才多一个 `delegate`。
  const tools = [...baseToolSchemas, ...(delegation !== null ? [delegation.definition] : [])];
  // 工单 261214-17：`runToolLoop` 的 `tools` 改成**每轮现算**的 `() => sceneSurface.tools()` 后，
  // 场景面之外还要恒在场的那一拨（`delegate` + `scene_tools` 装载器本身）从纯函数补进去。
  // ⚠ 少了 `scene_tools` ⇒ 目录里的场景一个都装不上（评审 PR #1139 的 blocker），判据 K7 钉它。
  const extraDirectSchemas = buildExtraDirectSchemas({ baseToolSchemas, tools, sceneToolsLoader });
  /* #delegate-p1:assembly:end */

  /* #392:C-fold-notes:start */
  // issue #392（C 片）：折叠摘要投递成笔记。**A 片让折叠产出替代物，本行让它落地**——没有这一步，
  // 用户侧感知与「静默硬删」完全一致（摘要产出来了就扔了）。「折一次记一次」这条不变量在这里闭环。
  // 投递是宿主的事：引擎里没有 notesStore 句柄（erix-agent#470 定调），所以 `onFoldSummary` 只是出口，
  // 写注由 `noteTools.executors('note_take', …)` 完成（作用域 = B 片的 scopeRef=sessionId，此处不传
  // scopeRef/runId——工厂绑定，传了就是伪造 __erix）。写注失败只 warn（`fatal:false`），绝不打死 run。
  // notes 不可用时（lib/notes-tools.js 降级路径：executors 非函数）⇒ 整体不接线，行为退回 A 片。
  //
  // issue #626：这是只读闸的**第四条旁路**。前三条（delegate / note / skill，PR #568）都在
  // `executeTool` 这条路上，而本钩子**直调 `noteTools.executors('note_take', …)`**
  // （见 lib/fold-notes.js:43），根本不经 `executeTool` ⇒ worker.js:764 那条
  // `if (!reviewOnly && noteTools.executeTool && …)` 管不到它。
  // 「只读面」= 模型能调的工具 ∪ **宿主回调里会写东西的钩子**；前几轮只审了前者。
  // 口径：新增任何 `executors(...)` 直调点时都要问一句「review run 会走到吗」。
  // 修法与 note 路由同口径：reviewOnly 时**不构建 sink**（onFoldSummary 不接线 ⇒ 折叠仍产出
  // 替代物、仍进上下文，只是不往会话 notes 写行——审查 run 本来也没有 note 可翻）。
  const foldNoteSink = foldSemanticGating({ isSubagent, reviewOnly, noteTools }).foldNoteSinkEnabled
    ? createFoldNoteSink({
      noteTools,
      runId,
      onDeliveryError: (info) => sendIpc(process, {
        type: MSG.LOG, run_id: runId, level: 'warn',
        msg: `fold summary note delivery failed (operation=onFoldSummary phase=${info?.phase ?? 'fold_summary_delivery'} fatal=false seq=${info?.seq ?? '-'} key=${info?.key ?? '-'})`
          + `: ${info?.reason ?? info?.message ?? 'unknown'}`,
      }),
    })
    : null;
  /* #392:C-fold-notes:end */

  // P3 PR②a：portal 已在 POST 事务内预写 `:input:<messageId>`。
  // 空本子（旧 ticket）走引擎 round 0 seed；已有档案直接 resume；旧 ticket 沿用 ticket.resume。
  // resume=true 对齐 repl.js:656：不传 initialMessages/initialUserMessage（恢复记录即完整上文）。
  // ⚠️ 放在 runToolLoop 主 try 之外：load 失败 = 崩溃语义（exit 1 无 RUN_FINISHED）——
  // agentd 视同为 worker 崩溃走 releaseAndRequeue；
  // 不发 RUN_FINISHED failed（那才是 U2 终态，瞬时不应把用户 run 打死）。
  let transcriptPlan = { resume: msg.resume === true };
  if (sessionId && messageId) {
    try {
      const records = await store.load(transcriptKey);
      transcriptPlan = planTranscriptSeed({
        records, transcriptKey, messageId, legacyResume: msg.resume === true,
      });
    } catch (err) {
      sendIpc(process, {
        type: MSG.LOG, run_id: runId, level: 'warn',
        msg: `transcript load failed, exit for requeue: ${String(err?.message ?? err)}`,
      });
      // 延迟退出让 LOG 入队（同 finally 的 200ms 约定）。
      setTimeout(() => process.exit(1), 200);
      return;
    }
  }

  // issue #1128：轮预算**只在这里读一次**——`config.run.maxRounds` 与终局那条撞墙告警必须是同一个值
  // （两处各调一次 `parseMaxRounds` 就是两本账：env 被人在 run 中途改过时它们会分叉）。
  // ⚠ 声明在 `try` **外面**：失败路径（下面的 `catch`）也要读它，声明在 try 块内时 catch 看不见它。
  const maxRoundsBudget = parseMaxRounds(process.env.ERIX_MAX_ROUNDS);
  try {
    // issue #1206：`tool_call_delta` 的每 run 规范化器（按 `tool_call_id` 记「已开过首帧」）。
    // 放在这里（而不是文件顶部）是为了不动 `runner/worker.js:1303-1305` / `:1310` 那组行号坐标
    // （`deploy/env-legs-exceptions.json` 钉着，`portal/test/deploy-env-delegate.test.js` 会红）。
    const normalizeToolCallDelta = createToolCallDeltaNormalizer();
    // 切片 3（MCP 平台 §4）：角色段 + MCP 目录段。两段都是**纯函数 + 只来自输入**：
    // role 来自 RUN_START（agentd 从 claim ticket 透传 `role_name` / `role_description`），
    // 目录来自 run 启动时 agentd 代取的 `servers`。空 ⇒ 各自 `''` ⇒ system prompt 逐字节不变。
    const roleSection = renderRoleSection({
      roleName: msg?.role_name ?? null,
      roleDescription: msg?.role_description ?? null,
    });
    const mcpCatalogSection = renderMcpCatalogSection(mcpServers);
    const result = await runToolLoop({
      provider,
      // erix-agent 0.28.0（上游 issue #498 S3）起「一个值只有一个住址」：**数据**只能写进
      // `config.<组>.<叶>`，写成扁平顶层键**在启动期就抛**（逐字：
      // `unknown runToolLoop option: "maxRounds" (its canonical home is config.run.maxRounds;
      // the flat spelling is rejected)`）。本站走**直连** runToolLoop ⇒ 这棵树是唯一的写侧住址。
      // ⚠ 观察者与端口**仍是顶层选项**，一个都不许搬进来：`provider` / `tools` / `executeTool` /
      //   `store` / `signal` / `semanticStateProvider` / 12 个 `on*` / `diagnostics`
      //   （0.29 的顶层白名单 = 引擎 `src/loop/option-normalization.js#RUN_TOOL_LOOP_OPTION_NAMES`）。
      // ⚠ 0.28 只搬**写侧**：引擎读侧仍是 `effectiveOptions.<扁平名>`（展开相写回），所以本次迁移
      //   对 run 的语义是零变化。判据：runner/test/worker-options-address.test.js（顶层键 ⊆ 引擎白名单）
      //   与 runner/test/model-metadata.test.js / fold-strategy.test.js / replay-policy.test.js（值仍真到引擎）。
      config: {
        // issue #309 切片 2：模型元数据 + 显式 max_tokens（值已在 resolveModelMetadata 里钳过）。
        // 命名纪律（决策者定稿）：camelCase 三键（contextWindowTokens / maxOutputTokens / maxTokens）
        // **在本文件里只允许出现在下面这一对 #309 标记之间**（引擎入参的唯一映射点）。措辞刻意
        // 不说「全站」：锁只数 worker.js（见 model-metadata.test.js 那条用例）；runner 侧过去另有一处
        // `maxTokens: 512`（`lib/session-title.js` 给 provider.chat 用），#322 已随该文件一并删除。
        // 防漂移锁：runner/test/model-metadata.test.js（从 worker.js 源码正则数次数，不 import worker）。
        // 0.28 之后它们的住址是 `config.metadata.modelMetadata` 与 `config.tuning.maxTokens`，而
        // `task`（§1.3 硬注意-1 要求显式传）住在同组的 `config.metadata.task` ⇒ **整组**在这里一次
        // 给出。别在别处再写第二个 `metadata:` / `tuning:`（同名字面量后写者胜 = 静默丢掉元数据）。
        // 已知副作用（都核过行号，**不要顺手修**）：
        //   - wrap-up 归一化 judge 的请求**继承**宿主 maxTokens（orchestrator.js:3115
        //     `if (maxTokens !== undefined) requestForJudge.maxTokens = maxTokens`）⇒ 它的输出上限从
        //     「provider 默认」变成我们那个数（**变严**，不是变松）；
        //   - round judge / 扩轮 judge **不受影响**（:2319 固定 `maxTokens: 1024`，另一条路径）；
        //     - fold-llm 压缩 summarizer 也继承 maxTokens（0.29.0 `orchestrator.js` 的摘要那一发）
        //       ——**自 #438 切片 B 起本站真选了 `fold-llm` ⇒ 这条路现在是活的**。
        //     ⚠ 0.29.0 起这条口径的**一半**已经落地：erix-agent #493 把摘要的 maxTokens 改成
        //     `min(宿主 maxTokens, context.maxSummaryTokens ?? 缺省)`；**0.39.0 起（上游 #1195）缺省不再是
        //     写死的 1400，而是按窗口派生的 `max(1400, 白板上限 + 700)`**
        //     （`max(1400, clamp(floor(窗口 × 0.5%), 300, 4000) + 700)`，`src/board-budget.js`：
        //     128k ⇒ 1400、256k ⇒ 2010、512k ⇒ 3321、1M ⇒ 4700；宿主显式传 `context.maxSummaryTokens`
        //     时那个值逐字权威）。**本站不传 `context.maxSummaryTokens`** ⇒ 吃派生缺省；本站那个按窗口算出来的
        //     `max_output_tokens`（实测 32 768）在摘要这条路上仍不再说了算（32 768 → 1400~4700，方向仍是**变严**）。
        //     判据：`runner/test/compact-knobs.test.js` K5（上游默认值 = 本站裁定值）与
        //     `runner/test/fold-strategy.test.js` A5（四个上限**故意不在场**）。
        /* #309:engine-model-params:start */
        metadata: {
          task,
          ...(engineModelMetadata ? {
            modelMetadata: {
              contextWindowTokens: engineModelMetadata.context_window,
              maxOutputTokens: engineModelMetadata.max_output_tokens,
            },
          } : {}),
        },
        tuning: {
          ...(engineModelMetadata ? { maxTokens: engineModelMetadata.max_output_tokens } : {}),
        },
        /* #309:engine-model-params:end */
        // 0) system prompt（issue #64 R2）：交付物落盘、收尾回复只写摘要不贴代码全文。
        // 8) wrapup 显式关（§6.3-8，对话型宿主）；种子片段对齐上游 CLI 的
        // `...(resume ? {} : { initialUserMessage })`：resume 不传任何种子选项（恢复记录即完整上文），
        // 空本子只种 `initialUserMessage`。
        // P3 PR③：会话历史文本注入（issue #69）已退役 —— 两个分支都永不传 `initialMessages`，
        // 上下文唯一来源 = transcript（conversation-state.md §6 契约③）。
        input: {
          // issue #451：AGENTS.md 链已由宿主注入（`agentsMdSection` 为空时**逐字节等于**原 SYSTEM_PROMPT）。
          // 切片 3：角色段 + MCP 目录段（空时各自 `''`，system 逐字节不变）。顺序固定：
          // SYSTEM_PROMPT → runContext（你在哪）→ AGENTS.md → 角色（你是谁）→ MCP 目录（你能调什么）
          // → 平台技能 → locale。runner/test/system-prompt.test.js 与 role-mcp-prompt.test.js 钉死它。
          // issue #595：末尾再拼一段「平台技能」（`capabilitySection` 为空时同上，逐字节不变）。
          // 决策者 2026-12-14：`runContextSection` 紧跟 SYSTEM_PROMPT——它讲的是「你在哪个目录」，
          // 排在其余按工位变化的内容之前；同目录下逐字节相同（cwd 改绑那一次会重算前缀，见上）。
          // 防漂移锁：runner/test/system-prompt.test.js 数本行的拼装形状（裸常量 = 注入整条死掉且不报错）。
          system: SYSTEM_PROMPT + runContextSection + agentsMdSection + roleSection + mcpCatalogSection + capabilitySection + localeSection,
          // issue #1301：子 run 用**子 profile 的 system**（放在父字面量之后，用 spread 覆盖；object
          // 后键胜出 ⇒ 子拿到 CHILD_SYSTEM_PROMPT，父不变）。父拼装字面量逐字保留（system-prompt 锁钉它）。
          ...(isSubagent ? { system: CHILD_SYSTEM_PROMPT + runContextSection } : {}),
          wrapup: false,
          ...buildEngineSeedOptions({ resume: transcriptPlan.resume === true, task }),
        },
        folding: {
          // issue #392（A 片）：**显式选折叠策略，唯一目的是让折叠产出确定性替代物**。
          // 此前本站连 `context` 都不传 ⇒ 超预算时引擎自己 `createSlidingWindowStrategy()` 兜底
          // （0.25.0 `loop/orchestrator.js:3136` 那条 fallback）。真机标本（erix-station 现网会话
          // `bdef6dd7`，erix-agent 0.25.0，195 轮 / 12 run / 666 条轮记录）：7 次整轮折叠**全部**是
          // slidingWindow，账本里 `foldedSummary` 与 `navigationRecord` 各 **0 行**、`summary` 恒
          // `"missing"`、`[已折叠]` 占位 0 条（`stubFor` 没人给 ⇒ `resolveFoldStubs` 直接返回 `[]`）
          // ⇒ 一次折叠 = 从第 1 轮起到 `budget-6` 轮的**整块静默硬删**（单次最多折走 32.7 万 token），
          // 模型事后既不知道自己少了什么、也无从判断该去哪找。**这条静默不是 bug 而是本站选的后果**。
          // 换成 `fold-statistical`（同版本、零 LLM、零调用成本）之后：机械摘要被 **prepend 进 head**
          // （`compact/fold-statistical.js:546` → `formatFoldSummary`：范围句 + 工具足迹 + 导航记录 +
          // `[已折叠]` 占位 + 锚点节，本会话实测那一份 732 B）⇒ ① 模型当场看得见「早期第 1–107 轮已
          // 折叠」这类事实；② 因为它是真进了请求的正文，`orchestrator.js:3257` 的
          // `fedSummaryText !== ""` 成立 ⇒ 同一份摘要**同时进账本**（`record.foldedSummary`，#326 wo-C）
          // ⇒ 宿主横幅与引擎喂给 judge 的轮次历史第一次有料（此前两者只能看见 `"missing"`）。
          // ⚠ 三件**不要**把本行读成的事：
          //   ① **不是为了少折**。0.25.0 的 `selectFoldedRounds` 对两种策略都是「折掉除最后
          //      `keepRounds` 轮以外的全部」，没有按预算缺口比例裁剪的逻辑（真机每次折到预算的
          //      1.4%–5.4% 就是这个）⇒ 那是 erix-agent#464 的 C 档，**仍未做**，本行不改变它。
          //   ② **`keepRounds` 现在显式传 6**（#438 切片 B）。历史：0.25.0 里 `context.keepRounds`
          //      既不进工厂入参也不在调用期白名单里 ⇒ 当时传了没人读（#331 那根「没人读的光纤」）；
          //      0.26.0 起引擎真读它（`orchestrator.js:3856` 的 `?? 6`），0.29.0 仍读 ⇒ 现在写它才
          //      有意义。判据钉在 `runner/test/fold-strategy.test.js` A2（**删掉这一行必须红**）。
          //   ③ **策略自 #438 切片 B 起 = `fold-llm`**（决策者 2026-11-02 定，推翻此前「留在
          //      `fold-statistical`」的裁定）。理由：上游在语义折叠上投的大功夫，以及本站为它建好的
          //      三处面——#392-C 折叠写注、#392-D 横幅两态、A2 降级告警——在 `fold-statistical` 下
          //      **结构上不可达**（那些键只有 `fold-llm` 会写，契约不是 bug），等于三处死代码。
          //      §8.73 三条闸门的状态：① 上游六张 PR（#482/#487/#488/#489/#490/#493）随 0.29.0
          //      **已发版 ⇒ 满足**；②③（隔离实例真长会话看 `degradeKind` / `finishReason` / 摘要
          //      字节数 / 横幅，并量住每轮多花的时间与字节）**由主 agent 真机量**，量不过就一行退回
          //      `fold-statistical`（本行 + `runner/test/fold-strategy.test.js` 的判据同改）。
          //   ④ **`keepRounds: 6` 必须显式传**（决策者定；不靠引擎缺省）。两条事实按 0.38 现读，不许写错：
          //      · 0.35/0.36 **已删掉**旧的 `compactionContext.keepRounds ?? 6` 缺省（上游 issue 261201-06）
          //        ⇒ **未配置 = 根本不注入这个键** ⇒ 策略走**比例路径**（0.38 `orchestrator.js:4415-4428`：注释原话
          //        「旧代码写死 `?? 6` 会让策略永远看到 "explicit"、比例路径从引擎入口走不到」）。本站**显式传 6**
          //        ⇒ 策略看到 explicit；正因如此，只有显式写出来才能被 `fold-strategy.test.js` A2 的
          //        「删掉这一行必须红」钉住——删了会掉进比例路径，**不是**「行为没变」。
          //      · 即便显式传了，`estimatedTokens / budgetTokens > 2` 时引擎仍把它收紧成 `Math.min(配置值, 2)`
          //        （0.38 `orchestrator.js:4421-4422`）⇒ **小窗口高负载下实际会掉到 2，这是设计**，不是本站配错。
          // **显式传**的两条摘要死线（工单 261204-03 / S3c，实测证据见下）：
          //   · `summarizerTimeoutMs: 60_000`（单发上限）+ `summarizerBudgetMs: 300_000`（整条摘要步骤的死线）。
          //     为什么破例写死（§8.73 本来是「省略 = 用上游默认」）：**默认值会整条 run 打死**。上游缺省是
          //     单发 30s（`provider-summarizer.js:170`）+ 整步 30s（`fold-llm.js:618`），而这两条是**首发与超窗
          //     重试共享**的一条死线 ⇒ 大折叠（本次账本 ~13.6 万 token 上下文）在重试那一发只剩 7.5–9.1s。
          //     实测两次（同一 runId，`fold summarizer timed out after 7569ms` / `9081ms`）⇒ 0.35 把摘要器失败
          //     定成**终态错误**（不是降级）⇒ 整条 run 死。上游自己的 `scripts/fold-e2e.mjs` 也正是因为这条
          //     显式写 60s / 300s（注释原话：「默认单步预算 30s / 单发 30s 会中途超时 ⇒ summarizer_failed、
          //     整个折叠回滚」）。代价：单次折叠最坏从 30s 变 300s（只在真折叠时发生）。
          // 仍然**不传**（各自一条负例判据钉住「不在场」，`fold-strategy.test.js` A5/A6）：
          //   · 其余上限（`firstByteTimeoutMs` / `maxSummaryBytes` / `maxSummaryTokens`）——上游缺省即本站裁定值；
          //   · `workingSetRecentRounds`（上游默认关；#612 实测打开更贵，只在主 agent 的测量里当对照臂）；
          //   · `foldAtRatio`、`config.continuity.handoff`。
          // 不给 env 旋钮：策略与尾窗不是运维参数（改它要改的是判据不是配置），且 #331 的前例摆在那儿。
          // ⚠ `assertCompactContext` 不是装饰，但它**不再**是唯一那道闸。⚠ 口径更正（#438 切片 A
          //   复核，此前这里写的是「上游校验一次也不会触发」——**那句在 0.28.0 起已不成立**）：
          //   erix-agent #496 S1 把 `assertSemanticOptionValues` 放进了**两条路的公共前置**
          //   ⇒ 直连路径现在也校（实测：`summarizerTimeout` 拼错 ⇒ `unknown assembly policy context
          //   option`；`maxSummaryTokens:'abc'` ⇒ `must be a positive integer`）。
          //   本层仍然保留，理由变成两条，都是引擎**给不了**的：
          //     ① **引擎漏校 `keepRounds`**（0.29.0 实测 `keepRounds: -1` 直连跑通不报错，而
          //        `selectFoldedRounds` 的 `target = max(0, rounds.length - keepRounds)` 会把**尾部轮
          //        也折掉**）⇒ 本层是「0 合法 / 负数拒」这条口径的唯一执行点；
          //     ② 本站口径的 fail-fast：抛在这里走 #212 失败信封（`RUN_FINISHED failed` + 人能读的
          //        reason），比引擎的裸 TypeError 或 exit 1 无终态都好定位。
          // 0.28 起它的住址是 `config.folding.context`（值本身逐字节不变）。
          /* #392:context-strategy:start */
          context: assertCompactContext({
            keepRounds: 6,
            summarizerTimeoutMs: 60_000,
            summarizerBudgetMs: 300_000,
            // ── 工单 261204-09：recall 的 context 键（261204-12 起只剩一条）──
            // 审查 run（RUN_REVIEW_ONLY=1）连这条 context 键都不写，与「只读三件套」同一隔离纪律
            // （审查 run 不需翻自己历史）。守卫的写法有两层原因，缺一不可：
            //   ① 用 `typeof reviewOnly` 不是洁癖：这段块被 compact-knobs.test.js K1/K7 与
            //     fold-strategy.test.js #438-B1/B2 用 `new Function('assertCompactContext', …)` 求值，
            //     那个作用域里没有 `reviewOnly`，裸引用会 ReferenceError；`typeof` 在未声明时不抛。
            //   ② 条件写成 `reviewOnly === false`（而不是 `!reviewOnly`）：上面那批测试**不传**
            //     `reviewOnly` ⇒ `typeof … !== 'undefined'` 为假 ⇒ 短路取 `{}` ⇒ recall 键**不进块**，
            //     而 B1/B2 对块内键集做 `deepEqual(Object.keys(context).sort(), 恰好三个键)` 的守卫
            //     （#331「没人读的光纤」）因此**不破**。真 worker：非审查 run ⇒ `reviewOnly === false`
            //     成立 ⇒ recall 键进 folding.context；审查 run ⇒ `reviewOnly === true` ⇒ 不进。
            //   （本单自己的 recall-wiring.test.js 把 `reviewOnly` 作为 new Function 形参传进去，
            //   两态都能逐字断言。）
            ...(typeof reviewOnly !== 'undefined' && reviewOnly === false ? {
              // 写死 60_000（决策者定，与 summarizerTimeoutMs 同一族：不给 env 旋钮。
              //   不给的话引擎不注入该键 ⇒ 走「每次子调用不带超时」。
              recallTimeoutMs: 60_000,
              // 工单 261204-12：回忆子代理「单次调用做几次工具检索」那一档 context 键本站**不传**
              //   ⇒ 不暴露这个旋钮、**走引擎缺省 6**。换算：引擎按 `maxTurns = maxToolCalls + 4` 定
              //   上限 ⇒ 缺省 6 ⇒ 一次 `recall_ask` 至多 6 + 4 = **10 次模型请求**。四条理由（决策者拍板）：
              //   ① 它是**策略参数**（子代理的检索深度），不是运维参数——与上面 `#392` 段那条既有纪律
              //      同族（策略与折叠参数不是运维参数，不许加 env 旋钮）：FDE 管理员没有任何信息去判断
              //      「我这个工位该 grep 几轮」。
              //   ② 它曾是一格 runtime setting，但 portal 的 runtime setting **没有到 runner 的下发线**
              //      （现有五格都是 portal 自己的旋钮；runner 面靠 provisioner 建容器时注入 env）
              //      ⇒ 管理台里「看得见、改不动」，hint 自己写着「改它不产生实际效果」——摆一个
              //      假输入框比不露更糟，那一格已删。
              //   ③ 它不是好的成本杠杆：6→4 只省 20% 请求，代价是回忆质量下降；真要省成本，杠杆是
              //      换 fold 模型槽或干脆不挂 `recall_ask`。
              //   ④ 旧默认 4 是拍脑袋定的成本上限，**没有任何测量支撑**；既然不暴露，就没有理由偏离
              //      上游缺省。
              //   ⚠ 上面那条 `recallTimeoutMs` **保留不动**：它是一条死线（不给 ⇒ 引擎不注入该键
              //     ⇒ 走「每次子调用不带超时」，那是真缺口），不是本段要撤的那类可调旋钮。
            } : {}),
            // issue #1177 片 B：折叠摘要器提示词覆盖（`{system?,promptGuide?}`）。与上面 recall 分支
            //   同一个守卫纪律：用 `typeof … !== 'undefined'`——这段块被 compact-knobs.test.js K1/K7 与
            //   fold-strategy.test.js B1/B2 用 `new Function('assertCompactContext', …)` 求值，那个作用域里没有
            //   `engineSummarizerPrompt`，裸引用会 ReferenceError；`typeof` 在未声明时不抛 ⇒ 测试路径短路取 `{}`
            //   ⇒ context 键集逐字节不变（B1/B2 的三键 deepEqual 不破）。真 worker：有值⇒进键，无值⇒不进。
            ...(typeof engineSummarizerPrompt !== 'undefined' && engineSummarizerPrompt
              ? { summarizerPrompt: engineSummarizerPrompt }
              : {}),
          }),
          /* #392:context-strategy:end */
          // ── issue #440：工具结果折叠的两个旋钮（A/B 的开关）─────────────────────────────────
          // 为什么单独立一对标记：这两个值是**待验证的裁定**，回退 = 删掉标记区间里那两行（一行回退，
          // 别翻代码）。⚠ 集中在这**一处**，且**不许**加 env 旋钮（§8.73 口径：策略与折叠参数不是
          // 运维参数，A/B 由主 agent 改这一处 + 重新部署来做）。
          //
          // 三条事实（判据会查，`runner/test/fold-strategy.test.js` B4/B5）：
          //   ① 引擎默认（0.38 现读：读侧不是「一个裸 `??`」而是**三分支**，`orchestrator.js:940-942` =
          //      `resolvedToolResultTtl = toolResultTtl === undefined && cacheCapable === true ? 0 : toolResultTtl ?? TOOL_RESULT_TTL_DEFAULT`）：
          //      · **未配置 + `cacheCapable === true` ⇒ 0**（**不是** 2：缓存感知时默认就把工具结果折掉）；
          //      · 未配置 + 非 cacheCapable ⇒ `TOOL_RESULT_TTL_DEFAULT`（= 2，`src/loop/tool-result-ttl.js:16-17`）；
          //      · 配了 ⇒ 原样用。`toolResultFoldMinTokens` 那侧才是裸 `??` 缺省 4000。
          //      本站两个旋钮**都显式传**（见下方 #440 标记区间），所以「未配置」那两支对本站都不生效——但注释口径必须写全）。
          //   ② 为什么本站想调大：**机制上的理由，不是实测结论**。多轮任务里 `ttl = 2` 意味着工具结果
          //      **两轮后**就变成占位符 ⇒ 模型要回头引用同一份内容时**可能重读**（重复 token）；
          //      而 `minTokens = 4000` 让大结果先被 TTL 层折掉、策略层（fold-llm）可能因此**从不触发**
          //      （工单里那条「13 KB ⇒ TTL 折 9 次、上下文压到 ~22 K、策略层一次没跑」是**另一场景的
          //      早期观测**，本片未复现；v0.1.46 基线上 TTL 层 0 次触发，见③）。
          //      小文件 2.6 KB < 4000 反过来 ⇒ TTL 不折，全靠策略层/兜底层在折。
          //      ⇒「谁在折」此前完全由这两个默认值决定，本站从没碰过 —— 这是本片存在的理由。
          //   ③ **本片无法用 A/B 证明收益，这一点必须写在台账上**（v0.1.46 真机基线，主 agent 量）：
          //      12 个文件 × 15 128 B = **4971 token**（已过 `minTokens = 4000` 门槛）、8 轮、
          //      `budget ≈ 460K` ⇒ 观测到 **0 条 `compaction` 事件**，且 `round_end.usage.input_tokens`
          //      **单调递增** 4891 → 10639 → 18403 → 26962 → 43266 → 55463 → 68010 → 90263
          //      （TTL 若真折过，input 必然回落）。原因是引擎侧条件叠加（`src/compact/pipeline.js:21-26`）：
          //      TTL 的 `shouldSchedule` 要求 `effectiveMaxRounds - budgetRounds > 2` **且**
          //      `lowBudgetPrompted !== true`，再叠加 `tool-result-ttl.js` 的 `age >= ttl` 与
          //      `estimateTokens(text) >= minTokens`（`age` 读 `block.erix.round`，
          //      `tool-result-ttl.js:203`；引擎确实写它，`run-snapshot-executor.js:472`）。
          //      ⇒ 当前预算下 TTL 层**一次都没触发**，所以「调大 ttl / minTokens 更省」**没有被验证**，
          //      也不许拿任何一次测量去声称它被验证了。真正的 A/B 要在大预算压力场景下做（主 agent）。
          //      **这是待验证的裁定，不是定论**：如果量出来更贵，回退 = 删掉标记区间里那两行
          //      （不要改成注释掉的死代码——注释掉的配置会被下一个人当成「曾经有用」）。
          //
          // 校验归属（261115 在装着的 0.33.0 上现查重定）：这两个叶子在 `config.folding` **组层**、
          // 不在 `folding.context` 里 ⇒ `assertCompactContext` 管不到；而**引擎从 0.33.0 起自己校**
          // （`folding.toolResultTtl` / `folding.toolResultFoldMinTokens` 已进 `CONFIG_LEAF_VALUE_RULE_PATHS`，
          // 真 `runToolLoop` 实测 `'6'` / `-1` / `1.5` 启动期就 TypeError，`0` 与正整数过）
          // ⇒ 本站那道重复的 `assertFoldingToolResultKnobs` 已退役成注释（#530 / D3，理由见
          // `lib/compact-knobs.js` 的同名段）：两套校验重叠时，真正会错的是不生效的那一半。
          /* #440:ttl-knobs:start */
          // 261214-27（决策者 2026-12-14，依据 issue #1153 那次 79 轮长任务的实测）：
          //   ttl 层 77 次触发、省 2.25M tokens，但 input 还是 7k→126k、同一个 714 行源码被重读 20 次
          //   （TTL 折出的是**空白占位符**，没有摘要也没有导航记录 ⇒ 模型忘了就重读，省下的又花回去）。
          //   抬阈值：大结果多活 6 轮（6→12），且只有 ≥30k tokens 的结果才够得着这个门槛（8000→30000；
          //   714 行带中文注释的源码约 10–15k tokens，原来正好卡在 8000 上被折走）。
          //   ⚠ 这仍是**待验证的裁定**（要量 input 曲线 / 策略层触发次数 / 重复 readFile）；若量出来更贵，
          //   下一步是把 toolResultTtl 设成 0（关掉 TTL 层，把预算压力交给策略层），回退 = 改回这两行。
          toolResultTtl: TOOL_RESULT_TTL_ROUNDS,
          toolResultFoldMinTokens: foldMinTokens,
          /* #440:ttl-knobs:end */
        },
        run: {
          // issue #81 P2：引擎 store key = transcript key（sessionId），非真 runId。
          runId: transcriptKey,
          resume: transcriptPlan.resume === true,
          // maxRounds：env ERIX_MAX_ROUNDS 可调（默认 16；2026-09-24 用户拍板自 8 上调，与上游
          // judge 常规搭配 DEFAULT_REFLECTION_MIN_ROUNDS=16 对齐）。改值 = 改容器 env + 重建容器，
          // 不需重建镜像（provisioner 注入，docs/env.md 登记）。
          maxRounds: isSubagent ? CHILD_ROUNDS_UNBOUNDED : maxRoundsBudget,
          // 0.28 新增的值规则（issue #538）：`config.run.stream` 必须是**布尔**，非布尔在两条路
          // 的入口都抛（`1` / `0` / `"yes"` / `null` 全拒）。本站传 true，保持原样。
          stream: true,
          // issue #288（缺陷 C）：崩溃恢复时**不再盲目重放**挂起工具 —— 交给引擎 0.18.0 已有的能力，
          // 本站只是接线。真机标本：一条 `sleep 360` 的 shell 被 watchdog 杀掉后，resume 把**同一个
          // `tool_use` 从头再执行一遍**（`run_events` 里同 `call_id` 出现 3 条 `tool_use`）——非幂等命令
          // （kill 旧进程、重启 backend/vite、重跑测试）每轮真的再掀一次桌。
          // 引擎读点（erix-agent **0.18.0**，已逐个核过行号；0.29.0 只搬写侧住址，读侧与取值校验未变）：
          //   - `loop/orchestrator.js:425` 选项文档；`:558` **默认 `"always-replay"`**（= 本站原来的行为）；
          //     `:634-635` 取值校验（只认两个字面量，写错就 TypeError，不会静默退化）。
          //   - `:2565-2620` resume 分支：`:2571` 门 `replayPolicy === "per-tool-declaration" && resumePendingTool.replay !== "safe"`
          //     ⇒ **不调 executor**，合成一条 `is_error: true` + `executionStatus: "interrupted"` 的 tool_result
          //     （:2586-2597，正文带已捕获的部分输出），并发 `tool_replay_decision_required`
          //     （:2605-2614，`requiresHostDecision: true`）；**引擎自己不重试**，是否重跑交给模型。
          //   - `replay` 的值从哪来：`resume-manager.js:256-264` 把 `run snapshot.pendingToolUses` 灌进
          //     `resumePendingTools`，而条目上的 `replay` 是崩溃**当时**由 `:1783-1786` `withReplayDeclaration`
          //     按 `:1770-1782` 解析后盖上去的（源头 = 工具定义顶层 `replay` 键，见 lib/shell-tools.js）。
          // ⚠ 「撤销一条已记录的旧决定」只能改这里，改工具定义不够：`:1775-1777` 规定**快照里已记的
          //   `replay` 值优先于当前工具定义**（「恢复用当初的意图」是上游故意设计）。所以将来若把某个
          //   工具改成 `replay: "safe"`，**存量挂起快照仍按旧值不重放**；要翻案就得同时换本选项或清空快照。
          // 代价（刻意的保守）：上游 0.18.0 `createFileTools` **未给任何工具标 replay**（`src/tools/*.js`
          // grep `replay:` 零命中），而 `:1781` 的判据是 `=== "safe"` ⇒ **未标注也算非 safe**，
          // 5 个文件工具挂起时同样不重放（写文件是幂等的，少跑一次比多跑一次安全，模型可自行重试）。
          // 口径钉在 runner/test/replay-policy.test.js。
          // ⇒ **不重放不补文**：引擎合成的那条 interrupted 正文是上游硬编码的（`orchestrator.js:5707-5745`），
          //   本站改不到；而子可能在另一个 worker 里已经改了半个仓库。所以「先 `git status` 核对」这句
          //   仍在本仓一侧：`runner/lib/delegation.js#INTERRUPTED_CHILD_HINT`（工具定义描述 + 子被
          //   abort/timeout 的结局文本两处注入同一个常量）。改口径只改那一个常量，判据：
          //   `runner/test/delegation.test.js`（INTERRUPTED_CHILD_HINT 用例）。
          replayPolicy: 'per-tool-declaration',
          // issue #1177 ②：引擎控制文案的语言（`config.run.controlTextLanguage`，值域 `"auto"|"zh"|"en"`，
          //   非法值构造函数直接 `TypeError`：`orchestrator.js:2349-2350`）。三元展开 ⇒ 没设 locale 时
          //   **键根本不存在**（不是 `controlTextLanguage: undefined`，那样会多出一个「显式给了个空值」的假相）。
          ...(LOCALE_KNOBS.controlTextLanguage !== undefined ? { controlTextLanguage: LOCALE_KNOBS.controlTextLanguage } : {}),
          // 8) reflection 显式传（§6.3-8）。judge（扩轮）已开：用户 2026-09-22 拍板，
          // 推翻「P1 mock 关 judge」决策（issue #43）——每轮 end_turn 走 round judge 评估，
          // nearLimit 时可 extend 扩轮；judgeIntercept 默认开（工具透明审计）。judge 输出非法
          // JSON 时 fail-closed 不扩轮（roundJudgeFailures 限 3 后本轮禁用）。
          // erix-agent 0.22 新增（**上游缺省 false = 不开**，`orchestrator.js:1304-1308`）：
          // 评审判「目标已达成」且置信度够（`>= JUDGE_DONE_CONFIDENCE_THRESHOLD`）时，把那句评审意见
          // **作为一条普通文本消息注入下文**（软提示，不硬断 run、不改 termination）。
          // 决策：2026-10-21 决策者要求默认开。**故意不给 env 旋钮**（#331 那根死光纤的前例：
          // 下发一根没人读的光纤 = 多一个假旋钮）。注入行的 marker = `meta.source === 'judge-control'`，
          // 取数面已在 `portal/src/session-view.js` 里排掉（界面上不显示，也不当用户原话去起标题）。
          // 0.28 起三个**数据**成员住在这里（`config.run.reflection.*`）；两个被引擎**调用**的成员
          // （`onReflection` / `judge.provider`）才属 `capabilities`——本站两个都不传。
          // issue #1177 ②：`judgeOutputLanguage` 被**逐字**写进判官提示词的语言要求（「必须使用 <value> 书写」），
          //   所以给可读语言名（`English` / `中文`），同上一条：没设 locale ⇒ 键不存在，反射层行为逐字节不变。
          ...(isSubagent ? { reflection: false, completion: false } : {
          reflection: {
            enabled: true, roundJudge: true, judgeDoneAdvisory: true,
            // issue #1306：**对话型主 run 把轮数硬顶抬到哨兵值**（100000 轮，等同不设，仍是有限上限）。
            // erix-agent 0.40.0 起扩轮额度是**派生值**：
            //   `maxExtensions = max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))`，
            //   而 `maxRoundsCap` 不传时引擎缺省是 `max(maxRounds, 256)` ⇒ 不传下面这一行就等于把主 run
            //   钉死在 256 轮硬顶。传哨兵值 `MAIN_ROUNDS_CAP_UNBOUNDED` 后：`config.run.maxRounds`
            //   （env `ERIX_MAX_ROUNDS`）只是**起始预算**，**扩不扩轮、扩到哪由 round judge 自主决定**，
            //   真正的收尾条件是「模型自己 end_turn」与「用户随时 abort」——对话型主 run 本就该由这两者收尾。
            // ⚠ 只改主 run：子 run 的硬闸仍是 delegation 的时间预算（issue #1280），不跟着动。
            maxRoundsCap: MAIN_ROUNDS_CAP_UNBOUNDED,
            ...(LOCALE_KNOBS.judgeOutputLanguage !== undefined ? { judgeOutputLanguage: LOCALE_KNOBS.judgeOutputLanguage } : {}),
            // issue #1177 片 B：引擎 judge 提示词 5 段（`{system?,intro?,instruction?,direction?,appendix?}`）。
            //   只有非空对象（engineJudgePrompt 来自 runStart.engine_prompts.judge）才写这个键；无值 ⇒ 键不出现
            //   ⇒ 判官提示词逐字节等于今天（引擎内置）。reflection 块从不被 new Function 求值 ⇒ 裸引用安全。
            ...(engineJudgePrompt ? { judgePrompt: engineJudgePrompt } : {}),
          },
          }),
        },
      },
      // 6) 回调：全桥接到 IPC event（§6.3-6）。
      // issue #425：**不再丢弃 `usage`**（旧代码在这里 `return`，理由是「双源去重」——但去重针对的是
      // **记账**，而记账本就只走 U2 织态载荷（§7.3-6：「onEvent 的 usage 类事件仅实时展示、不产生第二条
      // 记账」）。旧写法把「不记账」做成了「不显示」，于是用户界面上除了织态那一行永远看不到任何
      // token 数字，「上下文到底吃了多少」只能猜。现在按 §7.3-6 的原意放行：只展示，不记账。
      onEvent: (event) => {
        // issue #469 宿主侧后续（A2）：折叠摘要「产出了，但是次品」在引擎侧是**故意静默**的
        // （erix-agent#469 裁定一：降级只进 `CompactionStat.foldSummary`，不新增事件类型）。
        // 本站必须接出一条人看得见的嘴，否则「降级了」与「没降级」在日志里长得一模一样。
        // ⚠ 只记日志、**不改事件也不改终态**：摘要降级不是 run 失败（模型拿到的仍是机械摘要），
        //   把它升成错误会让人对着一条正常完成的 run 看到红字。前端口径同 #392-D 横幅。
        const degrade = event?.type === 'compaction' ? foldDegradeNotice(event.compaction) : null;
        if (degrade) {
          sendIpc(process, { type: MSG.LOG, run_id: runId, level: 'warn', msg: degrade });
        }
        // issue #421：引擎承诺的 16 类事件里有 5 类本站以前**根本订不到**（前端 `EVENT_TYPES` 没列）。
        // 界面那一半（中性分隔行）在同一次提交里补了；这里是**运维那一半**：只读 LOG 的人也得看得见。
        // ⚠ 只记日志、**不改事件也不改终态**（这些都是诊断不是失败，升成错误会让人对着正常完成的 run 看到红字）。
        // `run_outcome` 每轮都有，它是账不是告警 ⇒ `info`（口径见 `lib/engine-notices.js`）。
        const notice = engineDiagnosticNotice(event);
        if (notice) {
          sendIpc(process, { type: MSG.LOG, run_id: runId, level: notice.level, msg: notice.msg });
        }
        emitEvent(event.type, loopEventPayload(event, { contextWindow: engineModelMetadata?.context_window }));
      },
      onDelta: (chunk) => {
        if (typeof chunk === 'string' && chunk.length > 0) emitEvent('assistant_delta', { text: chunk });
      },
      onReasoningDelta: (chunk) => {
        if (typeof chunk === 'string' && chunk.length > 0) emitEvent('reasoning_delta', { text: chunk });
      },
      onToolCall: (fragment) => {
        // issue #1206：引擎 fragment 是 camelCase（`{ index, id, name, argumentsDelta, toolCallKey }`），
        // 必须经 `normalizeToolCallDelta` 规范化成契约三键再发（原样转发 ⇒ 前端 `d.tool_call_id` 恒 undefined）。
        // 规范化器同时守住两条契约：① `tool_call_id` / `arguments_delta` 都是必需字符串（缺 id 的片不发）；
        // ② 一个 tool_call 的首帧必须带 `name`（前端 `toolCard` 的 name 首写冻结，先发无 name 的帧会把
        // 空名字冻进卡片）——规则见 `createToolCallDeltaNormalizer` 的注释。
        const payload = normalizeToolCallDelta(fragment);
        if (payload !== null) emitEvent('tool_call_delta', payload);
      },
      onJudge: (info) => {
        if (info && typeof info === 'object') emitEvent('judge', info);
      },
      onUsage: () => {}, // 记账以 runToolLoop 返回值 usage 为准（§7.3）
      onPersistenceError: (err) => {
        sendIpc(process, { type: MSG.LOG, run_id: runId, level: 'warn', msg: `persistence error: ${String(err?.message ?? err)}` });
      },
      // issue #371-A：引擎落盘失败的**事件**通道。与上面的 `onPersistenceError` 是两条不同的嘴：
      // 那条只拿得到 `Error` 对象（本站只落一条 warn 日志，界面上什么都看不见），而
      // `diagnostics.error` 才是带 `fatal`/`operation`/`phase` 的完整事件。此前本站**从来没传
      // `diagnostics`** ⇒ 事件整条丢弃（真机 `run_events` 里 `persistence_error` 恒 0 行）。
      // 接上之后：致命那条仍由 `run_end`（`persistence_failed`）刷红，本事件只负责可审计的明细；
      // 非致命那条（erix-agent#109 宿主端口桥 / #461 剥归档重试）以前是**真隐形**，现在会中性刷一行。
      diagnostics: {
        // 引擎现在只从 `persistenceErrorEvent` 报（type 恒为 `persistence_error`），但那是上游
        // 可能改的自由面：type 缺失/不是非空字符串时守到 `persistence_error`，不让事件因为一个
        // 名字而整条丢（丢了就是又隐形回去）。
        error: (event) => {
          const type = typeof event?.type === 'string' && event.type !== '' ? event.type : 'persistence_error';
          emitEvent(type, loopEventPayload(event));
        },
      },
      onObserverError: (err) => {
        sendIpc(process, { type: MSG.LOG, run_id: runId, level: 'warn', msg: `observer error: ${String(err?.message ?? err)}` });
      },
      // 工单 261214-17：**每轮现算**的工具面（不再是静态 `tools`）⇒ `scene_tools` 装载的工具下一轮
      // 就真声明；目录走 `systemCatalog`（引擎 0.38 要求它必须是函数，返回 string|undefined，
      // orchestrator.js:1016），且 `catalog()` 只列「还有未装载 deferred 工具」的场景，装载完自动消失。
      tools: () => [...sceneSurface.tools(), ...extraDirectSchemas],
      systemCatalog: () => sceneSurface.catalog(),
      executeTool,
      // 工单 261204-09：`recall_ask` 的回忆端口经 `capabilities.ports.recallProvider` 交给引擎（它透传
      // 进工具上下文 orchestrator.js:2065）。**只在真取到端口时才写 `capabilities`**：端口 undefined
      // （审查 run 不挂工具 / config.json 取不到 `fold` 槽）⇒ 不写这个键，引擎不注入
      // `context.recallProvider` ⇒ 工具本身返 `status:"unavailable"`、不拿主模型顶（决策 #7）；
      // 而工具面已经同批收掉 `recall_ask`，模型根本看不见它（工单 261204-10）。端口形状由引擎校验：
      // `createOpenAIProvider` 返回带 `chat` 的对象，落在它认的 `{chat}`/函数两形态之一。
      ...(recallUse.recallProviderPort
        ? { capabilities: { ports: { recallProvider: recallUse.recallProviderPort } } }
        : {}),
      // ADR-015：notes 工厂 semanticStateProvider 透传——引擎在
      // context 折叠重建 run state 时回调（宿主契约 §Run state），返回 {text, version, status}
      // 注入 run-state 的 semantic 段；undefined/非函数时引擎按「未提供」跳过（工厂加载失败的
      // 降级路径同样安全：noteTools 回退对象无此字段）。
      semanticStateProvider: foldSemanticGating({ isSubagent, reviewOnly, noteTools }).semanticStateProviderEnabled ? noteTools.semanticStateProvider : undefined,
      /* #392:C-onFoldSummary:start */
      // 折一次 → 写一条注（`lib/fold-notes.js`）。⚠ **这是顶层选项，不是 `config.folding.context` 的
      // 子键**：引擎从 options 里解构它（`orchestrator.js` 的 `onFoldSummary` 形参 +
      // `option-normalization.js` 的 `RUN_TOOL_LOOP_OPTION_NAMES` 白名单），而折叠壳里只认数据键。
      // 塞错一层不会报错，只会**静默不投递**（真机现场：折叠照跑、注一条不写）——#331 那根
      // 「没人读的光纤」的原样重现。判据：`runner/test/fold-notes.test.js` C12/C14 与
      // `runner/test/fold-notes-e2e.test.js` E2（真 `runToolLoop` 里折出来的才算）。
      // 引擎契约：“无 text 不调用”；本处只管投递与失败不上抛。
      ...(foldNoteSink ? { onFoldSummary: foldNoteSink.onFoldSummary } : {}),
      /* #392:C-onFoldSummary:end */
      store,
      // 7) signal
      signal: abortController.signal,
      // 8) #370：转向的唯一落点。**为什么是 onRound**（erix-agent 0.25.0 实证，行号请按当天实际
      //    安装版本重核）：`onRound` 是**被 await 的**且**在本轮 transcript 落库之后、`round_end`
      //    之前**才响（`src/loop/orchestrator.js:4342`），而轮循环**圈顶先查一次中止**（`:3722`，
      //    PR #291 必修 1：「本轮已跑完的记录照旧落库，只是不再为它发起下一轮请求」）。一「轮」在本
      //    引擎里 = 一次 provider 调用 + 它的工具调用执行 ⇒ 在这里 abort 得到的正是
      //    「当前 assistant 轮的工具调用全部跑完、下一次 LLM 调用之前」，与 pi 对 steer 的定义重合。
      // 红线：① 抛错**不是**控制流（#173：观察者抛错只记一笔、run 继续），要停只认 `signal.abort()`；
      //      ② **不得**在这里 park 等下一条队列输入冒充 input port——那会静默卡住 run，拿 90s 租约
      //         与 F6 静默看门狗（#288 `watchdog_silent`）冒险。所以本回调同步返回、零 await。
      onRound: () => {
        if (steerArmed && abortController && !abortController.signal.aborted) {
          steeredThisRun = true; // 一次性快照：`steerArmed` 下面就被清零
          steerArmed = false; // 一次性：装配完就摘，免得同一 run 后续每轮都判一次
          sendIpc(process, { type: MSG.LOG, run_id: runId, level: 'info', msg: 'steer: aborting at round boundary' });
          abortController.abort();
        }
      },
    });

    // issue #322：标题归 portal 生成（`portal/src/title-llm.js` → `portal/src/llm-chat.js`），
    // **worker 恒发空串**。本行以前那段「agent 侧顺带生成标题」（跑 `lib/session-title.js` 的
    // `generateSessionTitle`：终态前再发一次小请求）**已整块删除**——同一件事当时有两份实现
    //（≤30 字 / `sanitizeTitle` / prompt / `maxTokens: 512` 各一份），#322 把它收回 portal。
    // 字段本身仍留在信封里（旧 portal 拿到空串 ⇒ 走它的降级链；契约形状不变，见 agentd 透传与
    // `docs/api/portal.md` §9.6 的 `title` 兼容面）。
    // issue #1128：撞轮数上限在 runner 侧原本**一个字都不记**（只有界面一行红字 + DB 里一个 reason），
    // 于是「撞在第几轮 / 预算是多少」事后无从回答。只记日志，不改终态、不改事件。
    const capNotice = maxRoundsCapNotice({
      termination: result.termination, rounds: result.rounds, maxRounds: maxRoundsBudget,
    });
    if (capNotice) {
      sendIpc(process, { type: MSG.LOG, run_id: runId, level: capNotice.level, msg: capNotice.msg });
    }
    // issue #1288（设计 §8）：子的 token **不再并进父**。子从本单起在 `runs`/`usage_ledger` 里
    // 有自己的行（U2 由 agentd 用子自己的租约收敛），再并进父就是双计——同一笔 token 既在子那条
    // ledger 上，又躲在父的数里。旧口径是「子没有 run 行」时代的产物，那个前提已经没了。
    // ⚠ 子的累加器仍然要取走（`takeChildUsage`）：清零 + 把总数记成一行运维日志，
    // 否则它变成只进不出的桶（而本文件 D6b 钉的就是“全仓只许有一处取用”）。
    if (delegation !== null) {
      const childUsage = delegation.takeChildUsage();
      sendIpc(process, {
        type: MSG.LOG, run_id: runId, level: 'info',
        msg: `delegate child usage lives on its own runs (not merged into parent): ${JSON.stringify(childUsage)}`,
      });
    }
    sendIpc(process, {
      type: MSG.RUN_FINISHED,
      run_id: runId,
      ok: true,
      termination: result.termination ?? { reason: 'end_turn' },
      /* #delegate-p1:usage:start */
      // issue #1288（设计 §8）：**父只报父自己的 usage**。子的记在子那条 ledger（一 run 一条，
      // `usage_ledger_run_source_key UNIQUE (run_id, source)` 本来就是 per-run 口径），所以这里不再
      // `mergeUsage`——并了就双计。旧注释里「不另发一条 ledger」的理由（第二行会被 `ON CONFLICT DO NOTHING`
      // 静默吞掉）仍然成立，只是现在**由子自己的 U2 去发那一行**，不再是“发不出去只能并进父”。
      usage: result.usage ?? { input_tokens: 0, output_tokens: 0 },
      /* #delegate-p1:usage:end */
      rounds: result.rounds ?? 0,
      final_text: result.finalText ?? '',
      // issue #442（erix-agent 0.30.0 / 上游 #476）：`result.finalTextFallback === true` ⇒ 上面那句终稿
      // 是**引擎兜底文案**（「本次收尾未产出正文」），不是模型输出。**只在 true 时给这个键**
      // （缺席 = 不是兜底，绝不写 false）。`finalTextFallbackField` 是纯函数，判据在 termination.test.js。
      ...finalTextFallbackField(result),
      // issue #243：终局正文看起来是**一段被文本化的工具调用**（模型把 tool call 吐进 content，
      // 引擎当最终文本收下 ⇒ run 正常 finished，用户看到的「最终回复」是一堆标记）。additive 两键、
      // **只在命中时给**（缺席 = 没命中，绝不写 false），且**不改 `termination` / `final_text` /
      // `rounds` / `usage` 任何既有字段**：这不是失败，是「交付报告可能没生成」的提示。
      // 落点：portal 在同一终态事务里合成 `textualized_tool_call` 事件（`internal.js#finishRun`），
      // 进 `HISTORY_EVENT_TYPES` ⇒ 刷新后仍在（上游 erix-agent #182 的教训）。
      // issue #895（erix-agent 0.34.0 上游 #862）：判定来源改为**引擎原生事实优先**——
      // `result.finalTextShape?.textualizedToolCall === true` ⇒ 直接判散文（**不受 env marker 影响**）；
      // 该键缺席（无 shape / 对象在但无该键 / 非 true）⇒ 完全走上面 #243 那条 env-marker 启发式，行为一字不变。
      // 绝不因「引擎说没有」而写 `false`（缺席就是缺席，与 `final_text_fallback` 同口径）；线格式（两键
      // snake_case、只在命中时给）不变。判据在 runner/test/final-text-toolcall.test.js 钉三格。
      ...textualizedToolCallFieldForRun(result, finalTextShapeConfig.markers),
      title: '',   // 标题归 portal 生成，worker 恒发空串（#322）
    });
  } catch (err) {
    // issue #212：失败/中止终态信封（构造逻辑与单测在 runner/lib/termination.js）。
    // 优先**透传**引擎挂在错误上的完整 termination（reason 可能是 persistence_failed，
    // 并带 operation/phase/sideEffect），引擎没给才回退旧的拍平口径；retryable 改用与
    // 上游对齐的码表（旧代码是手写半截清单）。
    // erix-agent #180（0.18.0）：usage/rounds 也从信封取引擎挂在错误上的真值，
    // 「停止」/失败的 run 不再是账面上的 0 token（引擎没挂时回退零值）。
    const aborted = abortController?.signal?.aborted === true;
    // #370：`steered` 只往 `termination.detail` 补一个 'steered'（不改 reason、不覆盖引擎给的 detail），
    // 前端据此把终态行刷中性并抑制「重试上一条」。注意用的是**快照**：上面的 abort 会把标记清零，
    // 而「这次是不是转向」这件事必须一路带到终态信封。
    const steered = steerArmed || steeredThisRun;
    // issue #802：`noLlmBinding` 是 run 开头算好的 **const 快照**（本来就不会被 abort 清零，与 steered
    // 同理由）；它也只往 `termination.detail` 补一个 `no_llm_binding`（不改 reason、不覆盖引擎 detail，
    // 与 steered 同口径 ⇒ 两者同时成立时 steered 优先）。用户面因此能从终态直接看出「是没配模型」，
    // 而不是只拿到上游那句裸 404。
    const { termination, error, usage, rounds } = buildFailureEnvelope({ err, aborted, steered, noLlmBinding });
    // issue #442（erix-agent 0.30.0 / 上游 #661）：折叠摘要器失败**现在是终局错误**（不再静默降级成
    // 统计摘要）⇒ 这次失败必须在运维账上说得清是哪一类。只读 LOG 的人不能只看到 `run failed: failed`。
    // ⚠ 只记日志、**不改终态也不改事件**（终态是引擎判的；界面那一半是 `run_end` 的红色面）。
    const summarizerFailure = summarizerFailureNotice({ termination, error });
    if (summarizerFailure) {
      sendIpc(process, { type: MSG.LOG, run_id: runId, level: summarizerFailure.level, msg: summarizerFailure.msg });
    }
    // issue #1128：撞轮数上限**在现有引擎版本下走不到这里**（引擎在硬上限处是 `return
    // finish("max_rounds_cap")`，不是抛错），这是**防御性接线**：哪天引擎把它改成抛错、或者
    // forceFinalizer / finalGuard 那条路上冒出带这个 reason 的 termination，这处就接得上。
    // 与上面成功路径共用同一份 `maxRoundsBudget`，两处不会分叉；只记日志，不改终态、不改事件。
    const capNotice = maxRoundsCapNotice({ termination, rounds, maxRounds: maxRoundsBudget });
    if (capNotice) {
      sendIpc(process, { type: MSG.LOG, run_id: runId, level: capNotice.level, msg: capNotice.msg });
    }
    // issue #1074（工单 261204-04 / S3b）：包装码与根因码**都要进 LOG**。上面那条只讲「是不是摘要器
    // 失败」这一类；这条给的是**所有**失败路径的统一运维锚点——只读 LOG 的人要能一眼看到
    // `rootErrorCode`（信封里键缺席时打 `(absent)`，与「键缺席」同口径，不把缺席伪装成 'unknown'）。
    // ⚠ 同一处、同一条 `MSG.LOG` 通道：不新增事件类型、**不改上面那条的文案**。
    sendIpc(process, {
      type: MSG.LOG,
      run_id: runId,
      level: 'warn',
      msg: `run failed: code=${error.code} rootErrorCode=${error.rootErrorCode ?? '(absent)'}`,
    });
    sendIpc(process, {
      type: MSG.RUN_FINISHED,
      run_id: runId,
      ok: false,
      termination,
      usage,
      rounds,
      final_text: '',
      title: '', // 失败路径也不生成标题（#322：标题归 portal，worker 恒发空串）
      error,
    });
  } finally {
    // issue #46：onRunComplete 仅完成 active notes；收尾错误只记日志，不覆盖 run 主错误。
    // issue #392（B 片）：会话作用域下**不能**调它——`completeRun` 按 scopeRef 批量把 active
    // 改 done（erix-agent 0.25.0 `src/store/notes.js:94`），而 scopeRef 现在 = sessionId
    // ⇒ 每个 run 收尾会把**整个会话**的笔记刷成 done，下个 run 又看不到 ⇒ 与本片目的相反。
    // 标志位由 `lib/notes-tools.js` 给出（不在这里重新推 `msg.session_id`）：作用域与是否收尾
    // 必须是同一个判断的两种说法，两处各自解析就会有不一致的可能。
    if (noteTools.lifecycle && noteTools.completesRunNotes !== false) {
      try {
        const completion = await noteTools.lifecycle.onRunComplete();
        const completedCount = completion?.completed?.completed;
        if (Number.isInteger(completedCount) && completedCount > 0) {
          sendIpc(process, {
            type: MSG.LOG, run_id: runId, level: 'info',
            msg: `notes completed: ${completedCount}`,
          });
        }
        for (const failure of completion?.errors ?? []) {
          sendIpc(process, {
            type: MSG.LOG, run_id: runId, level: 'warn',
            msg: `notes completion error (${failure.operation}): ${String(failure.error?.message ?? failure.error)}`,
          });
        }
      } catch (err) {
        sendIpc(process, {
          type: MSG.LOG, run_id: runId, level: 'warn',
          msg: `notes onRunComplete failed: ${String(err?.message ?? err)}`,
        });
      }
    }
    // 切片 3：MCP 侧不再有子进程（stdio 通道已随旧 MCP 体系退役），收尾无需进程组清理。
    // 给 agentd 足够时间接收 run_finished 后再退出（IPC 有序，send 即已入队，短延迟防 race）。
    setTimeout(() => process.exit(0), 200);
  }
}

/**
 * `tool_call_delta` 载荷规范化：引擎 fragment → 本站契约三键（issue #1206）。
 *
 * 引擎 fragment 的实际形状（erix-agent 0.39.0）：`{ index, id?, name?, argumentsDelta?, toolCallKey? }`——
 * `id`/`name`/`argumentsDelta` 出自 `src/messages/openai-normalization.js` 的 `addToolCallDelta`，
 * `toolCallKey` 是 `src/loop/provider-runner.js` 再挂上去的。
 * 本站契约的读点是 `docs/api/portal.md` §5.3 第 11 行（`tool_call_id: string` / `name?: string` /
 * `arguments_delta: string`）与前端 `portal/frontend/src/composables/useEventStream.ts` 的
 * `case 'tool_call_delta'`（读 `d.tool_call_id` / `d.name` / `d.arguments_delta`）。
 *
 * issue #1206 的缺陷口径：`onToolCall` 原样转发引擎 fragment ⇒ 前端 `d.tool_call_id` 恒 `undefined`，
 * 整条分支成了死代码，流式工具卡的参数从未渲染（原有前端单测喂 snake_case 夹具，抓不到）。
 * 这里只取契约三键，**不带** `index` / `toolCallKey` / camelCase 键：
 *   · `tool_call_id` 是**必需**非空字符串（取自 `fragment.id`）⇒ 没 id 的片返回 `null`（前端
 *     `if (d.tool_call_id)` 本来也会忽略它；ID 一旦到达，引擎的 `slot.id` 会让后续每片都带 id，
 *     终稿参数由 `tool_use` 的 `input` 整体覆盖）；
 *   · `arguments_delta` 是**必需**字符串 ⇒ 本片没带参数时给空串（前端 `card.args += ''` 是空操作），
 *     这样「只有 id+name 的首帧」也是契约合法载荷（名字能落进卡片）；
 *   · `name` 可选 ⇒ 只在非空字符串时写键。
 * 返回 `null` 表示不能构成契约合法载荷（非普通对象，或没有非空字符串 `id`）。
 * `export` 仅为单测可见面，同 `loopEventPayload` 的先例。
 */
export function toolCallDeltaPayload(fragment) {
  if (typeof fragment !== 'object' || fragment === null || Array.isArray(fragment)) return null;
  if (typeof fragment.id !== 'string' || fragment.id === '') return null;
  const payload = {
    tool_call_id: fragment.id,
    arguments_delta: typeof fragment.argumentsDelta === 'string' ? fragment.argumentsDelta : '',
  };
  if (typeof fragment.name === 'string' && fragment.name !== '') payload.name = fragment.name;
  return payload;
}

/**
 * 每个 run 一个 `tool_call_delta` 规范化器（issue #1206 评审返修）：在 `toolCallDeltaPayload` 之上
 * 再守一条——**一个 `tool_call_id` 的首帧必须带 `name`**。
 *
 * 为什么：前端 `toolCard` 的 `name` 是**首写冻结**（issue #279，已有卡不覆写）⇒ 先发一帧无 `name`
 * 的 delta 会把空名字冻进卡片，后来的 `tool_use` 也改不回来。引擎的 `name` 只在含它的那一片出现
 * （`openai-normalization.js:156` 取的是 `parts.name` 不是 `slot.name`），所以：
 *   · 标准 OpenAI 兼容流：首帧同时带 `id` + `name`（+ 空参数）⇒ 照发，后续片（无 name）照发；
 *   · `name` 迟到的流：先到的无 name 片不发（没有卡可落；那些早到的参数片也就丢了，但终稿参数
 *     由 `tool_use` 的 `input` 整体覆盖，不会缺），等带 `name` 的那一片到了再开卡；
 *   · `name` 永不出现：整条流不发 `tool_call_delta`，卡片由 `tool_use` 建成（名字正确）。
 * 返回的函数返回 `null` 表示这一片不发。
 */
export function createToolCallDeltaNormalizer() {
  /** @type {Set<string>} 已经发过带 name 首帧的 tool_call_id */
  const opened = new Set();
  return (fragment) => {
    const payload = toolCallDeltaPayload(fragment);
    if (payload === null) return null;
    if (!opened.has(payload.tool_call_id)) {
      if (payload.name === undefined) return null;
      opened.add(payload.tool_call_id);
    }
    return payload;
  };
}

process.send?.({ type: MSG.WORKER_READY, pid: process.pid });
