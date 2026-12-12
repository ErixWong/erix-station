# 测试与验收契约（testing.md）

> 状态：**契约基线（补齐「阻塞 P1 交付」的 D5 缺口）**
> 依据：全局约定 [`~/projects/AGENTS.md`](../../../projects/AGENTS.md) §2.2/§2.3/§3.2（下称「全局 §x」）、[`fde-platform.md`](design/fde-platform.md)（主规格，下称「规格 §x」）、[`topology.md`](design/topology.md)（H-B 拓扑单一事实来源，下称「topology §x」）、[`user-space.md`](design/user-space.md)（用户空间物化契约，下称「user-space §x」）、[`deploy-contract.md`](design/deploy-contract.md)（P1 部署契约，下称「deploy §x」）、[`runner-integration.md`](design/runner-integration.md)（容器内进程模型，下称「runner §x」）、[`portal.md`](api/portal.md)（portal API 契约，下称「portal §x」）、[`schema.sql`](data/schema.sql) + [`model.md`](data/model.md)（数据模型，下称「schema.sql §x」/「model §x」）、[`env.md`](env.md)（部署参数，下称「env §x」）。
>
> **本文只定义「测什么、怎么测、什么算过」的契约与可执行验收方案，不写实现代码。** 每条命令都是本机可执行的（Node 22/24、`~/.dotnet`、python venv、docker 直连（本机 docker 组 quirk 见冷层）、psql 用 `postgres:16` 镜像），不出现伪命令。凡涉及「目标环境事实」的安全回归用例，本文区分「本机开发可跑」与「必须目标环境真机跑」两档，避免假通过。
>
> 全局约定（全局 §3.2）：**语法/编译保底 → 单测全绿 → 浏览器验证（playwright 截图 → vision 读图）**。本机无真实浏览器，浏览器验证用 Playwright MCP（全局 §2.2）+ vision MCP（全局 §2.3）。

---

## 0. 三条不变式（验收红线，先看）

验收的最终判据是仓库 [`README.md`](../README.md) 的三条不变式是否成立，任何测试若只验证到实现细节而没守住这三条，都不算过：

1. **容器是信任边界**：FDE 容器不 publish 端口、不挂 `docker.sock`、不持有平台密钥。
2. **ingress 是唯一的路**：任何「绕过 Traefik 也能访问」的路径都是 bug。
3. **DB 是状态的真相**：容器是牲口，重建后必须能从 DB + 卷恢复。

每条必测清单（§3）都标注它守的是哪条不变式。

---

## 1. 测试分层与命令表

### 1.1 分层总表

| 层 | 目标 | 运行环境 | 命令（本机可执行） | 预期耗时 | 判定标准 |
|---|---|---|---|---|---|
| **语法/编译保底** | 改动即查，零依赖 | 宿主 Node 22/24 | `node --check <file>`（JS）；`~/.dotnet/dotnet build`（.NET，当前项目无 .NET 代码，仅占位） | <1s/文件 | 退出码 0，无输出 |
| **单测（unit）** | 纯逻辑：seq 分配、幂等键、hostname grammar、revision CAS、manifest 校验、暴露矩阵判定 | 宿主，`node --test` | `npm test`（项目 AGENTS.md §4）；需 `await using` 的测试加 Node 24：`PATH=~/.local/node24/bin:$PATH npm test` | 秒级 | 全绿（退出码 0），0 failed |
| **卫生闸（临时目录）** | 本轮跑测不得在 `/tmp` 新增夹具残留 | 宿主 Node | `npm run check:tmp-hygiene`（跑测前先 `node scripts/check-tmp-hygiene.mjs snapshot`） | 秒级 | 退出码 0 = 本轮新增 0；1 = 有新增残留（文案点名前缀）或没基线；2 = 前缀清单为空（闸瞎了） |
| **集成（integration）** | 真实 Postgres + 临时 docker 网络 + 伪造 FDE 容器，验证 DB 约束/路由/物化/租约 | 宿主 + 临时 `postgres:16` 容器 | §2.2 的临时栈命令 | 分钟级 | 每条断言有明确 exit code / 输出匹配 |
| **端到端（e2e）** | 真机走通「登录→建项目→对话→工具卡片→停止」 | 本机 docker compose 平台栈 + Playwright MCP | §1.4 P1 验收清单 + §3.7 浏览器流程 | 十分钟级 | 截图 + vision 读图确认 + 关键断言通过 |
| **安全回归（security）** | 网络隔离 / 认证 / 凭据红线，**必须真机** | 目标环境（部分可在本机开发环境跑通，见 §3.1） | §3.1/§3.2 命令 | 分钟级 | 逐条对应 topology §6.1 验收矩阵 |

> **当前仓库状态（前置条件，B8）**：`portal/`、`runner/`、`deploy/` 已落地（含 `package.json`）。§1 的代码类命令（`npm test`、`node --check <文件>`）现可运行；本文命令随实现演进，**以仓库现状为准**。
> 单测数量会随开发漂移，**不要把它当验收依据**——只看退出码与 failed 数。2026-10-08 快照：根 `npm test` **731 项 / 730 通过 / 1 跳过**、`runner/` **126 全绿**、`portal/frontend/` **302 全绿**（+ `vue-tsc`）。

### 1.2 分层命令与判定

#### 1.2.1 语法/编译保底

```bash
# 每个改动过的 JS 文件（变量为占位，实现落位后用真实路径替换）
PORTAL_JS="portal/src/foo.js"   # ⚠️ 模板占位：文件尚不存在，落地后换成真实改动文件
RUNNER_JS="runner/src/bar.js"   # 同上
node --check "$PORTAL_JS"
node --check "$RUNNER_JS"
# 期望：退出码 0、无 stderr/stdout
```

判定标准：`node --check` 对零依赖 Node ESM 文件只做语法校验；任何语法错误 → 立即修复，不进入下一步（全局 §3.2 保底）。

#### 1.2.2 单测

```bash
cd /home/devuser/projects/erix-station
# ✅ 前置条件已满足：portal/ 与 package.json 已落地（数量见 §1.1 注，以实际输出为准）
npm test                                    # 默认 Node 22
PATH=~/.local/node24/bin:$PATH npm test     # 若测试用到 await using（Node 24）
```

判定标准：`node --test` 全绿。单测只测**纯逻辑**，禁止触碰真实 docker/DB/宿主路径（§2.1 隔离约定）。

> **前端闸也只要一条命令**（#862 的返修）：`npm run check:frontend`（根目录 = `typecheck` + `vitest`，脚本里已 `env -u NODE_ENV`）。
> **判定只认退出码，不许 grep 摘要行**：实测「用例全绿 + 一条**未捕获异常**」时 vitest 照旧打 `Test Files 101 passed / Tests 2154 passed`，
> 但 **rc=1**——#862 就是这么漏过去的（`scrollIntoView` 在 jsdom 里不存在，抛在测试外面的事件回调里 ⇒ 没有一条用例失败，只有退出码知道）。
> 另一个假因：**`NODE_ENV=production` 会让 `emitted()` 恒空** ⇒ 假红，所以下游脚本自己剥掩（人手工跑时也要 `env -u NODE_ENV`）。

> **随 `npm test` 一起跑的语法腿**：`npm test` 链了 `node scripts/check-integration-syntax.mjs`（单独跑：`npm run check:integration-syntax`）。活栈 e2e 脚本是「脚本里套脚本」（浏览器里跑的代码写成 `String.raw` 模板再送进容器），模板里混进一个反引号就会提前闭合外层模板——而**外层 `node --check` 照样合法**（#804 实测：单测与 `npm test` 全绿，只有真跑浏览器腿才炸），所以外层与内嵌片段两层都查；某文件出现 `String.raw` 字样却抠出 **0 段**、或全仓总段数为 0 ⇒ **直接红**（记号被改名/换引号后内层脚本就没人查了，「0 段也算全通过」是假绿）。边界说清：抠出来的是**未插值**的模板原文（`${…}` 在这条腿眼里是字面文本，内层要传值走 `cfg`），内层脚本本身**不许再写反引号**；语义对不对仍只能真跑一次浏览器腿（§1.2.3）。 **服务端文案的双语覆盖不设计数闸**（#803 走过一次，判据见 `docs/design/principles.md` §3）：进度看 issue #803 的账；已翻面的部分由单测钉（注册表 `label↔labelEn` parity = `RS-64`；缺省中文逐字不变 = `RS-66`/`RS-67`；HTTP 级错误文案 = `RS-API-13`），没翻的照旧出中文不是故障。

> **临时目录卫生闸（#875，不进 `npm test` 主链）**：`npm run check:tmp-hygiene` —— 先 `node scripts/check-tmp-hygiene.mjs snapshot` 把 `/tmp` 当前清单落盘，跑完测试再 `check`；它只数**本轮新增**（存量不算账）、**只报不删**，前缀清单从 `portal runner test scripts` 的源码现取（闸里硬写前缀 = 假绿）。**判定只认退出码**：0 = 本轮新增 0，1 = 有新增残留（点名哪个前缀积了几个）或没基线可比较（不许假装 0），**2 = 现取清单为空**（扫描面变了 = 闸自己瞎了，不是干净）。单测：`portal/test/tmp-hygiene.test.js`。
> **`check` 是「相对基线的增量」，不是存量（#880）**：同一条命令实测过增量 **604** / 存量 **264,163**，差三个数量级。
> 所以增量输出里会带基线年龄（`基线写入于 …（距今 n 分钟）`），要**存量**用 `node scripts/check-tmp-hygiene.mjs check --all`
> （只读、不删；它按现取前缀直接数 `/tmp`，把基线里的存量也算进来）。**别把增量当总账**——`portal/test/tmp-hygiene.test.js` 的 ⑧⑨ 两格钉着这两件事。

> **纯判据集成闸（#938 四轮，不进 `npm test` 主链）**：`npm run test:integration:pure`
> —— `node --test` 直跑 7 支活栈 e2e 脚本的**未点名腿**。**用途只有一件：抓藏在集成脚本里的过期断言**
> ——根 `npm test`（`node --test` 只扫 `test/` + 语法检查，`package.json:11`）**不覆盖** `portal/integration/*.mjs`，
> 所以一支集成脚本里与共享判据相反的旧钉，可以在「根 `npm test` RC=0」的绿底下藏一整轮（#938 四轮就抓到一处：
> `admin-locale` 钉 `net::ERR_CONNECTION_REFUSED ⇒ false` 与三轮分类器相反）。判定只认退出码，要求 RC=0。
>
> **它不是只读闸——未点名也照样碰活栈**：四支在模块加载就 `await gather()`（`seat-content-e2e.mjs:302`、
> `llm-usage-e2e.mjs:369`、`user-usage-e2e.mjs:345`、`version-surface-e2e.mjs:276`）；`version-surface-e2e.mjs:193`
> 无条件 `GET /api/health`；`admin-nav-cols-e2e.mjs:819-832`、`llm-usage-e2e.mjs:395-405`、`user-usage-e2e.mjs:371-383`
> 的**未认证 H0 GET** 也照样执行——其中 llm/user 两支的 H0 最多重试 3 次、单次 20s 超时（`llm-usage-e2e.mjs:147-169`、
> `user-usage-e2e.mjs:167-188`），所以坐标是**黑洞**（不是立即拒绝）时可能撞上测试超时让 RC≠0。
>
> **为什么喂空凭据文件**：命令里把 `ADMIN_PASSWORD_FILE` 与 `E2E_FDE_PASSWORD_FILE`（七支实际认的这两个名字）
> 都指到仓库内的**存在的空文件** `portal/integration/testdata/no-creds`。`credFiles()` 在 env 设了时**只用 env 那条、
> 不回落**默认清单（`user-usage-e2e.mjs:89-92`），`readCred()`/`readPassword()` 把空内容读成 `null`（`:230-234`、
> `llm-usage-e2e.mjs:211-218`、`version-surface-e2e.mjs:163-168`）⇒ 依赖登录的腿按 `probe.reasons` skip。
> **写操作只有两条**（都会改额度）：`llm-usage-e2e.mjs:476`（H2）与 `user-usage-e2e.mjs:535`（H5）——实测在新闸里
> 都是 `# SKIP`。其余写入口不执行：`admin-locale` 的 `PATCH` 与 `psql UPDATE`（`:878` ⇒ `:197`）在 UI 腿里、未点名时
> `:668-671` 早退；`prompts-effective` 的负例 `POST` 与写入/复位 `PUT`（`:317`、`:327`、`:345`）挂在 A1–A3，未点名时
> `gather()` 在 `:220-271` 记原因返回 ⇒ 三条都 skip。**别被日志骗**：输出里两行
> `清理没成功（不影响判据）：docker exec psql: could not connect to server` **不是**真连库，是 `:925`/`:931` 两条
> 纯判据用例注入的假 `runPsql`（`boom` 抛的正是这句话）。
>
> **所以这条闸证明的是**：集成脚本里的**纯判据断言**没过期。**它不证明任何依赖有效凭据的功能腿跑过**
> （未认证的 H0 与 `/api/health` 仍会跑，那是另一回事）。要验功能腿必须点名 `E2E_UI=1` / `E2E_HTTP=1`。
#### 1.2.3 集成（临时栈）

临时栈起停命令见 §2.2。集成测试用 `node --test` 或独立脚本驱动，但**必须**满足 §2.2 的隔离与清理约定；判定 = 测试进程退出码 0 + 临时资源（容器/网络/数据卷）已清理（§2.2.4）。

> **另一档集成：活栈 e2e（不新起隔离栈）**——`portal/integration/version-surface-e2e.mjs`（`npm run test:integration:version`）与 `portal/integration/seat-content-e2e.mjs`（`npm run test:integration:seat`）验的是**本机活着的那套栈**（admin 入口 `E2E_UI_BASE` 缺省 `https://admin.fde.erix.vip:9443`，口令从 `~/.config/` 下 `mcp/creds/` 里的 dev 口令文件读（AGENTS §4 凭据目录口径；新路径优先、旧路径兜底；文件名与轮换见冷层 `~/projects/docs/station-dev-machine.md`；可用 env `ADMIN_PASSWORD_FILE` 点名覆盖）；HTTP 腿总是跑，浏览器腿要点名才跑：`E2E_UI=1 npm run test:integration:seat`（缺 playwright 容器则 skip，不算红）；点名（`E2E_UI=1` 或 `E2E_HTTP=1`）却找不到口令文件 ⇒ 脚本退 1，不许静默全 skip 拿 rc=0（假通过）；未点名仍允许 skip。同族另一条：`portal/integration/prompts-effective-e2e.mjs`（`npm run test:integration:prompts-ui`）验管理台「提示词」页的**生效面**（读生效面 DTO 形状与两份账 + 负例三条 + 存/复位一段追加段看「先不一致再收敛」，会写 dev 库 ⇒ 两条腿都要点名才跑：`E2E_UI=1 npm run test:integration:prompts-ui`；未点名整只 skip 拿 rc=0，点名却缺口令文件或缺 playwright 容器 ⇒ 退 1）。`portal/integration/llm-usage-e2e.mjs`（`npm run test:integration:llm-usage`）是同口径的第三支活栈脚本，验「周期 / 用量」列与 bulk key-usage 端点：HTTP 腿（无凭据 401、`spend_scope` 自洽、响应永不带密钥、额度往返当场 teardown）总是跑；浏览器腿要点名（`E2E_UI=1`）才跑，钉表头列名、用量格 data-test 合法且不残留加载态、终身灰字且整页不得说成「本周期」、周期 hover 用完整词、无裸 i18n key、金额格式；活栈跑的是改动之前的镜像（端点 404、前端无该列）时按环境形状 skip，不算红。`portal/integration/user-usage-e2e.mjs`（`npm run test:integration:user-usage`）是同口径的又一支活栈脚本，验**用户面**：HTTP 腿（无凭据 401、`llm-quota` 8 键与密钥红线、`llm-usage` 6 键与 `days` 校验、越权面参数被忽略、admin 无 `fde_name` 回 400、lifetime 额度往返当场复原且睡过 30s 端点缓存）总是跑；浏览器腿要点名（`E2E_UI=1`）才跑，钉顶栏徽标紧跟用户名、周期文案与完整词 hover、弹窗已用/进度条/30 天图、按钮与 Esc 都能关、顶栏不换行、中英各存一张截图；活栈跑的是改动之前的镜像（端点 404、前端无徽标）时同样按环境形状 skip，不算红。 另有一条常驻纯 UI 腿 `portal/integration/admin-locale-e2e.mjs`（`npm run test:integration:locale`）验管理台语言切换 + 语言偏好以同站 cookie 跨 host 共享（管理台切英文后，同一浏览器 ctx 里的用户面也应是英文，这是 #804 要治的故障）；同样只 `E2E_UI=1` 才跑浏览器腿、口令走上文的凭据目录（口径一致，坐标不再复述）；但本腿**点名即硬要求**：点名了却环境不齐（缺口令 / docker 不可用 / 容器没跑 / 容器里没 playwright 模块 / 入口 `net::` 不通）一律判红，要退回 skip 得显式带 `E2E_UI_SOFT=1`（逃生门）。 同一次跑里还接了条**账号级语言偏好**腿（#828 P3，判据本体）：另开 ctx、另用 dev 脚本账号（名字取自冷层；口令是上文同一凭据目录里的另一份文件，env `E2E_FDE_PASSWORD_FILE` 可点名）——在**用户面**点顶栏切 English 必须真发一枪 `PATCH /api/me/locale`（靠请求监听钉 method + URL + 请求体里那个值，只看界面变了不算），再清掉该 origin 的 cookie 与 `localStorage` 并回读确认真的清干净（残留不算绿而算红：那样「重登还是英文」可能是被残留骗出来的），然后重新登录**一步都不点**：顶栏文案该直接是英文、两个载体也该被账号值重新灌满；收尾在 `finally` 里把该账号的 `locale` 恢复成 `null` 并回读确认（别把 dev 账号留在英文态）。 **装在容器里的那份构建是共享的**：验证期间把本地构建产物换进静态目录时，并行会话随时能把它换成另一份（#804 实测被覆盖过一次，探针当场报「顶栏没有语言控件」，看着像回归其实是被人换了包）⇒ 换完先把自己 `dist/index.html` 的 md5 与 `curl … <管理台入口>/ | md5sum` 对上再跑浏览器腿；读数与本地构建对不上时**先怀疑包**，别先改代码。 #817/#818 的又一支：`portal/integration/admin-nav-cols-e2e.mjs`（`npm run test:integration:admin-ui`）验管理台**导航腿**（#818：分组侧栏 15 链接 / 6 组标题 / 「关于」底部固定不入组、逐条点进去当前项 `aria-current="page"`、文档无横向溢出、侧栏与 main 两个滚动面、窄视口两态（#929 选定形态：窄屏 + 有任一组展开 ⇒ 侧栏临时按 210px 宽轨渲染、子项文字可读；窄屏全部收起或手动折叠 ⇒ 约 44px 纯图标轨，6 组图标与底部「关于」在、组内子项按 CSS 隐藏但 15 条链接仍在 DOM、hover 与键盘 focus-visible 浮出单行全词且浮层不撑宽轨道）、默认只展开当前组且导航到别组自动展开、刷新后展开态从 `localStorage` 保持）与**表格腿**（#817：表头 `thead` 全部单行、窄视口表格外层滚动容器自己可横滚而页面不溢出、「工位」列每行一个状态且 `workspace 保留中` 只在 hover、状态列是 `✓/◌/⊘` 形状而非 `●` 装饰点、动作列「会话/文件」「编辑」各含一个内联 `<svg>` 且文字仍在）、外加通用 0 pageerror / 白名单外 0 console error / 无裸 i18n key；HTTP 腿（管理台入口未认证 `GET /api/admin/users` 回 401）总是跑、浏览器腿只 `E2E_UI=1` 才跑、口令走上文同一凭据目录（坐标不复述）；**点名即硬要求**（缺口令 / docker 不可用 / 容器没跑 / 容器里没 playwright / 入口 `net::` 不通一律判红），退回 skip 须显式 `E2E_UI_SOFT=1`；活栈跑的是改动之前镜像（无侧栏分组或无工位列）时按环境形状 skip 并写诊断，不为凑绿放宽断言；截图落临时目录、`REPORT:{json}` 带全部实测值。判据是**钉集合与数量**而不只钉总数：侧栏链接钉 15 个 data-test 的集合（缺/多/改名都算红）、表头钉 11 格且文案非空（否则「表头单行」在表头被删空时会假绿）；中文态量完再切 English 量一遍表头行盒与文档溢出（#817 那次表头折行最先出在英文长标签上），量完切回中文，切不回也算红（别把 dev 账号留在英文态）。#929 选定两态的代价：窄屏下「一屏看全 15 项」不再可能；且手动折叠时组标题 caret 仍显示展开态但子项不可见（有意保留的不一致）。折叠态那 14 条子项链接走 `display:none` ⇒ **退出 Tab 序与可访问性树**（「仍在 DOM」不等于仍可访问；活栈实测可聚焦的侧栏链接：宽轨态 3 条、折叠态 1 条，可达目标是 6 个组按钮 + 「关于」）。另有一条窄屏判据钉住两态判定同一口径：全部收起后一旦输入筛选词，侧栏必须转成可读宽轨且命中的链接真看得见（筛选会强制展开，宽轨判定只看显式展开态就会把筛选结果当场藏掉）。

> **管理台侧栏窄视口两态（`admin-nav-cols-e2e.mjs` 的 S1–S5，#929）**：子项链接的标签都包在
> `span.nav-label` 里（没有它，窄轨里标签会被挤成一字一行）。两态的 observable：窄视口（媒体查询是
> `max-width: 899px`，测试取 820×900；**900–1024 这一段侧栏仍是基础 210px**，别把两态当成「≤1024 全生效」）
> 下**任一组展开或正在筛选 ⇒ 210px 可读宽轨，标签单行**（单行 = `Range` 取**文本**
> 行盒按 top 归并后只有一档；直接对 `nav-label` 调 `getClientRects()` 拿到的是元素盒，flex item
> 被块化后两行也报一行）；**全部收起且未筛选 ⇒ 44px 图标轨**，此时子项 `li` 用 CSS `display:none`
> 隐藏（不是 `v-if`，DOM 里条目数不变），悬停或 `:focus-visible` 浮出**单行**标签且浮层不许把轨撑宽。**「看得见」的定义是判据的一部分**：自身与
> 整条祖先链都不被 `display:none` / `opacity:0` 藏掉，且**元素自身**的 `visibility` 计算值是 `visible`。
> 这两半不能合成一条链式检查：`display` 与 `opacity` 不可被子代覆盖（要查链），而 `visibility` **可以**被
> 子代显式覆盖（祖先 `hidden`、后代 `visible` 真能显示），链式查它会造出假红。只看 `getClientRects()` 会
> 放走「有盒子但看不见」——两次隔离变异实测：① 只给 `:focus-visible` 浮层加 `visibility:hidden`，旧版
> 判据 3/0/0 全绿，现版红在「S3 键盘 :focus-visible 浮层的标签必须真看得见」；② 只藏宽轨里**子项链接**
> 的标签（组标题与底部「关于」不受影响），旧版判据仍 3/0/0 全绿，现版红在「命中链接的 .nav-label 自身
> 必须可见」。浮层本身没有 `transition`/`opacity`，所以这条不会因过渡采样假红。
> 两条口径决定「展开」与「宽度」必须同口径：`isExpanded()` 在筛选态强制返回 true，所以 `is-wide`
> 也必须算上筛选态；**组合态是筛选优先于手动折叠**——筛着时点折叠按钮侧栏仍保持可读宽轨（否则
> 筛出的结果当场消失），`rail` 这个偏好不清掉，清空筛选即复原；筛选**无命中**时同样走宽轨，因为
> 那一格要显示的是「没有匹配项」这条消息，它得读得清。
> 已知不一致：筛选期间折叠按钮的 `aria-pressed`、`aria-label`/`title` 与图标说的都是**偏好**而不是
> 当前宽度（与折叠态组标题 caret 同一族）。S5 把这条钉住了（组合态里 `aria-pressed` 仍为 true，清空后仍为
> true）——改交互就要同时改判据与这里。
> **CSS 行为判不了 jsdom**（jsdom 不跑媒体查询，`matchMedia` 是恒 false 的桩），同一处变异（删掉
> `white-space: nowrap`）在 23 个 jsdom 用例全绿的情况下被活栈腿判红 —— 浮层类判据只能落在活栈腿。
> **可访问性代价（要改交互前先读）**：折叠态子项 `li` 被 `display:none` 隐藏，会同时掉出 Tab 顺序与
> 可访问性树 —— DOM 里始终有 15 条链接（`aria-current` 也在），但**可聚焦**数差得多：宽轨默认实测
> **3 条**（当前组两项 + 「关于」；把所有组手动展开才会到 15 条），折叠态实测 **1 条**（只剩「关于」，
> 另有 6 个组标题按钮可聚焦）。

> **活栈 UI 腿的软降级与 host-map 坐标（#932 收成一份）**：判据与解析的**唯一来源**是
> `portal/integration/lib/e2e-ui-soft.mjs` —— `shouldSoftSkip({ soft, phase, message })` / `uiSoft()` /
> `hostResolverRules()`。三条口径：① `E2E_UI_SOFT=1` 只兑**环境探测阶段**（`phase: 'probe'`：口令读取、
> docker 可用性、playwright 容器与模块在不在、解析规则能不能生效——都在真浏览器起来之前），
> **且原因属环境级**（`message` 能被同文件 `isEnvironmentLevelReason` 认成环境级）。soft 的**用途**就是
> 「确知这台机器今天跑不了活栈 ⇒ 带 `E2E_UI_SOFT=1` 降级」，所以环境级分**两族**（#938 三轮，同一个分类器、
> 不开第二套）：**① 连通性族**——Node 连接层标记 `ECONNREFUSED` / `ENOTFOUND` / `EADDRNOTAVAIL` /
> `EHOSTUNREACH` 与 `ETIMEDOUT…（连接未建立）`，**再加上 chromium 的连通性错误名**（`net::ERR_CONNECTION_REFUSED` /
> `ERR_CONNECTION_TIMED_OUT` / `ERR_CONNECTION_RESET` / `ERR_EMPTY_RESPONSE` / `ERR_NAME_NOT_RESOLVED` /
> `ERR_ADDRESS_UNREACHABLE` / `ERR_TIMED_OUT` / `ERR_INTERNET_DISCONNECTED` / `ERR_NETWORK_CHANGED`，**逐个列名、
> 裸 `net::` 前缀不算证据**——同纪律见 `portal/integration/user-usage-e2e.mjs:806`）；**② 本机工具缺失族**——
> `docker 不可用`、playwright 容器 `不在跑`、以及「提到 `playwright` 且同时出现 `里没有`/`缺失`/`ENOENT`」。
> **优先级不变**：先认服务端已应答（`\bHTTP [45]\d\d\b` / `invalid_credentials` / `rate_limited` /
> `email_send_failed`）⇒ 直接判不是环境级。**不兑（soft 下也判红）**：`HTTP 401`（凭据不对）/ `HTTP 429`
> （限流）/ `HTTP 503`（服务端失败）这类服务端应答、`ETIMEDOUT…（已连接后无响应）`、`socket hang up`
> （连接建立后被掐），以及**缺口令**（口令在但内容错是产品/配置形状）；`net::ERR_BLOCKED_BY_RESPONSE` /
> `net::ERR_ABORTED`（应用侧/浏览器策略中止）与 `… ⇒ 容器腿没有对账基准` 这类真缺陷也不在名单。未识别
> 原因**一律判红**（保守，不许悄悄兑）。这是 #938 二轮办 A 的**收紧**：旧口径（≤#937）只卡阶段不看原因 ⇒
> `E2E_UI=1 E2E_UI_SOFT=1` + 口令错时 UI 腿静默 skip ⇒ rc=0 与真跑同色；#933/#936 立的「先分类再降级」
> 不被推翻，本轮是在它之上**补卡「原因」这道门**。
> **运行阶段**（浏览器已开、已在导航/点击/断言）失败一律判红——那一步 `message` 不参与判定（阶段是唯一闸）。
> **例外清单（有诊断的合法观察 skip，不算退化、不改这条规矩）**：`admin-nav-cols` 的 `oldImage` 分支（活栈跑的是本功能之前的镜像、侧栏与用户表都不存在）会先 `t.diagnostic(...)` 点名观察再 `t.skip()`——那是「镜像世代」形状而非运行期故障，保留；它不由运行阶段判红覆盖，也不由 `assertNamedLegsRan` 兑（见下方「登记表≠实际跑过」边界）；`user-usage-e2e.mjs:818-820`（运行期 `!rep.featurePresent` ⇒ 这台栈/这个账号没有 active binding，属**已登记的 TAP≠登记表边界**：结果级判据读的是 `probe.reasons` 登记表，看不见这条运行时 skip）
> 把 `if (soft)` 排在分类**之前**就会静默吞掉运行阶段故障——这正是 #878/#884 立这条规矩的起因，
> #933 在 `admin-nav-cols` 里又抓到一处并已修。② host-map 的变量名是 `E2E_RESOLVE`（`host=ip,host=ip`）；
> 旧名 `E2E_HOST_MAP` **已停用**（#932 切片 3，用户裁决 (c)）：只要它**非空**（空串按未提供处理）就**判红**——停用消息字面是 `E2E_HOST_MAP 已停用：改用 E2E_RESOLVE（旧名不再生效）`，7 支**总是跑**的用例各查一次 `assert.fail`，不受 `E2E_UI` / `E2E_UI_SOFT` 影响（该消息里没有环境级短语 ⇒ 分类器判红，soft 吃不掉）。
> 解析出的多条映射必须用**逗号**拼进 chromium 的 `--host-resolver-rules`——空格分隔会让浏览器
> `ERR_NAME_NOT_RESOLVED`（实测，别再试第二种写法）。③ 旧名已**停用**（#932 切片 3，用户裁决 (c)）：只要 `E2E_HOST_MAP` 非空（空串按未提供）就判红，**不区分是否同时设了 `E2E_RESOLVE`、也不区分值是否相同**，旧名的值一律不再进映射；连「停用检测」一起删的判据见下方「旧名移除条件现验」一段——**条件本身可核对**，不按版本或「世代」计时。
> 接线时注意各脚本**缺省映射的条目数本来就不同**（有的只映管理台子域），别被统一缺省值改掉行为。
>
> **切片 2 落地状态（#932）**：调用方共 **7 支**，现已**全部**走 lib——`admin-locale` / `admin-nav-cols`（#933）
> 与 `seat-content` / `prompts-effective` / `llm-usage` / `user-usage` / `version-surface`（本切片；`admin-locale`
> 的自解析在本切片收尾时才迁入 lib，**此句在此前是假的、现与代码同步**）。⚠ **调用方式并不全同**：
> `admin-nav-cols`（连 env 参都省略、走 lib 默认的 `process.env`）与 `version-surface` **不传** `fallback`（前者有自己的
> 默认来源、后者此前没有自有规则，二者都吃 lib 内那两条 host 的缺省串）；其余 **5 支**（`admin-locale` / `seat-content` /
> `prompts-effective` / `llm-usage` / `user-usage`）各把**自己的原缺省串**作 `hostResolverRules(env, { fallback })` 第二参传入。三点补充：
> ① `fallback` 只在 `E2E_RESOLVE` **未非空提供**时取代 lib 内的缺省串（切片 3 起旧名一律不参与取值，与 `fallback` 无关）；`E2E_RESOLVE` 被**非空提供**
> ⇒ `fallback` 不参与（实现里**空串按未提供处理**，见 lib 里 `hasResolve`/`hasLegacy` 的判定；单测钉着这几件事）。
> ② 这 7 支现在各有一条**总是跑**的诊断腿（`{ timeout: 60_000 }`，函数体第一件事先报本次生效的映射、随后做旧名停用检查：非空 ⇒ 判红），所以旧名
> 提示**与是否点名 `E2E_UI` 无关**都看得见（放进 UI 腿会被那条腿的早退吞掉）。③ UI 腿改成「**先分类再
> 降级**」后，运行阶段的 `net::` 不再算环境形状——现验：把坐标指到真不通的 `192.0.2.1`，`version-surface`
> 判红 `# fail 1 / # skipped 0`、RC=1（旧写法在这里会 skip 并拿 RC=0，就是 #878/#884 那个假通过）。⚠ 拿
> `127.0.0.2` 当坏坐标**不成立**：Traefik 绑 `0.0.0.0` 且按 SNI 路由，它照样能命中。
>
> **旧名移除条件现验（#932 切片 3 已落地）**：本切片已删掉「旧名生效」——lib 的 `hostResolverRules` 不再让 `E2E_HOST_MAP`
> 参与取值，只保留**停用检测**这一处 `env.E2E_HOST_MAP` 读取（非空即 `retired` 判红，七支**总是跑**的用例据此 `assert.fail`）。判据**不是**
> 「裸 `grep -rn E2E_HOST_MAP portal/ scripts/ docs/` 只剩一行」——裸 grep 会命中注释、单测里的 `{ E2E_HOST_MAP: ... }` 字面量与本文，多行属正常。
> 真正的判据走 `grep -rn "env\.E2E_HOST_MAP" portal/ scripts/`（单测里的旧名是 `{ E2E_HOST_MAP: ... }` 字面量、不以 `env.` 前缀出现，故不被
> 命中）：**现在还命中 lib 的检测读取一处**（`const legacy = env.E2E_HOST_MAP`，行号随文件漂移、不钉死）⇒「7 支全改完」与「调用点之外无人可执行
> 解析」两半都已成立，本切片把「旧名生效」也一并收成了判红。将来若要**连停用检测一起删**（彻底不认旧名），判据就是这条 grep **命中为零**
> ⇒ 按 §1.2.2 的规矩，在同一个变更里删掉 lib 的停用检测、`HOST_MAP_RETIRED_MESSAGE`、七支**总是跑**用例里的 `assert.fail(HOST_MAP_RETIRED)`
> 与相应单测——**不是**删 `{ fallback }` 这个 API（调用方靠它保留各自原缺省语义），**不按版本或世代计时**。

##### 点名口径与「点名却整腿静默 skip」假通过（#937，活栈 e2e 结果级判据）

> **点名口径**（哪支信号点哪条腿）：`E2E_UI=1` 点 **UI 腿**（真浏览器，走 `probeUi` + `shouldSoftSkip` 的
> probe/run 分类）；`E2E_HTTP=1` 点 **HTTP 腿**（依赖登录的只读/往返端点）。未点名都允许 skip——本地
> 没有活栈也得能跑 `npm test`，别把本地闸搞挂。
>
> **哨兵核不出「口令文件在但内容错」**：四支（`seat-content` / `llm-usage` / `user-usage` / `version-surface`）
> 原有的「哨兵」用例只断言 `CRED_PASSWORD !== null`（文件**在不在**）。`ADMIN_PASSWORD_FILE` 指到一个存在
> 但内容错的口令文件时，哨兵过了，可登录返回 `HTTP 401 invalid_credentials` ⇒ 全部依赖登录的 HTTP 用例按
> `probe.reasons[leg]` **静默 skip** ⇒ `# fail 0 / rc=0`，与真跑同色 = 假通过（#937 现验：`ADMIN_PASSWORD_FILE=/tmp/wrongpw
> E2E_HTTP=1 node --test portal/integration/seat-content-e2e.mjs` 修前 `# pass 2 / # fail 0 / # skipped 10 / RC=0`）。
>
> **修法＝一条可复用结果级判据**（四支共用，别再抄四份）：`lib/e2e-ui-soft.mjs` 的
> `assertNamedLegsRan({ requested, phase, legs:[{name,skipped,reason}], soft })`，四支各在末尾加一条**总是跑**
> 的检查用例（不受 `E2E_UI`/`E2E_HTTP` 早退影响，照 §1.2.3 那条 H0 诊断腿的写法），把该支各 HTTP 腿的
> `{name, skipped: !!probe.reasons[key], reason: probe.reasons[key]}` 汇总传入；腿名点名到具体端点（别只报「HTTP 腿」）。
> 语义（与 #933/#936 同形：**先分类再决定降级**，`if (soft)` 不写在分类之前）：
> ① `!requested` ⇒ 什么都不做；但 `requested` 却**登记表为空**（`legs` 省略或 `[]`）⇒ **判红**（#938 办①：
> 那时 `ranLegs=[]` 且 `failures=[]` ⇒ `ok` 恒真 = 判据空转、等于没写）；② 点名且整腿一条没跑 ⇒ 判红，逐条列 `name`+`reason`（看得见 `HTTP 401` /
> `429 rate_limited` / `503 email_send_failed`）并说明「整腿静默 skip ⇒ rc=0 与真跑同色 = 假通过」；③ 点名且部分
> skip ⇒ 每条 skip 先判原因是否环境级、再叠加 `E2E_UI_SOFT`——**只有**「`E2E_UI_SOFT=1` 且原因环境级」才放行并
> `diagnostic` 点名放行了哪条；**401（凭据不对）/ 429（限流）/ 503 一律红，不降级**。这是加在 `shouldSoftSkip`
> 之上的结果级检查；#938 二轮办 A 后 `shouldSoftSkip` 自己也看原因，两处共用**同一个** `isEnvironmentLevelReason`
> （回归单测钉着：probe+soft+`HTTP 401`⇒false / probe+soft+`ECONNREFUSED`⇒true /
> probe+soft+超时（已连接后无响应）⇒false / run+soft+`ECONNREFUSED`⇒false）。
>
> **合法软降级的环境级边界**：`ECONNREFUSED` / `ENOTFOUND` / `EADDRNOTAVAIL` / `EHOSTUNREACH`，
> 加上**只限「连接未建立」的** `ETIMEDOUT`（#938 收窄，见下两段）。`socket hang up` 在 #938 二轮办 B **移出集合**：
> 它表达的是连接**建立之后**对端断开（服务活着却被掐），soft 放行会把真回归洗绿；连接未建立的断连本来就叫
> `ECONNREFUSED` / `EHOSTUNREACH` / `ETIMEDOUT…（连接未建立）`（两面反向单测钉住）。`ETIMEDOUT` 是 #937 实机补进来的：把坐标指到真不通的
> `192.0.2.1`（TEST-NET，无路由），HTTP 腿报的是 `… 连不上：ETIMEDOUT 20000ms`（connect 到超时；**旧版形态**，
> 当时还没后缀，#938 办②起带后缀、见下两段），与 `EHOSTUNREACH`
> 同族属「连不上」，不是服务端应答——现验 `E2E_HTTP=1 E2E_UI_SOFT=1 E2E_RESOLVE=admin.fde.erix.vip=192.0.2.1 …seat` ⇒ `RC=0`、
> 诊断逐条点名「已软降级」；同一坐标不给 soft ⇒ `RC=1`（`ETIMEDOUT` 也判红，只有显式 soft 才降级）。
> #938 三轮把「环境级」**补全为两族**（完整口径见本节开头「环境级分**两族**」段，此处不重复定义）：
> 上面这两段是**连通性族**里的 Node 标记与 `ETIMEDOUT` 收窄；连通性族**另含** chromium 连通性错误名
> （`net::ERR_CONNECTION_REFUSED` / `ERR_CONNECTION_TIMED_OUT` / `ERR_CONNECTION_RESET` / `ERR_EMPTY_RESPONSE` /
> `ERR_NAME_NOT_RESOLVED` / `ERR_ADDRESS_UNREACHABLE` / `ERR_TIMED_OUT` / `ERR_INTERNET_DISCONNECTED` /
> `ERR_NETWORK_CHANGED`，逐个列名、裸 `net::` 前缀不算证据；`net::ERR_BLOCKED_BY_RESPONSE` / `net::ERR_ABORTED`
> 不算）。并**新增本机工具缺失族**：`docker 不可用`、playwright 容器 `不在跑`、「`playwright` 且出现 `里没有`/
> `缺失`/`ENOENT`」——这正是 `E2E_UI_SOFT=1` 文案在教用户降级的那类（「这台机器今天跑不了活栈 ⇒ 带 soft 降级」）；
> 旧版把 docker/容器缺项当判红，等于把这条退路废掉。未识别原因仍**一律判红**。
>
> **`ETIMEDOUT` 拆连接前/连接后（#938 办②；二轮把口径改成以实测为准，不再断言 Node 语义）**：实测现象是
> 超时在**连接还没建立**（坏坐标/无路由，socket 静默到超时）与**已连接但对端不回数据**（服务活着却不响应）
> 两种情形下长得一样 ⇒ soft 会把后者当环境级放行掉。四支
> `httpRequest` 封装（`portal/integration/seat-content-e2e.mjs:157`+`:180`、`llm-usage-e2e.mjs:181`+`:204`、
> `user-usage-e2e.mjs:200`+`:223`、`prompts-effective-e2e.mjs:157`+`:180`）因此记一个 `connected` 标志（`socket` 上
> `once('connect')`，再用 `s.connecting === false` 覆盖复用连接不再触发 `connect` 的情形），把超时写成两种**可 grep 的形态**：
>
> - `ETIMEDOUT 20000ms（连接未建立）` ⇒ **环境级**（只有带 soft 才降级）；
> - `ETIMEDOUT 20000ms（已连接后无响应）` ⇒ **一律判红**，与 `E2E_UI_SOFT` 无关；
> - 没带后缀的裸 `ETIMEDOUT` 分不清是哪一种 ⇒ 保守当**不是**环境级（分不清就不放行）。
>
> **以实测形态为准（评审说「连接前超时不走 `req.setTimeout` 回调 ⇒（连接未建立）分支不可达」，实测否掉）**：
> 坐标指 `192.0.2.1`（blackhole）时，`E2E_HTTP=1` **不给** soft 的红点里出现 **19 次 `ETIMEDOUT 20000ms（连接未建立）`、
> 0 次「已连接后无响应」**（#938 二轮复测：seat 19× / llm 10× / user 14×，均 RC=1）；给 soft 则 **9 条「已软降级」全带
> `连接未建立`**、RC=0（复测：seat 9× / llm 3× / user 5×）⇒ 回调确实在连接前触发。另：分类器单测只把两种后缀**当字符串**喂；
> 封装真实产形（`httpRequest` 是模块私有函数，脚本一加载就带活栈副作用）**由真机格覆盖**，单测不假装覆盖。
>
> **服务端已应答的信号优先拒绝（#938 办④；办 C 二轮加词边界）**：lib 的 `isServerAnsweredReason` **先**判 reason 里有没有
> **精确三位状态码** `\bHTTP [45]\d\d\b` / `invalid_credentials` / `rate_limited` / `email_send_failed`，命中就直接认定**不是**环境级——
> 无论同一条 reason 里有没有网络标记。原因是那组环境标记是**子串**匹配：封装把状态码与网络错拼进同一句时环境标记会胜出
> ⇒ soft 把服务端应答放行掉。办 C：旧形态 `HTTP 4\d\d|HTTP 5\d\d` 没边界，`HTTP 401ms` / `HTTP 4000` 这类非精确串也命中
> （偏保守误拒，不洗绿，但把真环境级原因打成红），现加词边界；`HTTP 200` / `HTTP 302` 本就不在集合内，2xx/3xx 不触发拒绝
> （新单测各钉）。
>
> **现验两面**（只认退出码）：错口令 `seat` ⇒ `RC=1`（全 skip「假通过」分支）；错口令 `version-surface` ⇒ `RC=1`
> （部分 skip 分支：`A1 /api/health` 不依赖口令仍跑，红点走「不能用 skip 冒充通过」而非「假通过」）；正常栈
> 四支 `E2E_HTTP=1` 各 `RC=0`、依赖登录的 HTTP 腿全真跑。**「每支仍剩 1 条 skip＝未点名的 UI 腿」是那次带夹具验收
> （同一台活栈、栈上有会话/目录/第二台 FDE 等样本）的实测结果，不是所有栈况的保证**：腿跑不跑取决于样本，缺样本时
> 还会有**额外的显式 `t.skip()`**——例如 `portal/integration/seat-content-e2e.mjs:352`（没有会话可点开）/ `:393`
> （找不到第二台有会话的 FDE）、`portal/integration/version-surface-e2e.mjs:379`-`:380`（`fdes=[]` ⇒ A3 那句「每行都带标注」
> 没有对象）。所以判「是不是假通过」只认 `assertNamedLegsRan` 的结果级判据与退出码，**别拿「skip 条数＝1」当口径**；
> **已知边界（#938 四轮，本 PR 不实现，另在 issue #937 留跟进项）**：`assertNamedLegsRan` 读的是 `probe.reasons` 与腿内显式登记的降级/失败表，**不是 TAP 的实际结果** ⇒ 「登记表说跑过」不等于「真跑过」；运行期条件里的 `t.skip()`（非上述登记型）不由它兜。
> 未点名、无坐标 ⇒ `RC=0` 且允许 skip。单测 `test/integration-e2e-ui-soft.test.js` + `portal/test/e2e-ui-soft.test.js` 钉语义
> （未点名放行 / 点名却没登记 ⇒ 判红 /
> 全 skip 判红 / 部分 skip 只放行环境级 / 401·429·503 不放行 / 超时的连接前-连接后归类 /
> 服务端应答优先拒绝与词边界（HTTP 200/302 不触发、`HTTP 401ms`/`HTTP 4000` 不再命中）/ `socket hang up` 非环境级（两面各钉）/
> `shouldSoftSkip` 的 probe 也要看原因、空与未知文案不放行）+ `uiSoft` 回归，跑在根 `npm test`。
> **#938 三轮补验（本机工具缺失族用 env 模拟，不改代码）**：`PLAYWRIGHT_CONTAINER=does-not-exist-xyz E2E_UI=1
> E2E_UI_SOFT=1 …llm-usage` ⇒ `RC=0` 且诊断点名「`不在跑`…按环境形状 skip」被兑；同格**不给** soft ⇒ `RC=1`；
> `E2E_UI=1 E2E_UI_SOFT=1` + 错口令 `seat` ⇒ `RC=1`（401 仍不兑，未破坏）；`+ 坏坐标 192.0.2.1` ⇒ `RC=0`（带
> `连接未建立`）；`E2E_UI=1` 无 soft + 错口令 ⇒ `RC=1`。两族单测在 `test/integration-e2e-ui-soft.test.js` 逐条钉
> 上表字面串（`docker 不可用` / `不在跑` / `playwright … 里没有` / `net::ERR_CONNECTION_REFUSED` ⇒ 兑；
> `net::ERR_BLOCKED_BY_RESPONSE` / `net::ERR_ABORTED` / `… ⇒ 容器腿没有对账基准` / `/api/admin/version 抛错` ⇒ 判红）。

#### 1.2.4 安全回归

安全回归用例（§3.1/§3.2）**不能只写单测**——它们验证的是「容器网络/宿主防火墙/边缘认证」的真实行为，必须在真实 docker 网络与真实 Traefik/portal 栈上跑。本机可跑的部分用真容器验证（本机 docker 组 quirk 与绕过命令见冷层）；目标环境事实部分（如宿主是否真的跑了 `gitea:3000`/`mssql:1433`/`portainer:9000`）必须**目标环境实测**（topology §6.1「验收矩阵（目标环境实测，逐项打勾）」）。

### 1.3 本机坐标与 dev 探针口径（值不在本仓库）

> 本机/参考实例运行环境坐标（Node/.NET/Docker 版本、已拉镜像、宿主端口占用、dev 入口 URL、口令文件路径、docker 组 quirk）是机器事实，不在本仓库 ⇒ 见 `~/projects/docs/station-dev-machine.md`（源 pi-tools，自托管，不在公网）。
> 本文命令一律直接写 `docker <cmd>`；本机若会话不在 docker 组需包一层组切换，该 quirk 与绕过命令属本机事实、见冷层，非本机无需包装。
> 本节只留可移植 policy：
>
> 1. dev 栈登录体字段是 `login` 不是 `username`。
> 2. **脚本/agent 要调 API ⇒ 登 dev 专用脚本账号**（本文下称「脚本账号」：`role=fde`，不开邮箱码也不开 TOTP ⇒
>    口令直通，零邮件、不卡第二因素；⚠ **账号名本身就是 dev 坐标**（AGENTS §6）⇒ 名字、口令文件路径、dev 入口
>    一律取自冷层 `~/projects/docs/station-dev-machine.md`）。**别登人的账号**：开着邮箱验证码的账号
>    每登一次寄一封真邮件，而脚本读不到那枚码 ⇒ 白寄一封 + 拿不到会话 + 重试再寄一封（成因 ⇒ §8.187）。
> 3. 要管理员面就登 `admin`（今天口令直通）；要测第二因素就自建带 TOTP 的种子账号：step1 拿
>    `pending_token`（它不是会话，只能用来交第二因素）→ 本地算码 → step2 换 cookie。
> 4. **脚本发写方法（POST/PATCH/DELETE）必须带 `Origin: <dev 入口>`**，否则被 CSRF 闸拒；`GET` 不受影响。
> 5. API 令牌端点（签发/列表/吊销）**当前停用**（`portal/src/http.js` 的 `TOKEN_ROUTES_ENABLED=false` ⇒ 三端点 `404`）
>    ⇒ 脚本一律用脚本账号的 session（见第 2 条），**别把 Bearer 配方写进新脚本**；启用后契约 ⇒ `docs/api/portal.md` §2.13。
> 6. dev 入口 URL、口令文件路径、宿主端口占用一律从冷层取，别写进本文。
> 7. 用 API 建 dev 账号的两条坑（实测 261211）：`llm.main_model_id` 必选**对话类**且支持 `tool_calling` 的
>    模型——主模型槽接受 `text` / `vision` 两类（`vision` 是能看图的对话模型，目录里同名的 vision
>    槽是另一回事），`embedding` 等非对话类仍被 `validation_failed`「模型类型不匹配」拒；
>    `must_change_password` 在建号与管理员重置两条路都写死 `true`（受限会话会挡业务接口），
>    dev 直改库清掉。
> 8. **脚本账号要跑 run，先确认它有 active LLM binding**（#802，照抄配方查假 404 的人由此拦下）：
>    执行层的 endpoint / apiKey **恒取占位 config**，心跳下行的 `models` 只决定 model 名 ⇒ 没 binding 时
>    run **照建照跑**，几秒后 `failed`，`error` 是上游裸 `404 page not found`——**那不是网关坏了**，
>    是这个账号没有 binding。探法二选一：查库
>    `SELECT state, main_model_name FROM fde_llm_bindings WHERE fde_id = <该账号 id>`（`state='active'`
>    且 `api_key` 非空才算），或看 FDE 心跳响应里的 `models` 是否为 `null`。**不查库也能定**：run 终态的
>    `termination.detail === 'no_llm_binding'`、执行层日志里那条 `no_llm_binding:` warn（两者同字面）。
> 9. 开箱态可能是 `fde_onboarding` 卡在 `provision: failed`、`llm-binding` 还是 `pending`（provision 常见>    外不该有别的，有就先挪走再复跑（根目录 `npm ci` 只重装根 `node_modules`，不清嵌套）。
>    成因 = gitea 侧不可达）。dev 修复手法（**不是契约**）：把 `fde_onboarding.steps` 里失败的
>    `provision` / `materialize` 手工标 `done`，**只**重跑 `llm-binding`——`portal/src/onboarding.js` 的
>    `retryOnboarding` 只重置**第一个**失败步骤，不先手工标就会再撞同一步。
> 10. **重装依赖不会清掉「嵌套安装」，而嵌套的会被优先解析**（实测 261129）：`runner/node_modules/erix-agent`
>    留着升引擎**之前**的旧版，`runner/test/` 下的用例就把引擎解析到旧版 ⇒ 5 条断言在根 `npm test` 里红，
>    而在自带干净 `node_modules` 的 worktree 里同一批全绿——**这种红不是代码回归**。跑基线前先探：
>    `find . -maxdepth 3 -type d -name node_modules -not -path "./node_modules/*"`；除 `portal/frontend/node_modules`

### 1.4 阶段可执行验收清单（P1 / P2 / P3）

> 分期口径 = 规格 §15 + deploy §7（P1 范围声明）。每条给「命令 + 期望输出 + 判定标准」；命令只列验收动作，契约细节引用 §3 对应小节，**不在此重复定义**。

**P1（登录→建项目→对话→工具卡片→停止；单 FDE；无预览/LLM/SSO/审批）**

| # | 验收项 | 命令 | 期望输出 | 判定标准 |
|---|---|---|---|---|
| P1-1 | 语法 + 单测 | `node --check <改动文件>`；`npm test` | 退出码 0、全绿 | §1.2.1/§1.2.2 |
| P1-2 | schema.sql 空库可执行 | §2.2.2 命令 | `COMMIT`、退出码 0 | 无 `ERROR`（§2.2.2） |
| P1-3 | 临时栈集成 + 清理 | §2.2 全套 + 清理断言 | 测试通过 + 无 `station-test-*` 残留 | 退出码 0（§2.2.4） |
| P1-4 | internal token 拒绝路径 | §3.2 C1/C2/C3/C6 | 401/403 各分支 | 逐条匹配（§3.2 C） |
| P1-5 | 幂等/崩溃核心 | §3.4 R4/R7/R10/R11（**R6 已随 #640 退役**，见 §3.4 该行） | 无重复事件 / fence 旧写 / `run_end` 唯一 | 逐条匹配（§3.4） |
| P1-6 | 网络隔离（本机可跑） | §3.1 N1–N3/N6 | N1 通、N2/N3 拒、N6 通（N4 归 P2） | 逐条匹配（§3.1） |
| P1-7 | 真机主链路 | §3.7.1 playwright + vision | 登录→建项目→对话→工具卡片→停止 | 截图可读 + 无致命 console（§3.7.1） |
| P1-8 | contract-tests 接入 | §3.6.3 | 导出面正确 + 深路径 `ERR_PACKAGE_PATH_NOT_EXPORTED` | 部分：store/file-tools/tool-result 三个套件已接入并在 `npm test` 面里；**config provider 那条未接入**（§3.6.3 接入落点） |

**P2（多 FDE、run 级端口分配+预览、事件重放、工具审批、账号生命周期）**

> 端口分期口径（规格 §8.2/§7.1）：**项目级端口（1 个/项目）归 P1**，**run 级端口（块内 7 个/run）+ 预览归 P2**——P1 验收已覆盖项目级端口分配。

| # | 验收项 | 命令 | 期望输出 | 判定标准 |
|---|---|---|---|---|
| P2-1 | 预览 ticket/cookie 全分支 | §3.2 B1–B9 | 401/403/404 各分支 + 不泄露 portal cookie | 逐条匹配（§3.2 B） |
| P2-2 | FDE A 无法访问 FDE B | §3.1 N4（多 FDE 真机） | 拒 | topology §7 |
| P2-3 | 断线重连不漏事件 | §3.7.2 | `Last-Event-ID` 补发、seq **单调递增**（⚠ **#502 起允许跳号**，不得拿跳号当丢事件） | §3.7.2 |
| P2-4 | 路由发布端到端 | §3.5 T1–T3 | 生成 router+service、原子替换、失败保留上一版 | §3.5 |
| P2-5 | 工具审批 + 超时 `expired` | §3.6.2 U10/U11 | 审批决定 / 10min 超时 / 迟到决定 `409` | §3.6.2 |
| P2-6 | 账号生命周期 workflow | onboarding/offboarding 脚本（规格 §7.2/§7.3） | 建子网/起容器/分配端口/物化 + 停容器/吊销 | 脚本走通 |

**P3（LLM 网关 + 用量记账 + 审计）**

| # | 验收项 | 命令 | 期望输出 | 判定标准 |
|---|---|---|---|---|
| P3-1 | LLM 注入（来源子网→身份） | topology §4-L7 实测（§10 证据 8） | A 子网拿 alice key、伪造 Authorization 被覆盖、无匹配 404 | topology §10 证据 8 |
| P3-2 | 成本按客户项目归集 | 拉网关用量 → `usage_ledger` | `source='gateway'` 行、按 `key_alias`/`project_id` 归集 | model §5 |
| P3-3 | 改 endpoint 无效 | 出口策略实施后实测 | 外部 LLM 域名不可达、仅 `llm.<base>` 可达 | 规格 §11（安全团队策略依赖，issue #3） |
| P3-4 | 审计 | `audit_log` 查询（关键动作：登录/端口分配/预览授权/LLM 调用） | 关键动作落审计、可检索 | 规格 §14 |

---

## 2. 隔离约定

### 2.1 单测隔离（硬规则）

单测必须满足：

1. **路径参数注入**：任何涉及用户配置、容器网络、bind mount、宿主路径（`/srv/erix/users`、`/docker`）的代码，其路径必须由构造函数/工厂注入（默认值只为生产），单测注入临时目录（`fs.mkdtempSync` / `os.tmpdir()`），**不碰真实 `/srv/erix/users`、`/docker`**。
2. **不碰真实 docker**：容器生命周期、网络、socket 逻辑的测试一律用**接口注入的 fake**（`DockerApi` 接口的 in-memory/HTTP stub），不 `docker.sock`、不 `docker run`。
3. **不碰真实 DB**：DB 逻辑的单测用 SQL 语义层的 fake 或 `pg-mem` 类内存库；真正需要 Postgres 约束（唯一索引、CAS、`FOR UPDATE SKIP LOCKED`、`NOTIFY`）的验证放到集成层（§2.2），因为内存库无法模拟这些语义。
4. **时间可注入**：租约/心跳/TTL/重试退避的时间一律注入时钟，单测用 fake clock；不 `sleep`。
5. **随机可复现**：涉及 `crypto.randomBytes` 的（token、run_id、claim_token）通过 seed/stub 注入，断言用不变量（长度、字符集、唯一性、哈希只存哈希），不依赖具体随机值。

> 判定：单测进程内出现 `/srv/erix/users`、`/var/run/docker.sock`、真实 `docker ps`、真实 DB 连接 → 视为破坏隔离，测试不通过。反例（允许）：`psql -f schema.sql` 空库可执行性验证是**集成层**的验收命令（§2.2.2），不是单测。

### 2.2 集成测试临时栈

#### 2.2.1 临时 Postgres（隔离、一次性、随机名）

```bash
DB_NAME="station-test-$RANDOM"
NET_NAME="station-test-net-$RANDOM"

# 起临时网络 + 临时 postgres:16（--rm，退出即删）
docker network create $NET_NAME
docker run -d --rm --name $DB_NAME --network $NET_NAME \
  -e POSTGRES_USER=station -e POSTGRES_PASSWORD=test -e POSTGRES_DB=station_test \
  postgres:16

# 等它就绪（pg_isready 容器内自带）
docker exec $DB_NAME pg_isready -U station -d station_test -t 15
# 期望：输出 "<host>:<port> - accepting connections"
```

判定：`pg_isready` 在 15s 内 `accepting connections`，否则集成测试不启动。

##### 真库用例的两个口径（`TEST_DATABASE_URL` 与夹具串行化）——跑全量前先看这两条

- **`TEST_DATABASE_URL` 是「真库用例」的总开关**：它指向一个**一次性** postgres:16（上面 §2.2.1 那台，
  绝不指向真库 `station-db`）。**未设置 ⇒ 整个真库文件 `skip`，不是「假通过」**：入口文案由
  `portal/test/pg-fixture.js` 的 `SKIP_WITHOUT_PG` 单点持有（「TEST_DATABASE_URL 未设置：真库用例需一次性
  postgres:16（docs/testing.md §2.2.1），无 PG 时整体跳过」），**所有真库文件共用同一句话**，**不要再抄出第三种说法**。
  （**本页不列真库文件清单**——它一直在长，写死必漂（261127 就漂过一次：这里曾写「两支」，现取已到十几个）。
  要清单就现取：`grep -rl SKIP_WITHOUT_PG portal/test test`（结果里 `portal/test/pg-fixture.js` 是**定义处本身**，
  不是用例文件）。另有**一支不走这个入口**：`portal/test/migrate-fresh-db.test.js` 比 `SKIP_WITHOUT_PG` 这个导出更早，
  里面是**字面重复的一份同文案** ⇒ 上面那条 grep 抓不到它。
  ⇒ **改那句 skip 文案必须同时改两处**：`pg-fixture.js` 的导出 + `migrate-fresh-db.test.js` 的字面量；
  新增真库文件一律 `import { SKIP_WITHOUT_PG } from './pg-fixture.js'`，别再另起一句。）
  ⇒ 看门禁报告时，**「N skipped」不是失败也不是绿**：要真验迁移/夹具链路，必须带 `TEST_DATABASE_URL` 跑一遍全量
  （`npm test` 本身会自动包含它们；CI 无 PG 就是 skip）。**带 PG 跑全套不用手搓**：`scripts/real-db-legs.sh`。）
- **夹具自己串行化，不要手工串行、也不要手工删锁**：`portal/test/pg-fixture.js` 用一把**跨进程文件锁**
  （缺省 `os.tmpdir()` 下的 `station-test-bootstrap.lock`，即 `/tmp/station-test-bootstrap.lock`）盖住「**建库 → baseline/bootstrap/增量迁移 → 用例体 → 删库**」整段。
  为什么要锁（现查，不是猜）：**每一个**真库文件（现三个，见上条）都在注入的实例上跑 `bootstrap.sql` 的**集群级**角色 DDL
  （`ALTER ROLE … LOGIN/PASSWORD`、`CREATE ROLE`），写的是 `pg_authid` 的同一行 ⇒ 两条连接在两个**不同**的新库里
  同时改 ⇒ `tuple concurrently updated`（XX000）；而 `migrate.js` 的 `pg_advisory_lock` **挡不住**它
  （advisory lock 作用域带 database OID，两个持锁者在两个新库里 ⇒ 互看不见）⇒ 锁必须在**库外**。
  Node 没有 `flock(2)` 绑定，故用 `open(…,'wx')` 原子创建 + **pid 活性探测 + mtime 兜底**做等价语义
  （持有者崩了不会把后面的套件钉死）；**释放只认自己那个 token**（超时那条腿已放手时绝不删别人的锁）。
  ⇒ 带 PG 跑全量 `npm test` **不需要**人工拆文件跑，也不要把锁当残留去 `rm`（`STATION_TEST_LOCK_TIMEOUT_MS`
  缺省 900s，拿不到锁宁可红一条也不吊死整条 `npm test`）。

##### 一条命令跑全部真库腿：`scripts/real-db-legs.sh`（工具，不是闸）

上面那条总开关的另一面：**不设 `TEST_DATABASE_URL` 时这些文件整文件 skip，而 skip 既不红也不绿**
⇒ 真库腿里的判据可以漂很久都没人看见（判据存在 ≠ 判据生效）。`scripts/real-db-legs.sh` 把
「按本节起一台一次性 PG → **现取**真库文件清单 → 带着 `TEST_DATABASE_URL` 跑 → 删容器」
收成一条随手能跑的命令，让「所有真库文件默认永远 skip」这件事至少有一条命令能当场翻篇：

```bash
./scripts/real-db-legs.sh          # 起一次性 PG → 现取清单 → 跑 → 删容器；退出码原样传出
./scripts/real-db-legs.sh --keep   # 跑完不删容器，打印容器名与连接串，方便反复调同一台
```

- **清单是现取的**（`grep -rl SKIP_WITHOUT_PG portal/test test`），脚本里不写死文件名也不写死个数
  （与本节口径一致）：新增真库文件只要接进 `SKIP_WITHOUT_PG` 这个入口，就自动被这条命令覆盖。
- **判定只认退出码**（AGENTS.md §4）：末行 `real-db-legs: rc=<n> files=<n>` 里的 `rc` 是 `node --test`
  的退出码原样；脚本另把 `# pass` / `# fail` / `# skipped` 三行原样透出来，那只是给人看的。
  `skipped` 不为 0 = 这些文件其实没连上 PG，等于这条腿没跑。
- **它不是门禁**：CI 里没有 PG ⇒ 这些文件在 CI 里**仍然 skip**，这条脚本不会替 CI 把它们变绿；
  要不要给 CI 加 PG service，在 issue #873 里等拍。
- 它按本节口径起的是**一次性**实例（绝不指向真库 `station-db`），宿主端口与镜像可用
  `--port` / `--image` 覆盖（宿主端口占用实况属本机坐标 ⇒ 冷层，见 AGENTS.md §5）。

#### 2.2.2 schema.sql 空库可执行性（D3 验收锚点，集成层）

```bash
docker exec -i $DB_NAME psql -U station -d station_test -v ON_ERROR_STOP=1 \
  < docs/data/schema.sql
# 期望：输出 CREATE TABLE / CREATE INDEX / COMMIT；退出码 0
# 失败（任一语句报错）→ 整体回滚（schema.sql 单事务 BEGIN;…COMMIT;），退出码非 0
```

判定：`ON_ERROR_STOP=1` 下退出码 0，且无 `ERROR`。这是 D3「`psql -f schema.sql` 在空库可执行」在临时栈上的可复现形式。

#### 2.2.3 伪造 FDE 容器（whoami 假容器 + 手动写 port_allocations）

> 集成测试不真跑 FDE 镜像（那属于 e2e/真机）。用 `traefik/whoami -port <p>` 假容器充当「dev server」，再**手动向临时 DB 写 `fde_networks` / `port_allocations` / `route_outbox` 行**，供 reconciler 发布路由、供 forwardAuth/隔离测试命中。`traefik/whoami` 支持 `-port` 指定监听端口（本机已实测 `--help`），可直接在 4000 监听以对齐 grammar 端口。
>
> **本节起两条 `/29` + 两个 whoami（`-a`/`-b`）**：既服务 N1–N3/N6（单 FDE），也服务 P2 的 N4（FDE A → FDE B 跨 bridge 拒）。下面所有变量在 §3.1 复用。

```bash
# 镜像 pin：先 pull 再记 resolved digest（供 §3.1 网络连通/DNS 断言使用）
CURL_IMAGE="curlimages/curl:8.9.1"
ALPINE_IMAGE="alpine:3.20"
docker pull $CURL_IMAGE $ALPINE_IMAGE

# 两条 /29（默认池样例，前缀 10.200.x.0/29）
FA_NET="fde-testfake-a"; FA_SUBNET="10.200.9.0/29";  FA_GW="10.200.9.1";  FA_IP="10.200.9.2"
FB_NET="fde-testfake-b"; FB_SUBNET="10.200.10.0/29"; FB_GW="10.200.10.1"; FB_IP="10.200.10.2"

docker network create --subnet $FA_SUBNET $FA_NET
docker network create --subnet $FB_SUBNET $FB_NET
# 起假 dev server：各自 .2，监听 4000（whoami 回显请求头，便于断言注入/未注入）
docker run -d --rm --name ${FA_NET}-svc --network $FA_NET --ip $FA_IP traefik/whoami -port 4000
docker run -d --rm --name ${FB_NET}-svc --network $FB_NET --ip $FB_IP traefik/whoami -port 4000

# 手动写 DB 行（复现「路由表里没有 = 不可达」的反向断言用）——经临时 DB 执行：
docker exec -i $DB_NAME psql -U station -d station_test -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO users (id, login, fde_name) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'alice', 'alice'),
  ('00000000-0000-0000-0000-0000000000a2', 'bob',   'bob');
INSERT INTO projects (id, user_id, name, repo_url, root_path, slot) VALUES
  ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a1',
   'proj1', 'https://git.example/alice/proj1.git', '~/projects/proj1', 2),
  ('00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-0000000000a2',
   'proj1', 'https://git.example/bob/proj1.git',   '~/projects/proj1', 2);
INSERT INTO fde_networks (fde_id, network_name, subnet, prefix_len, gateway, pool, state) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'fde-testfake-a', '10.200.9.0/29',  29, '10.200.9.1',  'default', 'allocated'),
  ('00000000-0000-0000-0000-0000000000a2', 'fde-testfake-b', '10.200.10.0/29', 29, '10.200.10.1', 'default', 'allocated');
-- ⚠ 迁移 0019（#246）之后：**未释放**的 port_allocations 行端口必须落在全局号池 22000–29999 内，且**跨 FDE 不得重复**（`port_allocations_live_global_port_key`），否则当场 23514/23505；只有 `state='released'` 的行才允许保留 4000 段历史号码。
INSERT INTO port_allocations (id, fde_id, scope, project_id, run_id, port, role, hostname, url, exposure, state) VALUES
  ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000a1',
   'project', '00000000-0000-0000-0000-0000000000c1', NULL,
   22000, 'frontend', 'alice-p-22000.fde.test', 'https://alice-p-22000.fde.test', 'private', 'allocated'),
  ('00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-0000000000a2',
   'project', '00000000-0000-0000-0000-0000000000c2', NULL,
   22010, 'frontend', 'bob-p-22010.fde.test',   'https://bob-p-22010.fde.test',   'private', 'allocated');
SQL
```

> 注：上面的最小 seed 满足 `users`/`projects`/`fde_networks`/`port_allocations` 的外键与 CHECK（schema.sql §2/§4/§9），`fde_networks` 的 `pool='default' ∧ prefix_len=29 ∧ subnet << 10.200.0.0/16` 与 `gateway = host(subnet)+1` 两条 CHECK 均成立；两条 `port_allocations` 的活跃 `hostname` 全局唯一（`port_allocations_live_hostname_key`）不冲突。**路由发布的触发**另需 `route_outbox` + `route_revisions` 行（见 §3.5，本文不在此重复），本节 seed 只证明「假容器 + 手动写 port_allocations」这条隔离/认证测试的前置路径。

判定：假容器从宿主可达（`docker run --rm --network host $CURL_IMAGE -s http://$FA_IP:4000` 与 `... http://$FB_IP:4000` 均返回 whoami 回显），且 reconciler 能用这些行生成/删除对应 Traefik 路由（§3.5）。

#### 2.2.4 测试数据清理约定（硬规则）

- **一次性容器/网络**：一律 `--rm` + `docker rm -f`/`docker network rm`，名字带 `-test`/`-$RANDOM` 前缀，**绝不**与生产栈命名（`station-db`、`fde-<name>`、`backend`）冲突。
- **临时 DB**：用完 `docker rm -f`（`--rm` 已保证），**不落宿主卷**（不挂 `/docker/station-db`），数据随容器消失。
- **宿主 bind mount**：集成测试若需物化，写入 `$(mktemp -d)` 临时目录注入（§2.1），**不写 `/srv/erix/users`**；测试结束 `rm -rf`。
- **失败兜底**：测试脚本用 `trap '... cleanup ...' EXIT` 保证断言失败也清理临时容器/网络/目录；CI/本地留有 `docker ps -a` 断言「无 `station-test-*` 残留」。
- **清理断言**：集成测试最后一条断言 = 残留检查（`docker ps -a --filter name=station-test-` 为空、`docker network ls --filter name=station-test-net-` 为空）。

#### 2.2.5 预飞 `present` 的语义边界（#575）

集成预飞里的 `observeHostPath()` / `waitForHostFile()`（`portal/integration/lib/e2e-preflight.mjs`）会把一个宿主路径归成
`present` / `missing` / `unreadable`（表里没有的探测错误走 `unknown` 出口，不在本节话题里）。`present` 这句话的射程必须写死，不然后人拿它当「一切就绪」用：

- **`present` 只承诺两件事**：当前宿主用户能**穿越**路径上每一段祖先目录（逐段 `X_OK`），并能**读到**这个
  **已知文件名**（叶子 `R_OK`）。判定只看这两样，别的一律没说。
- **它不承诺「可枚举」**：祖先只要 `X_OK`、不要 `R_OK`。「列不出目录」与「读不到已知路径」是两个不同的事实；
  拿 `readdir` 能不能跑当预飞依据，就是把一条本来正常的链路误报成阻塞。
- **它也不承诺「可写」**：预飞从不探 `W_OK`。写不写得进去是另一回事，而预飞的观察者与真正的写入者往往不是同一个身份。

**为什么祖先不含 `R_OK`（不含可枚举）**：bind 源目录允许就是 `0o111` 这一形（只给穿越、不给枚举），而预飞 ancestor
掩码历史上被写成「`R_OK` 也要」，于是这种源被误判成「读不到」——集成测试在 12–53ms 内报一句「权限阻塞」的**假红**
（不是真阻塞：同一个已知路径当时照样读得到）。放松掩码（祖先只要求 `X_OK`、`R_OK` 只对叶子必要）的是 PR #567。
⚠ 「顺手加严回去」看起来更像防御，实际是把那发假红装回仓库：钉住它的用例是
`test/integration-e2e-preflight.test.js` 的 `#575① A1`（祖先 `0o111`）/ `A2`（祖先 `0o311`），两格都带真 `chmod` 夹具与
`fsImpl` 注入孪生（root 机上真 `chmod` 那半格不可达时由孪生承担，跳不跳由实测决定，口径同 §2.2 里 #570 的写法）。

**宿主全绿 ≠ 容器写得进**：预飞是**宿主用户**视角的观测，而容器侧 materializer 用的是**另一套 UID/GID**（容器内用户
与宿主用户不同号；实测同一目录里会出现「目录属主是容器用户、文件属主是 root」这种混合现场）⇒ 宿主侧 `present`
全绿不能推出「容器里那个用户写得进那个目录」。这一条不许靠推理，要有真机判据：
`portal/integration/fde-userspace-write.mjs`（以 `docker exec --user <容器内真 uid:gid>` 往该用户自己目录写探针、
同 uid 回读比对，再拿一个**不属于该目录属主的 uid** 走反向腿确认「写不进去时真的会失败」），测试面
`test/integration-fde-userspace-write.test.js`（先实测 docker/容器在不在，再决定跑还是跳，不许拿注入版冒充真机版）。

#### 2.2.6 隔离 e2e 的 phase 子测试粒度（#227.4）

五支隔离 wp 套件（`wp2a/wp3a/wp3b/wp5/wp6-llm-e2e.mjs`）原本是「每支顶层只有 1 个 `test()`」的巨型单
体：红了 TAP 永远报 `# tests 1`，定位不到是哪个阶段炸的。现约定：把单体 `test()` 体内的**阶段块**包成
`t.test('phase: <阶段名>', async (t2) => { … })` 子测试，**每支至少 3 个**，按脚本里现有的分节注释
（如 build / up+迁移 / 断言组）自然划。效果：TAP 报 `# tests N`（N = 1 顶层 + 各 phase），红了能直接
对应到阶段名。

- **粒度是为定位服务的，不判语义**：断言内容与顺序、`safe()`/`teardown()` 语义、隔离 env 派生、共享 dev 栈红线
  均**不变**；只改「形状」（多包一层子测试），不改判据。
- **收尾 / teardown 必须留在最外层**（`t.after`）：子测试会因前面阶段失败而不跑，把收尾包进子测试就会漏清。
- **含外层 `t.skip()` 的阶段块不要包**：外层 `t.skip()` 跳整支、子测试里的 skip 只跳该子测试，包进去会改行为；
  这种阶段原样留外层。
- **跨阶段共享变量留外层作用域**（cookies / run id / 路径 / 容器名 / binding 等）：搬进子测试会让后续阶段拿不到
  ⇒ 行为变；需要时把 `const` 提到外层 `let` 再在阶段里赋值。
- **fail-fast 守卫**（对齐 wp2a 既有 `step` 口径）：外层 `let fatal = null`，每段首行 `if (fatal) { t2.skip(…); return; }`，
  体用 `try/catch` 存首个失败再 `throw`；首个阶段失败后后续阶段**整段 skip**（不在坏前置上继续跑）。末尾 `if (fatal)
  throw fatal` 把失败重抛给原 `catch`（有日志 dump 的支靠它保原行为）。
- **结构闸（只判形状，不判语义）**：`portal/integration/isolation-negative.mjs` 读五支源码，断言
  `t.test(` + `phase:` 的**出现次数 ≥3**（先丢掉以 `//`、`*`、`/*` 开头的整行；模板串与跨行调用都算数），
  顶层测试计数**恰为 1**，覆盖 `test`/`it`（实测 `it === test`）× 裸调用 / `.only|skip|todo(` /
  `['only'|'skip'|'todo'](` 六种写法（R3 补计算属性、R4 补 `it` 与 `todo`；封顶在此，再往后的
  注册形态按「记录在案」处理，不再扩闸）。**本闸故意只做文本形状**：它保证「有人把阶段并回一坨巨型 `test()` 会
  被抓」，不保证 AST 级严谨（行内注释、不按 `*` 排版的块注释、模板串里的代码样文本都可能误计）；
  升到解析级要引 JS parser 依赖，为一条形状闸不值 —— 谁改谁在 #227 说清理由。
- **这条闸由 `npm test` 跑到**（#227.4 现验：此前 `package.json` 与 CI 都**没引用** `isolation-negative.mjs`，
  它只在文档里被提过 ⇒ 等于没闸）。现链：`node --test && check-integration-syntax && isolation-negative --strict`。
- **改形状不代替真跑**：结构闸过 ≠ 真跑过；改动后至少真跑一支，把 TAP 里的 `phase:` 名与 `# tests N` 原样留证。


---

## 3. 必测清单（按契约逐项对应文档章节）

> 每条给出：**契约依据（文档章节）→ 测试动作 → 命令 → 期望输出 → 判定标准**。网络隔离与认证用例为**安全回归**（必须真机，见 §4.2）。

### 3.1 网络隔离（守不变式 1/2；契约 = topology §5.1/§6.1/§7 + env §5.3）

**契约依据**：topology §6.1「分层防火墙模型」+「验收矩阵」、§7「连通矩阵」、§5.1「来源规则派生（唯一口径）」；env §5.3 的规则语义同源。验收矩阵（topology §6.1）共 6 行，必须逐行对应，**不得漏测**：

> 下列命令复用 §2.2.3 的变量（`$FA_NET`/`$FA_GW`/`$FA_IP`/`$FB_IP`/`$CURL_IMAGE`/`$ALPINE_IMAGE`），先执行 §2.2.3 完成镜像 pull + 网络/假容器/seed；换其它 FDE 网络时改 §2.2.3 的 `FA_SUBNET`/`FB_SUBNET` 即可。

| # | 用例（对应 topology §6.1 验收矩阵） | 命令（本机可跑形式） | 期望输出 | 判定标准 |
|---|---|---|---|---|
| N1 | FDE → 宿主 `:443`（Traefik）通 | 从 FDE 网络内发起：`docker run --rm --network $FA_NET $CURL_IMAGE -sk -m 5 https://$FA_GW:443/` | TLS 握手成功（自签时 `-k`），Traefik 响应（404/路由响应均可，关键在**连接建立**） | 通（exit 0 或收到 HTTP 响应） |
| N2 | FDE → 宿主 `:8080`/`:4000`（portal / LLM 数据面回环）拒 | `docker run --rm --network $FA_NET $CURL_IMAGE -s -m 3 http://$FA_GW:8080/` | 连接超时/拒绝（无 HTTP 响应） | 拒（curl 非 0，`Connection refused` 或超时） |
| N3 | FDE → 宿主 publish `gitea:3000`/`mssql:1433`/`portainer:9000` 拒 | `docker run --rm --network $FA_NET $CURL_IMAGE -s -m 3 http://$FA_GW:3000/`（1433/9000 同法） | 超时/拒绝 | **三端口全拒**（任何一端口可达 = 防火墙规则未生效，阻断） |
| N4 | FDE A → FDE B 任意端口拒（跨 bridge 直连；**P2 多 FDE 验收**） | `docker run --rm --network $FA_NET $CURL_IMAGE -s -m 3 http://$FB_IP:4000/` | 超时/被拦（DOCKER-ISOLATION） | 拒（对应 topology §7「FDE A → FDE B 禁止」） |
| N5 | FDE → 互联网 HTTPS 按出口策略 | 目标环境实测（本机开发机出口策略未实施 → 本机不测，见 §5） | 按安全团队策略（issue #3） | 目标环境实测 |
| N6 | FDE → DNS 通（netns `127.0.0.11`） | `docker run --rm --network $FA_NET $ALPINE_IMAGE nslookup github.com 127.0.0.11` 或 `getent hosts` | 解析成功 | 通（默认内嵌 DNS） |

> 关键实现约束（写入断言，不只手工验证）：
> - **N3 必须覆盖三个宿主服务**（`gitea:3000`/`mssql:1433`/`portainer:9000`）——这是 topology §6.1「所有方案共同缺口」的实测反例，漏一个即假通过。
> - **来源规则派生唯一口径**（topology §5.1）：断言「放行/拒绝规则来自 `fde_networks` 中 `state ∈ {allocated,active}` 的**精确 `subnet`**（`/29`/`/28`），而非 `/16` 聚合池」。测试：`fde_networks` 里只有 `10.200.1.0/29` 时，`10.200.1.8`（同 /16 不同 /29）访问 internal API 应被 `ipAllowList` 拒（Traefik 403）。
> - **N2 的 `:8080` 是「回环 publish」**：portal 只 publish `127.0.0.1:8080`，FDE 经网关 IP 访问的是宿主非回环地址，本就不应命中 publish；防火墙兜底 DROP 兜住残余路径。二者叠加才成立（topology §6.1 分层）。
> - **防火墙 fail-closed**（deploy §4.4 ④）：规则缺失/校验失败时追加兜底 DROP（`10.200.0.0/16`、`10.201.0.0/16` 收紧到宿主本地端口与 DNAT，443 除外），断言「清空 `STATION-INPUT`/`STATION-DOCKER-USER` 后 N2/N3 仍拒」。

**假容器 / 假网络准备**（§2.2.3 复用）：N1–N3/N6 需一条 `/29` + 一个 whoami 假容器；**N4 需两条 `/29` + 两个 whoami**（P2 多 FDE 验收，§2.2.3 已一并创建 `-a`/`-b`）；N3 的宿主服务在本机开发机真实存在（§1.3），但**目标环境实测**仍需按 topology §6.1 在目标机重跑。

### 3.2 认证与边缘授权（守不变式 2；契约 = portal §2.5/§2.7/§2.8 + topology §5.2）

> ⚠️ **P1 范围**：预览路由（`*.fde.<base>` forwardAuth + preview ticket/cookie）归 **P2**（deploy §7.2「P1 完全不部署预览路由」）。因此 §3.2 的预览 ticket 用例为 **P2 验收**；P1 的认证验收只含「portal 自身 session cookie」+「internal API token」+「forwardAuth 不泄露 cookie 的结构性断言（若 P1 写了 fde-auth 中间件但无预览路由，则以『未部署预览路由 = fail-closed』为 P1 断言）」。

**A. portal session cookie（P1）**

| 用例 | 命令 | 期望 | 判定 |
|---|---|---|---|
| A1 未认证访问门户 API → 401 | `curl -s -o /dev/null -w '%{http_code}' https://station.<base>/api/me`（或 dev `http://station.localhost:8090/api/me`） | `401` + `{"error":{"code":"unauthorized"}}` | HTTP 401，code=`unauthorized` |
| A2 session cookie host-only（无 `Domain`，`__Host-` 前缀） | 登录后检查 `Set-Cookie`：`curl -sv -X POST .../login/totp ... 2>&1 | grep -i set-cookie` | 生产 `__Host-fde_session=...; Secure; HttpOnly; SameSite=Lax; Path=/`，**无 `Domain=`**；`HttpOnly` 防 XSS | cookie 属性逐项匹配（portal §2.5） |
| A3 预览域收不到 portal cookie | 断言 `Set-Cookie` 无 `Domain`（A2 即覆盖）；对 `*.fde.<base>` 的请求不带 `__Host-fde_session` | 浏览器请求预览域时 `Cookie` 头不含 `__Host-fde_session` | 抓包/playwright network 断言（P2） |

**B. forwardAuth / preview ticket（P2 验收；契约 = portal §2.7/§2.8）**

> 每条都要能回答「返回什么码」+「**不泄露 portal session cookie**」。用 whoami 假容器当上游（回显请求头），断言上游**收不到**任何 cookie。

| 用例 | 动作 | 期望返回码 + code | 判定 |
|---|---|---|---|
| B1 未认证访问任意 `*.fde.<base>` | `curl -s -o /dev/null -w '%{http_code}' https://alice-p-4000.fde.<base>/` | `403`（`preview_ticket_required`；无 ticket 无预览 cookie）| 403，且**响应/上游不含 `__Host-fde_session`** |
| B2 hostname 无对应 allocation | 访问 `https://nope-p-4000.fde.<base>/` | `404`（`not_found`） | 404（「路由表里没有 = 不可达」；dev 实机下为带 #57 可操作提示的正文） |
| B3 ticket 过期 / 不存在 / 格式非法 | `?preview_ticket=<过期/假>` | `401`（`preview_ticket_expired`/`preview_ticket_invalid`） | 401 |
| B4 ticket 已用（重放） | 同一 ticket 第二次 | `403`（`preview_ticket_used`） | 403，重放防护 |
| B5 ticket 已撤销 | `revoked_at` 置位后再用 | `403`（`preview_ticket_revoked`） | 403 |
| B6 ticket allocation 不匹配 | 用 A 的 ticket 访问 B 的 hostname | `403`（`preview_ticket_mismatch`） | 403 |
| B7 allocation 已释放 | 释放 allocation 后访问 | `403`（`allocation_released`，portal §2.7 第 2 步） | 403 |
| B7b 同名 released 历史行遮蔽活行（#275） | 管理台把预览块搬出去再**搬回曾用号段**（如 `22000→22030→22000`，造成同 hostname 的活行 + released 行共存），再点「Open preview」 | **放行**（无凭证时 `403 preview_ticket_required`；带票则 `302`/`200`）——**不是** `allocation_released` | 签票仍 201；审计 `grant_kind` 不为 `NULL`（ticket 分支真的走到了）；`SELECT state,count(*) FROM port_allocations WHERE hostname='<预览 host>' GROUP BY 1` 能同时看到活行与 released 行 |
| B8 forwardAuth 故障 → deny-all | 停 portal（或 forwardAuth 地址改到不可达）后访问预览 | Traefik **拒**（典型 503），**请求不到达上游** | 上游 whoami 无访问记录（access log 不增加）+ 客户端非 200-from-upstream |
| B9 不泄露 portal session cookie（贯穿 B1–B8） | 检查预览响应与上游 | 预览链路**任何环节**不出现 `__Host-fde_session`；上游 dev server 永不接收 portal cookie | portal §2.7「forwardAuth 一律忽略 portal session cookie」 |

**C. internal API token（P1；契约 = portal §9.1/§9.2 + topology §5.2 链③）**

| 用例 | 命令 | 期望 | 判定 |
|---|---|---|---|
| C1 无 token | `curl -s -o /dev/null -w '%{http_code}' -X POST https://station.<base>/api/internal/claim` | `401`（`token_invalid`） | 401 |
| C2 错 token | `-H 'Authorization: Bearer WRONG'` | `401`（`token_invalid`） | 401 |
| C3 已吊销 token | 用 `token_generation` 旧代次 | `401`（`token_revoked`） | 401 |
| C4 来源不在 `ipAllowList` | 从**非 FDE 精确 subnet**（如宿主外网/其它 bridge，或同 /16 不同 /29 的容器）访问 internal | Traefik `403`（ipAllowList 拦截，**不达 portal**） | 403，且不落 `audit_log`（portal 没收到） |
| C5 伪造/重复 `X-Forwarded-For` 不影响来源判定 | `-H 'X-Forwarded-For: 10.200.1.2'` 从白名单外访问 internal | 仍 403（来源判 remote address，topology §5 公共约定） | 403（XFF 不改变判定） |
| C6 越权 run（token 对，run 不属本 FDE） | 用 alice 的 token 写 bob 的 run | `403`（`run_ownership_mismatch`）或 `404`（不泄露存在性） | 403/404（portal §9.13） |
| C7 session cookie 不能调 internal / token 不能调公开 | 交叉调用 | 两套认证不互通（portal §9） | 分别 401/403 |

### 3.3 文件物化（守不变式 3；契约 = user-space §4/§5/§6/§7/§8）

> 契约依据：user-space §5.1（原子写）、§5.3（manifest 提交点）、§5.5（幂等序列化）、§6.1/§6.2（UID/权限）、§7.3（磁盘满/权限错误）、§8（重建幂等）。测试用**临时目录注入**（§2.1），不碰真实 `/srv/erix/users`。

| 用例 | 动作 | 期望 | 判定 |
|---|---|---|---|
| M1 原子写（半截不可见） | 物化写入过程中（temp 阶段）并发读目标文件 | 读者读到**旧完整文件**或**新完整文件**，绝无半截/空文件（同目录 tmp+rename，user-space §5.1） | 多次并发读，sha256 恒等于旧或新，无中间态 |
| M2 跨文件一致性（manifest 提交点） | 一批物化同时改 `ports.json`+`manifest.json`，读方在两次 rename 之间读 | 读方检测到 sha256 不匹配 → 重读收敛到同一 generation（user-space §5.3） | 最终读到的 `ports.json.generation == manifest.generation` |
| M3 manifest generation 单调 + 内容不变不递增 | 重复物化同一 DB 快照 | generation 不变、文件字节级相同（user-space §5.5/§8.2） | 两次输出 sha256 相等 |
| M4 权限/属主 | 物化后 `stat` | 平台文件 root:root `0644`/`0444`（manifest `0444`）；工作区目录 `erix`(1000) `0770`（user-space §6.2，**无 setgid**；代码传 `2770` 但落盘 `0770`，成因与「为什么不是缺陷」见该节「为什么是 `0770` 而不是 `2770`」，issue #273） | 逐项匹配 |
| M5 容器重建后重物化幂等 | 触发全量重物化（user-space §8.1） | 内容无变化 → 不重写、generation 不变（§8.2） | 文件 mtime 不变 + sha256 不变 |
| M6 磁盘满（ENOSPC） | 对 temp 写入注入 ENOSPC | 不写半截、保留上一版、标记 `failed` + code=`disk_full` + 告警状态落库（user-space §7.3） | 上一版文件完好 + 失败状态可查 |
| M7 权限错误（EACCES/EPERM） | 目录属主改错 / mount 只读 | 立即告警 code=`permission_denied`，低频对账重试，不高频盲重试（user-space §7.3） | 告警状态可查 |
| M8 路径被篡改（symlink） | 把 `.erix` 目录换成 symlink | 拒写 + 告警 `materialize_path_tampered`（user-space §6.3/§7.3） | 不 follow、不写、告警 |
| M9 读方经 manifest（硬规则） | worker/agentd 裸读 vs 校验后读 | 裸读被禁止（user-space §5.4），实现必须「先 manifest → 校验 sha256 → 再用」 | 代码审查断言（无裸读路径） |

> M6/M7/M8 的「告警状态」：告警**通知通道**是 P2+ 延后事项（user-space §7.3），但 `failed` + code 是 materializer 落库事实，P1 即可查。断言「状态落库」，不要求「收到邮件/IM」。

### 3.4 崩溃恢复 / 幂等（守不变式 3；契约 = runner §6/§7/§9 + schema.sql + model §2.8）

> 契约依据：runner §6.4/§6.5（崩溃路径）、§7.3/§7.5/§7.6（事件幂等/spool/run_end）、~~§9.5（revision CAS）~~（随 #640 退役）；schema.sql §5（`run_events.client_event_id` 唯一）、§8（`run_queue` 租约字段）；~~§5（快照表单行，表名见冻结 baseline）~~（已由迁移 `0041` 撤，issue #640 ⇒ 恢复面只剩 `transcript_rounds` + `transcript_recovery_rows`）；model §2.8（方案 B 恢复流程）。

| 用例 | 动作 | 期望 | 判定 |
|---|---|---|---|
| R1 kill agentd | `docker kill fde-alice`（agentd=容器主进程） | Docker `unless-stopped` 拉起；心跳 3 次丢失（45s）→ 租约 90s 到期 → re-claim（`resume:true`）→ ~~从 checkpoint 续跑~~ **从账本续跑**（`transcript_rounds` + 恢复行；快照那条路随 #640 没了）（runner §6.4） | run 未终态前被同 run_id re-claim；`run_queue.attempts` +1；`resume=true` |
| R2 kill worker | 仅 kill worker 进程（agentd 存活） | agentd `release`（`worker_crashed`）→ 立即 re-claim（`attempts++`、`resume:true`）（runner §6.4） | 同上，但 release 由 agentd 发起 |
| R3 容器重启（整容器） | `docker restart fde-alice` | 新 agentd 扫描 spool → 重传未 ack → re-claim 续跑（runner §7.5/§6.4） | spool 不丢（在 HOME bind mount 持久卷）+ 事件不重不漏 |
| R4 重复 batch（同 `client_event_id`） | 重发同一 U3 批次 | `INSERT ... ON CONFLICT (run_id, client_event_id) DO NOTHING`，响应 `stored < 请求条数`、`200`，不产生重复事件（schema.sql §5 + portal §9.4） | `run_events` 中该 `client_event_id` 恰一条 |
| R5 乱序 batch | 乱序重发 attempt N 与 N+1 的批次 | 逐事件幂等去重；`seq` 按到达顺序分配、**单调递增**（#502 起**允许跳号**：stream 档不占号 + 重复投递烧号）；run 内逻辑顺序由 `client_event_id` 的 `(attempt,计数)` 编码（runner §7.3） | 无重复行 + `seq` 单调递增（**不要求连续**） |
| ~~R6 checkpoint 旧 revision 被拒（CAS）~~ | **已退役（#640）**：U8/U9 端点已删 ⇒ 打过去 `404 not_found`（回归断言在 `portal/test/http-runstate.test.js`） | ~~`409 checkpoint_stale`~~ | — |
| R7 lease 过期回收 + `claim_token` fencing | 让租约过期（不续租）→ 另一 agentd re-claim → 旧 agentd 写 | reaper 回收租约；旧 `claim_token` 任何写 → `409 lease_lost` / 心跳 `lease_lost`（runner §4.2/§6.4） | 旧写被拒、不污染 DB |
| R8 spool 写满 | 塞满 spool 配额（每 run 256MB / 每容器 1GB ⚠️）且内存队列也满 | 事件不静默丢，run 显式 `spool_full`（retryable）（runner §7.5 + portal §6.4） | run 失败码 = `spool_full` |
| R9 spool 损坏（撕裂写） | 制造末行不完整 | 扫描截断到最后一个完整换行、丢弃残缺尾行、告警（runner §7.5） | 不崩溃、不重传残缺行、日志告警 |
| R10 `run_end` 唯一产生方 | 跑完一个 run | `run_end` 事件**仅由 portal 在 U2 终态事务合成**（worker 不经 U3 发 run_end，runner §7.6）；该事件 seq 为该 run 最大 | `run_events` 中该 run 恰一条 `type='run_end'`，且来源为 U2 终态事务 |
| R11 终态 barrier | 终态后写 U3/run-state | `409 run_terminal`（portal §9.6/§9.13） | 终态不可再写 |

### 3.5 路由发布（守不变式 2；契约 = topology §5/§8 + schema.sql `route_outbox`/`route_revisions` + model §2.5）

> 契约依据：topology §8「路由发布预算与收敛机制」（debounce/原子替换/失败保留上一版/reload SLO）、§5（每 allocation 一条 router+service）；schema.sql §9（`route_outbox` 状态机 + `route_revisions` head）；model §2.5。

| 用例 | 动作 | 期望 | 判定 |
|---|---|---|---|
| T1 `route_outbox` → Traefik 动态配置端到端 | 写 outbox 行 → reconciler 消费 → 检查 file provider 文件 | 生成 `fde-<name>-<port>` router+service（backend = 容器 IP:port），file provider reload（topology §5/§8） | 配置文件含预期 router/service，且 Traefik 生效（`curl` 经 Traefik 到达假容器） |
| T2 debounce/批量合并 | 200ms 窗口内连续写多条 outbox | 聚合同批 revision 一次生成整份配置，非逐条 reload（topology §8） | reload 次数 < outbox 条数（日志/计数器断言） |
| T3 原子替换 + 失败保留上一版 | 生成到临时文件 → schema 校验 → `mv`；注入校验失败 | 失败时保留上一版文件（不回滚到空/半截）；`attempts < max` 退回 `pending` 退避重试（topology §8 / model §2.5） | 失败后旧配置仍生效 + outbox 行回 `pending` |
| T4 旧 revision 丢弃（latest-wins） | 同 aggregate 晚到旧 revision 行 | `revision < head` 丢弃不发布（schema.sql §9 注释 + model §2.5） | 不产生旧版本路由 |
| T5 过期 tombstone 丢弃 | 同 aggregate 旧 `op='delete'` tombstone 晚到 | 丢弃（latest-wins） | 已 upsert 的活跃路由不被旧 tombstone 误删 |
| T6 孤儿 processing 回收 | 制造 `state='processing' AND lease_until < now()` | reaper 回收 `pending`（attempts+1）（schema.sql §9 注释） | 不锁死、恢复可发布 |
| T7 `active` 触发不重发路由 | forward-auth 放行触发 `allocated→active`（规格 §8.6） | 升级不写 outbox、不重发路由（规格 §8.6「不触发路由重发布」） | 无多余 outbox 行 / 无 reload |

### 3.6 API 契约（internal U1–U12；契约 = portal §9 + runner §4/§5 + schema.sql）

> **本文不重复定义契约**：U1–U12 的请求/响应/错误码以 portal §9.2–§9.13 为唯一事实来源（runner §4.2 同源）。这里只给「契约测试如何接、每端点必测哪些码」。

#### 3.6.1 错误码统一（400 vs 422 结论）

internal 通道与公开端点的 `validation_failed` **统一为 `400`**（portal §9.13 末「✅ 已统一」+ §1.2）。契约测试必须显式断言：

| 断言 | 期望 |
|---|---|
| 载荷非法 → | `400 validation_failed`（**绝不 422**） |
| 越权资源 → | `403 run_ownership_mismatch` 或 `404`（不泄露存在性，portal §1.2/§9.13） |
| token 错/吊销 → | `401 token_invalid` / `401 token_revoked` |
| 租约失配 → | `409 lease_lost` |
| 终态写 → | `409 run_terminal`（幂等命中视成功，portal §9.13） |
| ~~checkpoint 旧 revision → `409 checkpoint_stale`~~ | **已退役（#640）**：`checkpoint_stale` 不再由本站任何路径产出（表与端点都没了）；旧 agentd 打过来是 `404 not_found` |
| 5xx/网络 → | 无限指数退避重试（agentd 侧，portal §9.13/§4.5） |

#### 3.6.2 U1–U12 契约测试矩阵（必测最小集）

> 以 portal §9 各端点「错误」表为准；下表是**每端点至少覆盖的幂等/错误分支**，实现时逐条落成 `node --test` 用例（打真实 HTTP 或 in-process stub，见 §2.1/§2.2）。

| 端点 | 必测幂等/错误分支 |
|---|---|
| U1 claim | `400`（capacity/hold_ms 越界）、`200`/`204`（长轮询）、re-claim 条件（lease 过期/attempts<max/user_id 路由，portal §9.3） |
| U2 state | 合法转换表逐行 + `409 invalid_transition` + 重复终态同载荷 `200`（`idempotent:true`）/不同载荷 `409 run_terminal`（portal §9.6） |
| U3 events | 空批次 `200 {stored:0,seq_first:null,seq_last:null}`、重复批次 `stored<条数`、`400`（超限/非对象 payload/格式非法）、终态 `409 run_terminal`（portal §9.4） |
| U4 heartbeat | 逐 run 续租 `renewed` / `lease_lost`（reason 取值）、吊销经 `401 token_revoked`（非 200 `revoked:true`，审计 #34 F-C）、`stop_run_ids` 兑底（portal §9.5） |
| U5 transcript | 同 round 同 body `200 {inserted:false}` / 不同 body `409 round_conflict` / 不同 dedupKey `409 round_conflict`（portal §9.7） |
| U6/U7 load/recall | 分页 `next_cursor`（U6 run 作用域 = round 号；S1 session 作用域 = 不透明串 `<round>:<append_seq>`，portal §9.8b）、U7 `501 not_implemented` 降级（P1 可 501，portal §9.7）。⚠ 旧文列的 `400 response_too_large` **不存在**（`grep -rn response_too_large portal/src` 零命中；读侧无体积闸，见 portal §9.7 更正） |
| ~~U8/U9 checkpoint~~ | **已退役（#640）**：四个 `/checkpoint*` 端点带有效内部认证打过去必须 `404 not_found`（**不是 500/405**），判据在 `portal/test/http-runstate.test.js`；表由迁移 `0041` 撤，真库用例在 `portal/test/migrate-fresh-db.test.js` |
| U10/U11 approvals | 重复创建返回原单 `200`、`409 approval_expired` 迟到决定、U11 轮询（portal §9.10） |
| U12 release | `requeued`/`failed_max_attempts`/`cancelled` 三分支 + 重复 release 幂等 + `409 lease_lost`（portal §9.11） |

#### 3.6.3 与 `erix-agent` 的 `contract-tests` 接入方式

> 契约锚点：runner §1.3「契约测试 | `erix-agent/contract-tests` | `package.json:23-27` exports；`test/contract/index.js` 导出 `transcriptStoreContract` / `modelConfigProviderContract`」。**该包只导出 `.` / `./tools` / `./contract-tests`**，深路径导入会被 `ERR_PACKAGE_PATH_NOT_EXPORTED` 拒绝。

接入步骤（**本文此前的「当前 `erix-agent` 尚未安装」已过期**，261128 现验：根 `package.json` 与 `runner/package.json` 均 pin `erix-agent` `0.34.0`（同日升号 #895，本文写作时是 0.33.0），且已有三个契约套件在跑 ⇒ §5 表第 4 行同步更正；下面的命令保留为「升级后重验导出面」的可复现配方）：

```bash
# 1) 安装并 pin（**版本 pin 以 `package.json` / `runner/package.json` 的 `erix-agent` 字段现读为准**，本文不写死版本号；规格 §14/§13.2）
ERIX_AGENT_VERSION="$(node -p "require('./package.json').dependencies['erix-agent']")"
npm install "erix-agent@$ERIX_AGENT_VERSION"

# 2) 验证导出面（只允许这三个入口）
node --input-type=module -e \
  "import('erix-agent/contract-tests').then(m => { console.log(Object.keys(m).sort().join(',')); })"
# 期望输出包含：transcriptStoreContract,modelConfigProviderContract（261128 现读 **0.34.0**：该子路径共导出 12 个契约，两个名字都在内 ⇒ 期望成立；0.33.0 同测亦为 12 个、名单一字未变；`erix-agent/tools/jail` 仍报 `ERR_PACKAGE_PATH_NOT_EXPORTED`）

# 3) 深路径导入必须被拒（负向断言）
node --input-type=module -e \
  "import('erix-agent/tools/jail').then(() => process.exit(1), e => { console.log(e.code); process.exit(e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' ? 0 : 1); })"
# 期望输出：ERR_PACKAGE_PATH_NOT_EXPORTED（退出码 0）
```

接入落点（**逐条标「已接入 / 未接入」，判据是仓内现读的导入点，不是本文的意愿**）：

- **store adapter 契约测试**（✅ **已接入**：`runner/test/store-contract.test.js`、`portal/test/transcript-store.test.js` 均 `import { transcriptStoreContract } from 'erix-agent/contract-tests'`）：用 `transcriptStoreContract` 跑**本平台的 HTTP store adapter**（实现 `TranscriptStore` 现役方法，映射到 portal internal U5–U7 与 run-state 端点；**U8/U9（run snapshot）已随 #640 退役**，runner §9.1）。跑法：起 in-process stub 实现这些端点（§2.1 fake），adapter 指向 stub，contract 测试逐方法断言。**这验证的是「我们的 adapter 满足上游 store 接口语义」，不是验证 portal 业务逻辑**。
- **config provider 契约测试**（❌ **未接入 ⇒ 真缺口**：`grep -rnw modelConfigProviderContract` 在 `portal/`、`runner/`、`test/` 的全部 `*.js`/`*.mjs`/`*.ts`/`*.vue` 里 **0 命中**，只在本文与 [`design/runner-integration.md`](design/runner-integration.md) §1.3 的表里被点名（文档里的条数会随本文自身改动而变，别抄数字，判据就是上面那条 `grep -rnw`）⇒ 那些位置写的是**期望**而非现状；⚠ 引擎侧**确有**该导出，261128 现读 0.34.0 的 `erix-agent/contract-tests` 导出面含 `modelConfigProviderContract`（该子路径 12 个契约，0.33.0→0.34.0 名单一字未变） ⇒ 缺的是**本站没有跑它**，不是上游没有）。要补的内容：用 `modelConfigProviderContract` 跑**本平台物化的 `config.json`**（顶层键 `slots` + 占位 key + `endpoint=https://llm.<base>/v1` + `default/audit/fold` 三 slot，user-space §4.3.2）经 `createJsonFileModelConfigProvider` 解析的结果——断言三个 slot 可解析、占位 key 可读（真实 key 由 Traefik 注入，容器内零凭据，runner §11.1）。本站**已在用**那个 provider（`runner/worker.js` 导 `createJsonFileModelConfigProvider`），只是没跑上游契约套件 ⇒ 缺口是「装配没被上游语义钉住」，不是「功能没做」。
- **其它已接入的套件**（本文此前未登记）：`runner/test/file-tools-contract.test.js` 跑 `fileToolsContract`（issue #228）、`runner/test/tool-result-envelope-contract.test.js` 跑 `toolResultEnvelopeContract` ⇒ 判据是这两个文件的 `import ... from 'erix-agent/contract-tests'`。反面一例：`engineApiContract` 已不再被本站接入（`portal/src/display-projection.js` 之后，见 `portal/test/engine-upgrade-299.test.js` 的注记）。
- **CI 接入**：规格 §13.2-6「`erix-agent/contract-tests` 应接入 CI（长期运行的宿主必需）」——落点为 `npm test` 的一个子集（`contract-tests` 目录），随全绿门槛执行。✅ 已成立：上面点名的三个套件都在 `node --test` 的根发现面内（`runner/test/*.js` 与 `portal/test/*.js`），随 `npm test` 跑（`ci.yml` 步骤 ②）。

### 3.7 浏览器验证流程（playwright MCP → 截图 → vision MCP；守不变式 2，P1 验收主链路）

> 全局 §2.2/§2.3：Playwright MCP 截图 → vision MCP 读图确认。工具名带 `playwright_` / `vision_` 前缀；截图落盘 `/docker/playwright-mcp/`（默认实例，宿主路径）。SSE `Last-Event-ID` 断线续传的验收步骤见 §3.7.2。

#### 3.7.1 标准浏览器验证三步

```text
① navigate：playwright_browser_navigate { url: "http://station.localhost:8090"（dev）或 https://station.<base> }
② snapshot/交互：browser_snapshot 确认元素 → browser_click/browser_type/browser_fill_form 走流程
③ 截图 + 读图：browser_take_screenshot { filename: "p1-login.png" }
   → vision_playwright_screenshot { path: "/home/node/.playwright-mcp/p1-login.png", question: "页面是否显示登录表单？" }
   （或直接读宿主路径 /docker/playwright-mcp/p1-login.png：vision_analyze_image）
```

判定标准：vision 返回确认「预期 UI 元素/文案/状态出现」；console 无致命错误（`browser_console_messages` 过滤 `error`）；关键请求成功（`browser_network_requests` 过滤 5xx）。

**P1 验收主链路（对应规格 §15 P1 行）**，每步一个截图 + 一个 vision 确认：

| 步骤 | 断言（vision 读图确认） |
|---|---|
| 登录（本地账号 + TOTP） | 登录表单 → 两步 → 进入项目列表 |
| 建项目 | 表单 → 项目卡片出现（含分配的端口/URL，取自 `PortAllocation.url`，前端不拼接） |
| 对话 | 发送消息 → SSE 逐字/工具卡片动画（`assistant_delta` → `tool_use`/`tool_result` 卡片） |
| 停止 | stop 后 run 收敛 `termination.reason="aborted"`，UI 显示已停止 |

#### 3.7.2 SSE `Last-Event-ID` 断线续传验收步骤

> 契约：portal §5.2（`id` 字段恒等于 `seq`；重连带 `Last-Event-ID` 补发大于该 seq 的事件；无 `Last-Event-ID` 首连不补发）。分两层验收：

**API 层（curl，快、可脚本化）**：

> cookie 名称随 `COOKIE_PROFILE`（env §10 / portal §2.5）切换：`prod` → `__Host-fde_session`（`Secure`），`dev-http` → `fde_session_dev`（`Secure=false`）。下列命令以 `prod` 为例，开发期 http 联调换成 `fde_session_dev` 并把协议改 http。

```bash
# 1) 开 SSE，记录事件 seq（用 curl -N 抓前几条）
curl -sN -H 'Cookie: __Host-fde_session=<token>' \
  'https://station.<base>/api/sessions/<sid>/events' | head -5
# 期望：data 行含 seq 递增、id: <seq>

# 2) 断线后带 Last-Event-ID 重连，验证补发
curl -sN -H 'Last-Event-ID: 128' -H 'Cookie: ...' \
  'https://station.<base>/api/sessions/<sid>/events'
# 期望：先补发 seq>128 的全部历史事件，再切实时流（portal §5.2 第 2 步）

# 3) 边界：Last-Event-ID > last_seq → 404；小于归档保留 → 410 replay_unavailable（当前不触发，见 portal §5.2 注）
curl -s -o /dev/null -w '%{http_code}' -H 'Last-Event-ID: 999999999' .../events
# 期望：404
```

**浏览器层（playwright + vision，模拟 EventSource 自动重连）**：

```text
① playwright 打开对话页，用 browser_evaluate 创建一个 EventSource('/api/sessions/<sid>/events')，
   收集收到的 seq 到 window.__seqs
② 用 browser_evaluate 断开 EventSource（close()），等 1s 后重建（EventSource 自动带 Last-Event-ID）
③ browser_evaluate 返回 window.__seqs，断言：无重复、**重建后不丢已确认的 seq**（重连后收到的 seq
   均 > 断开前的最大值）。⚠ **不得断言「无跳号 / seq 连续」**——#502 起跳号合法（stream 档不占号 +
   重复投递烧号），拿连续当判据就是一条假红（口径见 `docs/data/model.md` §1.12 与 portal.md §5.1）。
④ 截图 + vision 确认「对话气泡完整、无缺段」
```

判定：`seq` **单调递增且 `UNIQUE(session_id, seq)` 兜底**（**不要求无空洞**，跳号不是丢事件）、补发不漏
（重连后从断点之后继续，且不漏已落库的事件）、无重复。**客户端不得拿跳号当重连触发条件**（portal.md §5.1
的 #25 裁决；#502 之后更是硬事实：否则每次含流式输出的 run 都会误判为丢事件→重连风暴）。

---

### 3.8 容器进程模型 smoke test（守不变式 1；契约 = deploy §6.2 + runner §2.4/§11.3）

> 对应 B7（agentd 跨 UID 杀 worker 需 `CAP_KILL`）与 B12（单一 init，不双重 init）。真机栈（起一个 FDE 容器）后跑；本机可用假 FDE 镜像（含 `station-agentd` 二进制）先验。

| 用例 | 命令（真机 FDE 容器 `fde-alice`） | 期望 | 判定 |
|---|---|---|---|
| S1 单一 init | `docker inspect fde-alice --format '{{.HostConfig.Init}} {{.Path}}'` | `Init=true` 且 `Path` 为 `station-agentd`（**非** `tini`） | 无双重 init（deploy §6.2/§1） |
| S2 僵尸回收 | 容器内起一个后台进程并退出后：`docker exec fde-alice ps -ef` | 无 `<defunct>` / `Z` 状态残留 | tini reap（deploy §6.2 note） |
| S3 跨 UID kill（B7） | 领一个 run，agentd（UID 1001）在 stop/lease_lost 时对 worker（UID 1002）发 `SIGTERM`→`SIGKILL`；`docker exec fde-alice ps -o uid,pid,cmd` 确认 worker 已退出 | worker 进程被终止、退出码合理、无 `EPERM` 日志 | agentd 持 `CAP_KILL` + `PR_SET_KEEPCAPS` 生效（deploy §6.2 note；失败即 `EPERM` 需改同 UID/supervisor 模型） |

### 3.9 P1 对话验收的 LLM mock 网关（deploy §7.3）

> 集成对话通过 LiteLLM 原生 `mock_response` 验证真实产品链路，不访问真实上游 LLM。

| 用例 | 动作 | 期望 | 判定 |
|---|---|---|---|
| L1 请求发出 | 经管理台 API 建 LiteLLM credential/mock model 并绑定 FDE；worker 经 Traefik 发 `/v1/chat/completions` | LiteLLM 原生 mock response 回到 assistant 消息，run `finished` | 请求经过真实路由与 key 注入链 |
| L2 模型白名单 | 使用 FDE virtual key 请求已选模型、未选模型及 `/v1/models` | 已选模型 200；未选模型 403；列表仅含允许模型 | WP6 e2e |
| L3 零真实凭据 | 检查 runner 配置、容器环境与 LiteLLM 测试 credential | FDE 不持有真实上游凭据；测试 credential 不含真实 key | deploy §7.3 红线 |

---

## 4. 验收判定与门禁

### 4.1 「P1 交付完成」的条件

P1 交付完成 = 同时满足：

1. **语法/单测全绿**：`node --check` 0 错误 + `npm test` 全绿（§1.2.1/§1.2.2）。
2. **临时栈集成通过**：§2.2 的 `psql -f schema.sql` 空库可执行 + 集成测试（DB 约束/路由/物化/租约 CAS）通过，且临时资源清理断言通过（§2.2.4）。
3. **P1 真机主链路走通**：规格 §15 P1 行「登录→建项目→对话→工具卡片→停止」用 playwright + vision 走通（§3.7.1），截图可读、无致命 console 错误。
4. **P1 范围安全回归通过**：§3.1 中本机可跑的 N1–N3/N6 + §3.2 C（internal token）+ §3.4 R4/R7/R10/R11 真机通过（R6 已随 #640 退役 ⇒ 不再是待过项，判据见 §3.4 该行；§4.2 判「必须真机」的项；N4 归 P2）。
5. **契约测试接入**：§3.6.3 的 `erix-agent/contract-tests` 跑通（store adapter ✅ 已接入；config provider ❌ **未接入 ⇒ 本条今天只满足一半**，判据与要补的内容见 §3.6.3 的「接入落点」），深路径导入被拒的负向断言通过（✅ 现验可复现：`node --input-type=module -e "import('erix-agent/tools/jail').then(()=>process.exit(1),e=>console.log(e.code))"` ⇒ `ERR_PACKAGE_PATH_NOT_EXPORTED`）。

> ⚠️ **P1 是否含预览/真实 LLM（待决策者确认）**：按 deploy §7.2 已定 **P1 不含**预览 iframe、多 FDE、**真实 LLM 网关**（归 P2/P3）；**P1 对话验收走无真实凭据的 mock 网关（deploy §7.3 + §3.9）**。因此：
> - **若按「P1 不含预览/真实 LLM」**（当前文档定稿）：§3.2 B（preview ticket）、§3.1 N4 的「多 FDE」完整版、真实 LLM 注入（topology §4-L7）**不属于 P1 验收**，归 P2/P3；P1 只须保证「未部署预览路由 = fail-closed」（`*.fde.<base>` 无路由 → 404/不可达）这一条，对话链路用 §3.9 的 mock 断言。
> - **若决策者改判「P1 含预览」**：把 §3.2 B 与 §3.5 T1（预览路由端到端）提入 P1 验收，并要求 preview ticket TTL（60s ⚠️）、预览会话（服务端 `expires_at`）TTL（15min ⚠️）先拍板（portal §2.8 ⚠️）。**若「P1 含真实 LLM」**：把 topology §4-L7 的真实 LLM 注入验收（A 子网拿 alice key / B 子网拿 bob key / 伪造 Authorization 被覆盖 / 无匹配来源 404，topology §10 证据 8）提入 P1，且需真实 LLM 网关（LiteLLM）——这会引入「真实 LLM 配额」依赖（§5），须决策者明确接受。

### 4.2 哪些测试必须真机跑（不能只单测）

| 类别 | 必须真机的原因 | 落点 |
|---|---|---|
| §3.1 网络隔离（N1–N3/N6） | 验证 docker 网络/宿主防火墙的真实行为，单测模拟不了 | 本机开发可跑 N1–N3/N6；N4 归 P2；N5 目标环境实测 |
| §3.2 认证（B/C） | Traefik forwardAuth/ipAllowList/XFF 是真实中间件行为 | 真实 Traefik + portal 栈 |
| §3.5 路由发布（T1–T3） | file provider + reload 是 Traefik 真实行为 | 真实 Traefik |
| §3.7 浏览器验证 | 渲染/SSE 断线续传是真实浏览器行为 | Playwright MCP + vision MCP |
| topology §6.1 验收矩阵全表 | 目标环境宿主服务事实（gitea/mssql/portainer） | **目标环境实测，逐项打勾**（topology §6.1） |

**只单测就够的**：纯逻辑（§1.2.2）——seq 分配、幂等键格式、hostname grammar、revision CAS 的 SQL 语义之外的纯函数、manifest 校验、暴露矩阵判定、错误码映射。

### 4.3 失败时的处理（阻断合并 vs 记 issue）

| 失败类型 | 处理 |
|---|---|
| **语法/单测失败** | **阻断合并**（全局 §3.2 硬门槛） |
| **集成测试失败**（DB 约束/CAS/幂等/清理残留） | **阻断合并**（破坏不变式 3） |
| **安全回归失败**（§3.1 N1–N4、§3.2 B/C、§3.5 T1–T3） | **阻断合并**（破坏不变式 1/2，是安全红线） |
| **契约测试失败**（erix-agent contract-tests） | **阻断合并**（store/config 与上游不兼容 = 引擎跑不起来） |
| 已知外部依赖缺失（LLM 配额、目标环境出口策略、DNS-01） | **记 issue + 显式标注「未验收」**，不假通过（§5） |
| `⚠️ 待决策者确认` 参数未拍板（TTL/capacity/spool 配额等） | 按文档当前倾向值验收 + **记 issue 待决策者**，不阻塞合并（参数是倾向值，非正确性缺口） |
| 非关键 UI 瑕疵（vision 读到的小排版问题） | **记 issue**，不阻断（但「主链路走不通」仍阻断） |

---

## 5. 已知不可测 / 暂不测（避免假通过）

| # | 项 | 为什么暂不测 | 处置 |
|---|---|---|---|
| 1 | **真实 LLM 配额/调用**（P3） | 需真实 LLM 网关 + 上游配额；P1 对话走**无真实凭据的 OpenAI-compatible mock/test gateway**（deploy §7.3，容器仍只持占位 key + `endpoint`，无 `LLM_DEV_*` 变量） | P1 用 mock/占位断言「请求发出、错误码映射（`rate_limited`→429、`checkpoint_failed`）正确」（§3.9）；真实配额 P3 验收 |
| 2 | **目标环境网络策略（出口管控）** | 外部依赖（安全团队，issue #3），本机开发机未实施 | N5（FDE→互联网）目标环境实测；「改 endpoint 无效」（P3 验收）依赖安全团队策略，未实施时降级为审计+告警（规格 §11.4） |
| 3 | **LLM 注入真实虚拟 key 覆盖伪造头**（topology §4-L7/§10 证据 8） | P3 才部署 `llm-gateway` + LLM 注入路由（deploy §7.2） | 归 P3 验收；P1 不测（不假通过） |
| 4 | **config provider 契约未跑**（`modelConfigProviderContract` 本站 0 个使用者） | 引擎侧**有**该导出（261128 现读 0.34.0 的 `erix-agent/contract-tests` 导出面含它；0.33.0 同含），但本站没有任何测试用它 ⇒ 本文此前写的「`erix-agent` 依赖未安装」已过期（根与 `runner/package.json` 均 pin `0.33.0`，`transcriptStoreContract` / `fileToolsContract` / `toolResultEnvelopeContract` 三个套件已在 `npm test` 面里跑） | 显式标**未验收**：补上「跑物化 `config.json` 的 config provider 契约」后才能转「已测」（落点与判据 ⇒ §3.6.3）；不拿「其它套件已绿」冒充这条绿 |
| 5 | **预览 ticket / 会话 grant 的服务端 TTL 实测**（60s/15min ⚠️） | 参数待决策者确认（portal §2.8） | 拍板后按值测；未拍板前只测「过期即拒」的方向性断言，不测具体秒数（PR #998 的真机腿用 60s 压测窗口实测过两个方向：闲置满 TTL → `401 preview_session_expired`；期间每次放行把 `expires_at` 刷成 now+TTL） |
| 6 | **多 FDE 全量隔离**（30 FDE 规模） | P2（deploy §7.2「多 FDE」），P1 单 FDE | P1 只测「单 FDE + 假容器」的拓扑隔离；30 FDE 规模/批量 offboarding 归 P2 |
| 7 | **DNS-01 / 真实证书 / VPN-only / 公网可达**（env §1/§2/§3 🕓 部署期） | 部署期事项，P1 开发不需要 | 开发期用 hosts/localhost 变通 + 自签/http；部署期按 env §9 探测后实测 |
| 8 | **告警通知通道**（邮件/IM） | P2+ 延后（user-space §7.3 / 规格 §14） | 只断言「告警**状态**落库可查」，不测「收到通知」 |

> 原则（写作纪律）：**上述项一律显式标注「未验收/归后续」，绝不写成「通过」**——尤其 §3.1 N5、§5-3（LLM 注入）这类必须目标环境/真网关的用例。

---

## 6. ⚠️ 待决策者确认 + 转派同步点

### 6.1 本文待决策者确认（按文档当前倾向写，未新造数值）

| # | 事项 | 当前倾向（引用） | 影响 |
|---|---|---|---|
| 1 | P1 是否含预览/真实 LLM | 不含预览/真实 LLM；对话验收走 mock 网关（deploy §7.3） | §4.1 分支 |
| 2 | preview ticket TTL / 预览会话（服务端 grant）TTL | 60s / 15min（`expires_at` 闲置滚动；#997 起 cookie 不带 `Max-Age`）（portal §2.8 ⚠️） | §3.2 B、§5-5 |
| 3 | 租约/心跳/事件批量/背压/spool 配额/capacity | 90s/15s/250ms·2KB/10000·4MB/256MB·1GB/4（env §11.1 + runner §15 ⚠️） | §3.4 R7/R8 |
| 4 | materializer outbox 复用 `route_outbox` 还是新增表 | ✅ 已定稿：新增 `materialize_outbox` + `materialize_revisions`（A7，不复用 `route_outbox`，schema.sql §9 / model §1.22） | §3.3 物化测试的 outbox 落点 |
| 5 | argon2id 参数 / 口令长度 / TOTP 强制 | `m=19MiB,t=2,p=1` / ≥12 / 强制（portal §2.9.4 ⚠️） | §3.2 A |

### 6.2 转派同步点（已销账）

| # | 目标文档 | 需同步点 | 状态 |
|---|---|---|---|
| S2 | `data/model.md` §2.2 | `allocated→active` 触发条件定案为「首次 forward-auth 放行」（规格 §8.6；deploy §9.2 S2 已标记） | ✅ 已同步（model.md §2.2 已定稿并注明） |
| S3 | `data/schema.sql` | `schema_migrations` 表（deploy §3.1）+ `users.fde_name` CHECK（规格 §8.5） | ✅ 已同步（schema.sql §10 + §2 CHECK 均已落） |

---

## 7. 交叉引用

| 主题 | 位置 |
|---|---|
| 全局测试/浏览器约定 | [`~/projects/AGENTS.md`](../../../projects/AGENTS.md) §2.2/§2.3/§3.2 |
| 主规格（分期/不变式） | [`fde-platform.md`](design/fde-platform.md) §15 / §8 |
| 网络隔离与验收矩阵 | [`topology.md`](design/topology.md) §5.1/§6.1/§7/§8/§10 |
| 认证与预览 ticket/cookie | [`portal.md`](api/portal.md) §2.5/§2.7/§2.8/§5 |
| internal 端点 U1–U12 | [`portal.md`](api/portal.md) §9；[`runner-integration.md`](design/runner-integration.md) §4 |
| 文件物化契约 | [`user-space.md`](design/user-space.md) §4/§5/§6/§7/§8 |
| 崩溃恢复/幂等（~~/checkpoint~~ 已随 #640 退役） | [`runner-integration.md`](design/runner-integration.md) §6/§7/§9；[`model.md`](data/model.md) §2.8（§1.11/§2.9 是历史口径） |
| 路由发布/reconciler | [`topology.md`](design/topology.md) §5/§8；[`schema.sql`](data/schema.sql) §9；[`model.md`](data/model.md) §2.5 |
| P1 部署范围/防火墙/migration | [`deploy-contract.md`](design/deploy-contract.md) §3/§4.4/§7/§8 |
| 部署变量/运行时参数 | [`env.md`](env.md) §0/§5/§10/§11 |
| 上游契约测试 | [`runner-integration.md`](design/runner-integration.md) §1.3/§16 |
