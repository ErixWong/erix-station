# 测试与验收契约（testing.md）

> 状态：**契约基线（补齐「阻塞 P1 交付的 D5 缺口」）** · **语言：** [English](testing.md) · 简体中文
> 依据：全局约定 [`~/projects/AGENTS.md`](../../../projects/AGENTS.md) §2.2/§2.3/§3.2（下文简称「global §x」）、[`fde-platform.md`](design/fde-platform.md)（总规格，「spec §x」）、[`topology.md`](design/topology.md)（H-B 拓扑的唯一事实来源，「topology §x」）、[`user-space.md`](design/user-space.md)（用户空间物化契约，「user-space §x」）、[`deploy-contract.md`](design/deploy-contract.md)（P1 部署契约，「deploy §x」）、[`runner-integration.md`](design/runner-integration.md)（容器内进程模型，「runner §x」）、[`portal.md`](api/portal.md)（portal API 契约，「portal §x」）、[`schema.sql`](data/schema.sql) + [`model.md`](data/model.md)（数据模型，「schema.sql §x」/「model §x」）、[`env.md`](env.md)（部署参数，「env §x」）。
>
> **本文只定义「测什么、怎么测、什么算通过」的契约，以及可执行的验收计划；不写实现代码。** 每条命令都能在本地机器上执行（Node 22/24、`~/.dotnet`、python venv、直连 docker —— 本地 docker-group 的怪癖在冷层 —— 以及经 `postgres:16` 镜像跑 psql）；没有伪命令。对任何涉及「目标环境事实」的安全回归用例，本文区分「本地开发可跑」与「必须在真实目标环境机器上跑」两层，以避免假通过。
>
> 全局约定（global §3.2）：**语法/编译底线 → 单元测试全绿 → 浏览器验证（Playwright 截图 → vision 读图）**。本地机器没有真实浏览器，因此浏览器验证使用 Playwright MCP（global §2.2）+ vision MCP（global §2.3）。

---

## 0. 三条不变量（验收红线，先读）

最终验收判定看仓库 [`README.md`](../README.md) 里的三条不变量是否成立。任何只验证实现细节、没有守住这三条的测试，都不算通过：

1. **容器是信任边界**：FDE 容器不发布端口、不挂载 `docker.sock`、不持有平台密钥。
2. **Ingress 是唯一路径**：任何「不经过 Traefik 就能到达」的路由都是 bug。
3. **DB 是状态的唯一事实来源**：容器是 cattle，重建后必须能从 DB + volumes 恢复。

每条必测项（§3）都标注它守护哪条不变量。

---

## 1. 测试分层与命令表

### 1.1 分层总览

| 层 | 目标 | 运行位置 | 命令（本地可执行） | 预期耗时 | 判定标准 |
|---|---|---|---|---|---|
| **语法/编译底线** | 每次改动都查，零依赖 | 宿主 Node 22/24 | `node --check <file>`（JS）；`~/.dotnet/dotnet build`（.NET —— 当前项目没有 .NET 代码，仅占位） | <1s/文件 | 退出码 0，无输出 |
| **单元测试** | 纯逻辑：seq 分配、幂等键、hostname 语法、revision CAS、manifest 校验、exposure 矩阵判定 | 宿主，`node --test` | `npm test`（仓库 AGENTS.md §4）；用到 `await using` 的测试加 Node 24：`PATH=~/.local/node24/bin:$PATH npm test` | 秒级 | 全绿（退出码 0），0 failed |
| **卫生门禁（临时目录）** | 本次跑的测试不得在 `/tmp` 下留下新的夹具残留 | 宿主 Node | `npm run check:tmp-hygiene`（跑测试之前先 `node scripts/check-tmp-hygiene.mjs snapshot`） | 秒级 | 退出码 0 = 本次 0 新增；1 = 有新残留（消息点名前缀）或没有基线；2 = 前缀清单为空（门禁失明） |
| **集成测试** | 真实 Postgres + 临时 docker 网络 + 伪造 FDE 容器，验证 DB 约束 / 路由 / 物化 / lease | 宿主 + 一个临时 `postgres:16` 容器 | §2.2 的临时栈命令 | 分钟级 | 每条断言有明确的退出码 / 输出匹配 |
| **端到端（e2e）** | 在真机上走完整「登录 → 建项目 → 对话 → 工具卡片 → 停止」 | 本地 docker compose 平台栈 + Playwright MCP | §1.4 P1 验收清单 + §3.7 浏览器流程 | 数十分钟 | 截图 + vision 读图确认 + 关键断言通过 |
| **安全回归** | 网络隔离 / 认证 / 凭据红线，**必须在真机上** | 目标环境（部分可在本地开发环境跑，见 §3.1） | §3.1/§3.2 的命令 | 分钟级 | 逐项对照 topology §6.1 验收矩阵 |

> **当前仓库现状（前置条件，B8）**：`portal/`、`runner/`、`deploy/` 已落地（含 `package.json`）。§1 里的代码类命令（`npm test`、`node --check <file>`）现在就能跑；本文的命令随实现演进，所以**以仓库现状为准**。
> 单元测试条数会随开发漂移，**不要把它当验收依据** —— 只看退出码和 failed 数。2026-10-08 快照：根 `npm test` **731 项 / 730 通过 / 1 跳过**，`runner/` **126 全绿**，`portal/frontend/` **302 全绿**（+ `vue-tsc`）。

### 1.2 分层命令与判定

#### 1.2.1 语法/编译底线

```bash
# 每个改动的 JS 文件（变量是占位符；实现落地后换成真实路径）
PORTAL_JS="portal/src/foo.js"   # ⚠️ 模板占位：文件还不存在，落地后换成真实改动过的文件
RUNNER_JS="runner/src/bar.js"   # 同上
node --check "$PORTAL_JS"
node --check "$RUNNER_JS"
# 预期：退出码 0，无 stderr/stdout
```

判定标准：`node --check` 对零依赖的 Node ESM 文件只做语法校验；任何语法错误 → 立即修，不带入下一步（全局 §3.2 的底线）。

#### 1.2.2 单元测试

```bash
cd /home/devuser/projects/erix-station
# ✅ 前置条件已满足：portal/ 与 package.json 已落地（条数见 §1.1 注，以实际输出为准）
npm test                                    # 默认用 Node 22
PATH=~/.local/node24/bin:$PATH npm test     # 若测试用到 await using（Node 24）
```

判定标准：`node --test` 全绿。单元测试只测**纯逻辑**，禁止触碰真实 docker/DB/宿主路径（§2.1 隔离约定）。

> **前端门禁也只有一条命令**（#862 返工）：`npm run check:frontend`（根 = `typecheck` → `vitest` → 一次 `vite build --manifest` → 首屏 gzip 预算闸 `check:frontend-budget`；npm 那几步内部已做 `env -u NODE_ENV`）。#1269 起这条门禁还会先带 manifest 构建一次，再把 `WorkbenchView` 静态 import 闭包的 gzip 合计与一个固定预算比对——**超预算非 0 退出、接近预算打 WARN**（判定同样只看退出码，与下一条同规）。
> **判定只看退出码，不要去 grep 汇总行**：[measured] 当「所有用例全绿 + 一个**未捕获异常**」同时发生时，vitest 仍然打印 `Test Files 101 passed / Tests 2154 passed`，
> 但 **rc=1** —— #862 正是这样漏掉的（jsdom 里没有 `scrollIntoView`，在任何测试之外的事件回调里抛出 ⇒ 一个用例都没失败，只有退出码知道）。
> 另一个假因：**`NODE_ENV=production` 会让 `emitted()` 永远为空** ⇒ 假红，所以下游脚本自己把它剥掉（人手工跑时也用 `env -u NODE_ENV`）。

> **与 `npm test` 一起跑的语法腿**：`npm test` 串了 `node scripts/check-integration-syntax.mjs`（单独跑：`npm run check:integration-syntax`）。活栈 e2e 脚本是「脚本里套脚本」（在浏览器里跑的代码写成 `String.raw` 模板，再送进容器）；模板里多出一个反引号就会提前闭合外层模板 —— 但**外层 `node --check` 依然合法**（#804 [measured]：单元测试与 `npm test` 全绿，只有真的跑浏览器腿才炸），所以外层与被嵌的片段都要查；若某文件含 `String.raw` 标记却**抽出 0 段**，或全仓总段数为 0 ⇒ **立即红**（标记被改名/换了引号之后就再没人检查内层脚本；「0 段也算全过」是假绿）。边界写明：抽出的是**未插值**的模板源码（对这条腿而言 `${…}` 是字面文本；要往内层传值用 `cfg`），且内层脚本自己**不许写反引号**；语义是否正确仍只能靠真跑一次浏览器腿来证明（§1.2.3）。**服务端文案的双语覆盖不设计数门禁**（#803 已经历过一次，结论见 `docs/design/principles.md` §3）：进度在 #803 台账里跟踪；已翻过去的部分由单元测试钉住（注册表 `label↔labelEn` 对齐 = `RS-64`；默认中文逐字不变 = `RS-66`/`RS-67`；HTTP 层错误文案 = `RS-API-13`），没翻的部分仍然吐中文，这不算故障。

> **临时目录卫生门禁（#875，不在 `npm test` 主链里）**：`npm run check:tmp-hygiene` —— 先 `node scripts/check-tmp-hygiene.mjs snapshot` 把当前 `/tmp` 清单落盘，跑测试，再 `check`；它只统计**本次新增**（既有存量不记账），**只报告、从不删除**，前缀清单从 `portal runner test scripts` 的源码现读（把前缀硬写进门禁 = 假绿）。**判定只看退出码**：0 = 本次 0 新增，1 = 有新残留（点名哪个前缀攒了多少）或没有可比对的基线（不许假装它是 0），**2 = 现读清单为空**（扫描面变了 = 门禁自己失明，不是干净）。单元测试：`portal/test/tmp-hygiene.test.js`。
> **`check` 是「相对基线的增量」，不是存量（#880）**：同一条命令 [measured] 增量 **604** / 存量 **264,163**，差三个数量级。
> 所以增量输出带着基线年龄（`基线写入于 …（距今 n 分钟）`），要取**存量**用 `node scripts/check-tmp-hygiene.mjs check --all`
> （只读，不删除；它按现读前缀直接统计 `/tmp`，含基线里的存量）。**别把增量当成总账** —— `portal/test/tmp-hygiene.test.js` 的 ⑧⑨ 格把这两件事钉住。

> **纯判定集成门禁（#938 第四轮，不在 `npm test` 主链里）**：`npm run test:integration:pure`
> —— `node --test` 直接跑 7 个活栈 e2e 脚本的**未具名腿**。**它唯一的目的：抓集成脚本里藏着的过期断言**
> —— 根 `npm test`（`node --test` 只扫 `test/` + 语法检查，`package.json:11`）**不覆盖** `portal/integration/*.mjs`，
> 所以集成脚本里某个与共享判定矛盾的过期钉住项，可以在「根 `npm test` RC=0」的绿光下藏一整轮（#938 第四轮正好抓到一例：
> `admin-locale` 把 `net::ERR_CONNECTION_REFUSED ⇒ false` 钉死，与三轮分类器矛盾）。判定只看退出码，要求 RC=0。
>
> **它不是只读门禁 —— 即使未具名，它仍会碰活栈**：四个在模块加载时 `await gather()`（`seat-content-e2e.mjs:302`，
> `llm-usage-e2e.mjs:369`，`user-usage-e2e.mjs:345`，`version-surface-e2e.mjs:276`）；`version-surface-e2e.mjs:193`
> 无条件做一次 `GET /api/health`；`admin-nav-cols-e2e.mjs:819-832`、`llm-usage-e2e.mjs:395-405`、`user-usage-e2e.mjs:371-383` 的**未认证 H0 GET**
> 也会执行 —— 其中 llm/user 两个脚本把 H0 重试最多 3 次、每次超时 20s（`llm-usage-e2e.mjs:147-169`，
> `user-usage-e2e.mjs:167-188`），所以当坐标是**黑洞**（不是立刻拒绝）时可能撞上测试超时导致 RC≠0。
>
> **为什么要喂空凭据文件**：命令把 `ADMIN_PASSWORD_FILE` 与 `E2E_FDE_PASSWORD_FILE`（七个脚本真正认的两个名字）都指向
> 仓库内一个**已存在的空文件** `portal/integration/testdata/no-creds`。env 设置时 `credFiles()` **只用该 env 项，不回退**
> 到默认候选清单（`user-usage-e2e.mjs:89-92`），`readCred()`/`readPassword()` 把空内容读成 `null`（`:230-234`，
> `llm-usage-e2e.mjs:211-218`，`version-surface-e2e.mjs:163-168`）⇒ 依赖登录的腿按 `probe.reasons` 跳过。
> **只有两个写操作**（都改 quota）：`llm-usage-e2e.mjs:476`（H2）与 `user-usage-e2e.mjs:535`（H5）—— [measured] 两者在新门禁里都是 `# SKIP`。
> 其余写入口不会执行：`admin-locale` 的 `PATCH` 与 `psql UPDATE`（`:878` ⇒ `:197`）在 UI 腿里，未具名时提前退出
> `:668-671` ⇒ 跳过。**别被日志骗了**：输出里那两行
> `清理没成功（不影响判据）：docker exec psql: could not connect to server` **不是**真实的 DB 连接，它们是假的 `runPsql`，
> 由 `:925`/`:931` 两个纯判定用例注入（`boom` 抛的正是这句话）。
>
> **所以这条门禁证明的是**：集成脚本里的**纯判定断言**没有过期。**它不证明任何依赖有效凭据的功能腿跑过**
> （未认证的 H0 与 `/api/health` 仍会跑，那是另一回事）。要验证功能腿必须具名 `E2E_UI=1` / `E2E_HTTP=1`。
#### 1.2.3 集成（临时栈）

临时栈的起停命令在 §2.2。集成测试由 `node --test` 或独立脚本驱动，但**必须**满足 §2.2 的隔离与清理约定；判定 = 测试进程退出码 0 + 临时资源（容器/网络/数据卷）已清理完毕（§2.2.4）。

> **另一个集成层：活栈 e2e（不新起隔离栈）** —— `portal/integration/version-surface-e2e.mjs`（`npm run test:integration:version`）与 `portal/integration/seat-content-e2e.mjs`（`npm run test:integration:seat`）验证的是**本机活着的这套栈**（admin 入口 `E2E_UI_BASE` 默认 `https://admin.fde.erix.vip:9443`；密码从 `~/.config/` 下 `mcp/creds/` 里的开发密码文件读取（AGENTS §4 的凭据目录约定；新路径优先，旧路径兜底；文件名与轮换在冷层 `~/projects/docs/station-dev-machine.md`；env `ADMIN_PASSWORD_FILE` 可显式点名以覆盖）；HTTP 腿总是跑，浏览器腿只在具名时跑：`E2E_UI=1 npm run test:integration:seat`（playwright 容器缺失则跳过 —— 不计为红）；具名（`E2E_UI=1` 或 `E2E_HTTP=1`）却找不到密码文件 ⇒ 脚本退出 1，不许静默全跳去捞 rc=0（假通过）；未具名时仍允许跳过。`portal/integration/llm-usage-e2e.mjs`（`npm run test:integration:llm-usage`）是同一约定下第三个活栈脚本，验证「周期 / 用量」列与批量 key 用量端点：HTTP 腿（无凭据 401、`spend_scope` 自洽、响应从不带 key、quota 往返并当场拆除）总是跑；浏览器腿只在具名时跑（`E2E_UI=1`），钉住页眉列名、用量单元格的 data-test 生效且不留加载态、lifetime 灰字整页不得渲染成 `本周期`、周期 hover 用完整词、无裸 i18n key、以及金额格式化；当活栈跑的是改动前镜像（端点 404、前端没有该列）时按环境形状跳过，不计为红。`portal/integration/user-usage-e2e.mjs`（`npm run test:integration:user-usage`）是同一约定下又一个活栈脚本，验证**用户面**：HTTP 腿（无凭据 401、`llm-quota` 8 个键与 key 红线、`llm-usage` 6 个键与 `days` 校验、越界参数被忽略、admin 不带 `fde_name` 返回 400、lifetime quota 往返当场还原并睡过 30s 端点缓存）总是跑；浏览器腿只在具名时跑（`E2E_UI=1`），钉住用户名后紧跟的顶栏徽标、周期文案带完整词 hover、弹窗的已用量/进度条/30 天图、按钮与 Esc 都能关、顶栏不折行，以及每种语言各存一张截图；当活栈跑的是改动前镜像（端点 404、前端没有徽标）时同样按环境形状跳过，不计为红。还有一个常驻纯 UI 腿 `portal/integration/admin-locale-e2e.mjs`（`npm run test:integration:locale`），验证 admin 控制台语言切换 + 经同站 cookie 跨主机共享的语言偏好（在 admin 控制台切到英文后，同一浏览器 ctx 的用户面也应是英文 —— 这正是 #804 要修的故障）；同样浏览器腿只在 `E2E_UI=1` 时跑，密码走上面那个凭据目录（同一约定，坐标不复述）；但这条腿**一旦具名就是硬性要求**：具名却环境没就绪（缺密码 / `docker 不可用` / 容器没起 / 容器里没有 playwright 模块 / 入口 `net::` 不可达）一律判红，要退回跳过必须显式传 `E2E_UI_SOFT=1`（逃生舱）。同一次运行里还有一条**账号级语言偏好**腿（#828 P3，判定正文）：另开一个 ctx、用另一个开发脚本账号（名字来自冷层；密码是上面同一凭据目录里的另一个文件，env `E2E_FDE_PASSWORD_FILE` 可点名）—— 在**用户面**点顶栏切到英文必须真的发出 `PATCH /api/me/locale`（用同时匹配 method + URL + 请求体里那个值的请求监听器钉住；只有 UI 变了不算），然后清掉该 origin 的 cookie 与 `localStorage` 并回读确认真清了（残留算红不算绿：否则「重登后仍是英文」可能被残留骗过去），随后**什么都不点**重新登录：顶栏文案应直接是英文，且两个载体都被账号值重新填充；`finally` 里的清理把该账号的 `locale` 还原为 `null` 并回读确认（别把开发账号留在英文态）。**容器内装的构建产物是共享的**：验证时你把本地构建产物换进静态目录，并行会话随时可能把它换成另一份（#804 [measured] 就被覆盖过一次，探测当场报 "the top bar has no language control"，看着像回归，其实是有人在换包）⇒ 换完先把自己的 `dist/index.html` 的 md5 与 `curl … <admin entry>/ | md5sum` 对上，再跑浏览器腿；读数与本地构建不一致时，**先怀疑包**，不要先改代码。#817/#818 还有一个：`portal/integration/admin-nav-cols-e2e.mjs`（`npm run test:integration:admin-ui`）验证 admin 控制台的**导航腿**（#818：分组侧栏的 15 个链接 / 6 个分组标题 / `关于` 固定在底部且不被分组，点进每一个都会给当前项设 `aria-current="page"`，文档无横向溢出，侧栏与主区两个滚动面，窄视口两态（#929 选定形态：窄屏 + 任一分组展开 ⇒ 侧栏临时渲染成 210px 可读宽轨，子项文字可辨；窄屏全部折叠或手动折叠 ⇒ ~44px 纯图标轨，6 个分组图标与底部 `关于` 在场，组内子项被 CSS 隐藏但 15 个链接仍全在 DOM 里，hover 与键盘 focus-visible 露出单行完整词且浮层不撑宽轨道），默认只展开当前分组、导航到别的分组自动展开，刷新后展开态由 `localStorage` 保持）与**表格腿**（#817：所有 `thead` 表头单行，窄视口时表格外层滚动容器自己横向滚而页面不溢出，`工位` 列每行一个状态且 `workspace 保留中` 只在 hover 时出现，状态列是 `✓/◌/⊘` 形状而非 `●` 装饰点，操作列的 `会话/文件` 与 `编辑` 各含一个内联 `<svg>` 且仍有文字），外加通用的 0 pageerror / 白名单外 0 console error / 无裸 i18n key；HTTP 腿（admin 控制台入口未认证 `GET /api/admin/users` 返回 401）总是跑，浏览器腿只在 `E2E_UI=1` 时跑，密码走上面同一凭据目录（坐标不复述）；**一旦具名就是硬性要求**（缺密码 / `docker 不可用` / 容器没起 / 容器里没有 playwright / 入口 `net::` 不可达一律判红），要退回跳过需要显式 `E2E_UI_SOFT=1`；当活栈跑的是改动前镜像（没有侧栏分组或没有工位列）时按环境形状跳过并写下诊断，不是放松断言去造绿；截图落在临时目录，`REPORT:{json}` 带着全部 [measured] 值。判定**钉的是集合与计数，不只总数**：侧栏钉住 15 个 data-test 的集合（缺失/多余/改名都判红），表头钉住 11 格非空文案（否则表头被清空时「表头单行」会假绿）；量完中文态后切到英文，把表头行盒与文档溢出再量一次（#817 的表头折行最初就是在长英文标签上冒出来的），然后切回中文，切不回去也算红（别把开发账号留在英文态）。#929 选定两态的代价：窄屏上「一屏看全 15 项」不再可能；且手动折叠时分组标题的 caret 仍显示展开态但子项不可见（有意保留的不一致）。折叠态里那 14 个子链接走 `display:none` ⇒ **退出 Tab 顺序与无障碍树**（「仍在 DOM 里」不等于仍可访问；[measured] 活栈上可聚焦的侧栏链接：宽轨态 3 个、折叠态 1 个，可达目标是 6 个分组按钮 + `关于`）。还有一条窄屏判据把两态钉在同一约定上：全部折叠后一旦输入筛选词，侧栏必须切到可读宽轨且匹配链接必须真的可见（筛选强制展开；若宽轨判定只看显式展开态，就地把筛选结果藏掉）。 同一口径下还有第三类脚本管 **agent-api 的对外链路**：`portal/integration/agent-api-e2e.mjs`（`npm run test:integration:agent-api`）对着活 portal + 真 LLM 上游跑，**完全没有浏览器腿**（入口是 `E2E_BASE`，管理员口令取上面同一个凭据目录，agent 侧用管理台签出的一次性 Bearer 令牌，Origin 与入口同源）；覆盖令牌全生命周期（签发 → 使用 → 吊销，吊销后旧令牌答 `401`）与会话/工具链路（SSE 等出 `agent_tool_call` → 向结果端点回带 → 历史里那条是 `done` 且正文带数值 → 会话回到非 busy → 续跑仍带那个数字 → 取消后迟到回带答 `409 tool_call_expired` → 吊销连带取消在飞 run）。它真调模型，所以慢、且点名才跑；缺口令或入口不可达按环境形状 skip 而不是装红，令牌与口令一律不进日志。 TLS 默认校验证书：`E2E_BASE` 指到自签 HTTPS 入口时按设计就连不上，`E2E_INSECURE_TLS=1` 是显式放宽开关、只给隔离自签栈用（默认部署入口才需要它）。

> **admin 控制台侧栏窄视口两态（`admin-nav-cols-e2e.mjs` 的 S1–S5，#929）**：每个子链接的文字包在
> `span.nav-label` 里（没有它，窄轨上文字会被挤成每行一个字）。两态的可观测量：窄视口下（媒体查询是
> `max-width: 899px`，测试取 820×900；**900–1024 区间侧栏仍是基线 210px**，不要把两态当成「一切 ≤1024」）
> **任一分组展开或筛选进行中 ⇒ 210px 可读宽轨，标签单行**（单行 = 用 `Range` 取**文本**、按 top 合并行盒，只有一层；直接对 `nav-label` 调 `getClientRects()` 拿到的是元素盒，而 flex item 被块级化后
> 会把两行报成一行）；**全部折叠且不在筛选 ⇒ 44px 图标轨**，此时子 `li` 被 CSS `display:none` 隐藏
> （不是 `v-if`，DOM 里的条目数不变），hover 或 `:focus-visible` 会露出**单行**标签，且浮层不得撑宽轨道。**「可见」的定义是判定的一部分**：元素自身与其整条祖先链都没被 `display:none` / `opacity:0` 隐藏，且元素**自身**的 computed `visibility` 值为 `visible`。
> 这两半不能合成一条链式检查：`display` 与 `opacity` 不会被后代覆盖（必须查链），而 `visibility` **能**被后代显式覆盖（祖先 `hidden`、后代 `visible` 真的会显示）；按查链去判它会造出假红。只看 `getClientRects()` 会放过「有盒但不可见」—— 两个隔离变异 [measured]：① 只给 `:focus-visible` 浮层加 `visibility:hidden`，旧判定 3/0/0 全绿，现判定在「S3 键盘 `:focus-visible` 浮层的标签必须真的可见」上判红；② 只把宽轨里**子链接**的标签隐藏（分组标题与底部 `关于` 不受影响），旧判定仍 3/0/0 全绿，现判定在「匹配链接自己的 .nav-label 必须可见」上判红。浮层自身没有 `transition`/`opacity`，所以这条判据不会因过渡采样而假红。
> 两条约定决定「展开」与「宽度」必须用同一约定：`isExpanded()` 在筛选态强制返回 true，所以 `is-wide`
> 也必须把筛选态算进去；**组合态是筛选优先于手动折叠** —— 筛选时点折叠按钮，侧栏仍保持可读宽轨（否则筛选结果当场消失），`rail` 偏好不被清掉，清空筛选后恢复；筛选**无匹配**时仍走宽轨，因为
> 单元格要显示 `没有匹配项` 这条消息，它必须可辨。
> 已知不一致：筛选期间，折叠按钮的 `aria-pressed`、`aria-label`/`title` 与图标说的都是**偏好**而不是
> 当前宽度（与折叠态分组标题 caret 同族）。S5 把它钉住（组合态下 `aria-pressed` 仍是 true，清空后仍是
> true）—— 改交互就要连判定和这条注记一起改。
> **CSS 行为无法由 jsdom 判定**（jsdom 不跑媒体查询，`matchMedia` 是恒假的桩），同一个变异（去掉
> `white-space: nowrap`）被活栈腿判红，而 23 个 jsdom 用例全绿 —— 浮层类判定只能住在活栈腿里。
> **无障碍代价（改交互前先读）**：折叠态下子 `li` 被 `display:none` 隐藏，会同时退出 Tab 顺序与
> 无障碍树 —— DOM 里始终有 15 个链接（`aria-current` 也在），但**可聚焦**的数目差别很大：宽轨默认态 [measured]
> **3**（当前分组的两个条目 + `关于`；只有手动展开全部分组才到 15），折叠态 [measured] **1**（只剩 `关于`，
> 外加 6 个分组标题按钮可聚焦）。

> **活栈 UI 腿的软降级与 host-map 坐标（#932 合并为一）**：判定与解析的**唯一来源**是
> `portal/integration/lib/e2e-ui-soft.mjs` —— `shouldSoftSkip({ soft, phase, message })` / `uiSoft()` /
> `hostResolverRules()`。三条约定：① `E2E_UI_SOFT=1` 只赎回**环境探测阶段**（`phase: 'probe'`：读密码、
> docker 可用性、playwright 容器与模块在不在、解析器规则是否生效 —— 全都在真实浏览器启动之前），
> **且原因是环境级的**（`message` 被同文件的 `isEnvironmentLevelReason` 认成环境级）。soft 的**目的**是
> 「确实知道这台机器今天跑不了活栈 ⇒ 用 `E2E_UI_SOFT=1` 降级」，所以环境级分成**两族**（#938 第三轮，一个分类器，
> 没有第二套）：**① 连通性族** —— Node 连接层标记 `ECONNREFUSED` / `ENOTFOUND` / `EADDRNOTAVAIL` /
> `EHOSTUNREACH` 与 `ETIMEDOUT…（连接未建立）`，**外加 chromium 的连通性错误名**（`net::ERR_CONNECTION_REFUSED` /
> `ERR_CONNECTION_TIMED_OUT` / `ERR_CONNECTION_RESET` / `ERR_EMPTY_RESPONSE` / `ERR_NAME_NOT_RESOLVED` /
> `ERR_ADDRESS_UNREACHABLE` / `ERR_TIMED_OUT` / `ERR_INTERNET_DISCONNECTED` / `ERR_NETWORK_CHANGED`，**逐个列出，
> 光 `net::` 前缀不算证据** —— 同一纪律见 `portal/integration/user-usage-e2e.mjs:806`）；**② 本地工具缺失族** ——
> `docker 不可用`、playwright 容器`不在跑`，以及「提到 `playwright` 且同时出现`里没有` / `缺失` / `ENOENT`」。
> **优先级不变**：先认「服务端已经答过话」（`\bHTTP [45]\d\d\b` / `invalid_credentials` / `rate_limited` /
> `email_send_failed`）⇒ 直接判为非环境级。**不赎回（soft 下也判红）**：`HTTP 401`（凭据不对）/ `HTTP 429`
> （被限流）/ `HTTP 503`（服务端故障）这类服务端应答、`ETIMEDOUT…（已连接后无响应）`、`socket hang up`
> （连接建立后被切断），以及**缺密码**（密码在场但内容不对属产品/配置形状）；`net::ERR_BLOCKED_BY_RESPONSE` /
> `net::ERR_ABORTED`（应用侧/浏览器策略中止）与 `… ⇒ 容器腿没有对账基准` 这类真缺陷也不在名单上。未被识别的
> 原因**一律判红**（保守，不许悄悄赎回）。这是对 #938 第二轮 A 项的**收紧**：旧约定（≤#937）只 gate 阶段不 gate 原因 ⇒
> `E2E_UI=1 E2E_UI_SOFT=1` + 一个错密码就让 UI 腿静默跳过 ⇒ rc=0 与真跑同色；#933/#936 立起来的「先分类、再降级」
> 不被推翻，本轮是在它上面再加一道「原因」闸。
> **run 阶段**（浏览器已开、已在导航/点击/断言）永远失败判红 —— 那一步 `message` 不参与判定（阶段是唯一的闸）。
> **例外清单（带诊断的合法可观察跳过，不是降级，别改这条规矩）**：`admin-nav-cols` 的 `oldImage` 分支（活栈跑的是改动前的镜像，侧栏与用户表都不在）先 `t.diagnostic(...)` 点名观察、再 `t.skip()` —— 那是「镜像代际」形状，不是运行时故障，保留；它既不被 run 阶段的红判覆盖，也不被 `assertNamedLegsRan` 赎回（见下面「注册表 ≠ 真跑过」的边界）；`user-usage-e2e.mjs:818-820`（运行时 `!rep.featurePresent` ⇒ 这套栈/这个账号没有生效绑定，属于**已登记的 TAP≠注册表边界**：结果级判定读 `probe.reasons` 注册表，看不见这个运行时跳过）
> 把 `if (soft)` 放在分类**之前**会静默吞掉 run 阶段的故障 —— 这正是 #878/#884 立这条规矩的由来，
> #933 在 `admin-nav-cols` 里又抓到一例并已修。② host-map 的变量名是 `E2E_RESOLVE`（`host=ip,host=ip`）；
> 旧名 `E2E_HOST_MAP` **已停用**（#932 切片 3，用户裁决 (c)）：只要它**非空**（空串按未提供）就**判红** —— 停用消息逐字是 `E2E_HOST_MAP 已停用：改用 E2E_RESOLVE（旧名不再生效）`，**总是跑**的 7 个脚本各用 `assert.fail` 检查一次，不受 `E2E_UI` / `E2E_UI_SOFT` 影响（消息里不含环境级词组 ⇒ 分类器判红，soft 吃不掉它）。
> 解析出的多条映射必须用**逗号**拼进 chromium 的 `--host-resolver-rules`——空格分隔会让浏览器
> `ERR_NAME_NOT_RESOLVED`（[measured]，别再试第二种写法）。③ 旧名已**停用**（#932 切片 3，用户裁决 (c)）：只要 `E2E_HOST_MAP` 非空（空串按未提供）就判红，**不区分是否同时设了 `E2E_RESOLVE`、也不区分值是否相同**，旧名的值一律不再进映射；连「停用检测」一起删的判据见下方「旧名移除条件现验」一段——**条件本身可核对**，不按版本或「世代」计时。
> 接线时注意各脚本**缺省映射的条目数本来就不同**（有的只映管理台子域），别被统一缺省值改掉行为。
>
> **切片 2 落地状态（#932）**：调用方共 **6 支**，现已**全部**走 lib——`admin-locale` / `admin-nav-cols`（#933）
> 与 `seat-content` / `llm-usage` / `user-usage` / `version-surface`（本切片；`admin-locale`
> 的自解析在本切片收尾时才迁入 lib，**此句在此前是假的、现与代码同步**）。⚠ **调用方式并不全同**：
> `admin-nav-cols`（连 env 参都省略、走 lib 默认的 `process.env`）与 `version-surface` **不传** `fallback`（前者有自己的
> 默认来源、后者此前没有自有规则，二者都吃 lib 内那两条 host 的缺省串）；其余 **4 支**（`admin-locale` / `seat-content` /
> `llm-usage` / `user-usage`）各把**自己的原缺省串**作 `hostResolverRules(env, { fallback })` 第二参传入。三点补充：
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
> **`ETIMEDOUT` 拆连接前/连接后（#938 办②；二轮把口径改成以 [measured] 为准，不再断言 Node 语义）**：[measured] 现象是
> 超时在**连接还没建立**（坏坐标/无路由，socket 静默到超时）与**已连接但对端不回数据**（服务活着却不响应）
> 两种情形下长得一样 ⇒ soft 会把后者当环境级放行掉。三支
> `httpRequest` 封装（`portal/integration/seat-content-e2e.mjs:157`+`:180`、`llm-usage-e2e.mjs:181`+`:204`、
> `user-usage-e2e.mjs:200`+`:223`）因此记一个 `connected` 标志（`socket` 上
> `once('connect')`，再用 `s.connecting === false` 覆盖复用连接不再触发 `connect` 的情形），把超时写成两种**可 grep 的形态**：
>
> - `ETIMEDOUT 20000ms（连接未建立）` ⇒ **环境级**（只有带 soft 才降级）；
> - `ETIMEDOUT 20000ms（已连接后无响应）` ⇒ **一律判红**，与 `E2E_UI_SOFT` 无关；
> - 没带后缀的裸 `ETIMEDOUT` 分不清是哪一种 ⇒ 保守当**不是**环境级（分不清就不放行）。
>
> **以 [measured] 形态为准（评审说「连接前超时不走 `req.setTimeout` 回调 ⇒（连接未建立）分支不可达」，[measured] 否掉）**：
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
> （同一台活栈、栈上有会话/目录/第二台 FDE 等样本）的 [measured] 结果，不是所有栈况的保证**：腿跑不跑取决于样本，缺样本时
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

#### 1.2.4 Security regression

安全回归用例（§3.1/§3.2）**不能只有单元测试** —— 它们验证的是「容器网络 / 宿主防火墙 / 边缘授权」的真实行为，所以必须跑在真实 docker 网络与真实 Traefik/portal 栈上。本机可跑的部分用真实容器验证（本机的 docker-group 怪癖与绕过命令在冷层）；目标环境事实类部分（例如宿主上到底有没有跑 `gitea:3000`/`mssql:1433`/`portainer:9000`）必须**在目标环境上 [measured]**（topology §6.1「验收矩阵（目标环境实测，逐项打勾）」）。

### 1.3 本机坐标与 dev 探测约定（取值不在本仓）

> 本机 / 参照实例的运行时坐标（Node/.NET/Docker 版本、已拉镜像、宿主端口占用、dev 入口 URL、口令文件路径、docker-group 怪癖）是机器事实，不在本仓 ⇒ 见 `~/projects/docs/station-dev-machine.md`（源 pi-tools，自托管，不在公网）。
> 本文的命令都直接写 `docker <cmd>`；如果本机会话不在 docker 组，就得自己包一层切组 —— 那个怪癖与其绕过命令是机器事实（见冷层），出了这台机器就用不上。
> 本节只保留可移植的约定：
>
> 1. dev 栈登录体的字段是 `login`，不是 `username`。
> 2. **要调 API 的脚本/agent ⇒ 用 dev 专用的脚本账号登录**（下文简称「脚本账号」：`role=fde`，邮件验证码与 TOTP 都关 ⇒
>    密码直通、零邮件、不会被二次因子挡住；⚠ **账号名本身是 dev 坐标**（AGENTS §6）⇒ 名字、口令文件路径与 dev 入口
>    都来自冷层 `~/projects/docs/station-dev-machine.md`）。**不要拿人的账号登录**：开了邮件验证码的账号
>    每次登录都会发一封真邮件，而脚本读不到那个码 ⇒ 白封邮件 + 没有会话 + 重试再发一封（起因 ⇒ §8.187）。
> 3. 管理面用 `admin` 登录（密码今天是直通的）；要测二次因子，就用 TOTP 自建一个 seed 账号：step1 拿到
>    `pending_token`（它不是会话，只用来提交二次因子）→ 本地算出码 → step2 换 cookie。
> 4. **脚本发写方法（POST/PATCH/DELETE）必须带 `Origin: <dev entry>`**，否则 CSRF 闸会拒；`GET` 不受影响。
> 5. API-token 端点（签发 / 列举 / 吊销）**当前是关的**（`portal/src/http.js` 里 `TOKEN_ROUTES_ENABLED=false` ⇒ 三个端点全 `404`）
>    ⇒ 脚本一律用脚本账号的会话（见第 2 条）；**别往新脚本里写 Bearer 配方**；契约一旦开启 ⇒ `docs/api/portal.md` §2.13。
> 6. dev 入口 URL、口令文件路径与宿主端口占用一律来自冷层 —— 不要写进本文。
> 7. 用 API 建 dev 账号的两个坑（[measured] 261211）：`llm.main_model_id` 必须挑一个支持 `tool_calling` 的**对话**模型 ——
>    主模型槽接受 `text` / `vision` 类型（`vision` 是能看图的 chat 模型，与目录里同名的 vision 槽是两码事），而
>    `embedding` 这类非对话类型仍会被 `validation_failed`「模型类型不匹配」拒掉；`must_change_password` 在建号与管理员重置两条路径上都被硬编码成 `true`
>    （受限会话会挡住业务端点），在 dev 库里直接清掉。
> 8. **脚本账号要跑 run，先确认它有生效的 LLM 绑定**（#802；照抄配方却被假 404 拦住的人会卡在这里）：
>    执行层的 endpoint / apiKey **永远读占位配置**，心跳里那个 `models` 只决定模型名 ⇒ 没有绑定时 run 会**照常创建并跑起来**，
>    几秒后 `failed`，`error` 是一条光秃秃的上游 `404 page not found` —— **那不是网关坏了**，
>    而是这个账号没有绑定。两种探法：查库
>    `SELECT state, main_model_name FROM fde_llm_bindings WHERE fde_id = <该账号的 id>`（只有 `state='active'` 才算数
>    且 `api_key` 非空），或者看 FDE 心跳响应里的 `models` 是不是 `null`。**不查库也能判**：
>    run 终态的 `termination.detail === 'no_llm_binding'`，或执行层日志里那条 `no_llm_binding:` warn（两者是同一个字面串）。
> 9. 开箱状态可能是 `fde_onboarding` 卡在 `provision: failed`，而 `llm-binding` 仍是 `pending`（常见的 provision
>    起因 = gitea 侧不可达）。dev 的修法（**不是契约**）：手工把失败的
>    `provision` / `materialize` 步骤在 `fde_onboarding.steps` 里标成 `done`，且**只**重跑 `llm-binding` —— `retryOnboarding`
>    在 `portal/src/onboarding.js` 里只重置**第一个**失败步骤；不先手工标，它就会再撞同一步。
> 10. **重装依赖不会清掉「嵌套安装」，而嵌套的那份会被优先解析**（[measured] 261129）：`runner/node_modules/erix-agent`
>     留着引擎升级**之前**的旧版本，`runner/test/` 下的用例会把引擎解析到那个旧版 ⇒ 根 `npm test` 里 5 条断言判红，
>     而在自带干净 `node_modules` 的 worktree 里同一批全绿 —— **这个红不是代码回归**。跑基线前先探测：
>     `find . -maxdepth 3 -type d -name node_modules -not -path "./node_modules/*"`；除 `portal/frontend/node_modules` 外不该有别的，
>     有就先把它挪走再重跑（根 `npm ci` 只重装根 `node_modules`，不清嵌套安装）。
> 11. **「人发了几条消息」的计数必须过滤 `role` 与 `synthetic`**（[measured] 261214）：`messages` 同时存两种角色（`role` 在 `docs/data/schema.sql:233` 被约束为
>     `('user','assistant')`），而平台会替人写 user 角色的行（`synthetic = true`，`docs/data/schema.sql:235`；写入点 `portal/src/sessions.js:1096-1097`），
>     所以 `count(*) FROM messages` 不等于「人开了几次口」。「一条消息 0 返修」这类验收的写法是 `count(*) … WHERE role = 'user' AND synthetic = false` = 1，
>     并再看 `runs` 新行（同一条过滤产品自己就在用：`portal/src/session-title.js:216`）。
>     数总行数是 2026-10-12 夜班演练最初写错的口径，当晚已更正。
> 12. **容器内发 HTTP 探测要用 `node:http`，不要用 `fetch`**（[measured] 261214，node v22.23.2）：undici 自己管 `Host` 头，
>     `fetch(url, { headers: { Host: 'manual.example:9999' } })` 到场时 `Host` 仍是真实目标（实测：服务端看到 `127.0.0.1:<port>`），
>     而 `node:http` 写 `headers: { Host: … }` 到场的就是写进去的值。在按 host 路由的边缘前面，一个静默丢掉 `Host` 的探针会
>     **满屏 404**，看起来像路由坏了（[measured] 261014）。
> 13. **冒烟/验收的探测必须从容器内发起，不要在宿主机发**（[measured] 2026-10-13）：宿主机上的透明代理（iptables OUTPUT 按 owner/cgroup
>     命中 + 按 Host 路由）会劫持**宿主进程**发往 station 端口的请求，把它送到一个陈旧实例 ⇒ 刚设的新口令回 `401`，
>     看起来像平台故障；而同一条请求在容器 netns 内发起则是干净的（`200`）。写法：`docker exec station-portal node …`，或
>     `--net host` 的容器。**别把宿主机 `curl` 的 `401` 读成平台缺陷。**
>     本机跑的是哪个代理属机器事实
>     ⇒ 冷层 `~/projects/docs/station-dev-machine.md`，不写进本文。

### 1.4 当前验收清单（P1 / P2 / P3）

> 分期 = spec §15 + deploy §7（P1 范围声明）。P1 里已被常驻测试目录（§1.2 / §2.2 / §3）承担的项目，下面折成指针（`see §x`）并**在此不复述**；只把仍未关闭的项目留成可执行动作。P2 / P3 是尚未交付的阶段，保留为可执行的验收行。命令字面只列验收动作；契约细节引对应的 §3 小节，**不在此重新定义**。

**P1（登录 → 建项目 → 对话 → 工具卡片 → 停止；单 FDE；无 preview/LLM/SSO/approval）**

已折叠 —— P1 验收由常驻目录承担，按指针走：

- P1-1 语法 + 单元测试 → 见 §1.2.1 / §1.2.2
- P1-2 schema.sql 在空库上可执行 → 见 §2.2.2
- P1-3 临时栈集成 + 清理 → 见 §2.2
- P1-4 internal-token 拒绝路径 → 见 §3.2（C 组）
- P1-5 幂等 / 崩溃核心（R4/R7/R10/R11；**R6 随 #640 退役**）→ 见 §3.4
- P1-6 网络隔离（本地可跑；N4 移到 P2）→ 见 §3.1（N1–N3/N6）
- P1-7 真机主链路 → 见 §3.7.1
- P1-8 contract-tests 集成 → 见 §3.6.3

仍未关闭（可执行）：

- **P1-8（余量）**：contract-tests 各套件里，`store` / `file-tools` / `tool-result` 已集成并进了 `npm test` 面；**config-provider 那一条还没集成** → 见 §3.6.3（集成落点）。

**P2（多 FDE、run 级端口分配 + preview、事件重放、工具审批、账号生命周期）**

> 端口分期（spec §8.2/§7.1）：**项目级端口（每项目 1 个）属于 P1**；**run 级端口（一个块内每 run 7 个）+ preview 属于 P2** —— P1 验收已覆盖项目级端口分配。

| # | 验收项 | 命令 | 预期输出 | 判定标准 |
|---|---|---|---|---|
| P2-1 | preview ticket/cookie 全分支 | §3.2 B1–B9 | 401/403/404 每个分支 + portal cookie 不外泄 | 逐项匹配（§3.2 B） |
| P2-2 | FDE A 访问不了 FDE B | §3.1 N4（多 FDE 真机） | 被拒 | topology §7 |
| P2-3 | 断线重连不漏事件 | §3.7.2 | `Last-Event-ID` 重发，seq **单调递增**（⚠ **#502 起允许空洞**；别把空洞当成丢事件） | §3.7.2 |
| P2-4 | 路由发布端到端 | §3.5 T1–T3 | 生成 router+service、原子替换、失败时保留上一版 | §3.5 |
| P2-5 | 工具审批 + 超时 `expired` | §3.6.2 U10/U11 | 审批决策 / 10min 超时 / 迟到的决策 `409` | §3.6.2 |
| P2-6 | 账号生命周期工作流 | onboarding/offboarding 脚本（spec §7.2/§7.3） | 建子网 / 起容器 / 分配端口 / 物化 + 停容器 / 吊销 | 脚本跑通 |

**P3（LLM 网关 + 用量计量 + 审计）**

| # | 验收项 | 命令 | 预期输出 | 判定标准 |
|---|---|---|---|---|
| P3-1 | LLM 注入（源子网 → 身份） | topology §4-L7 [measured]（§10 证据 8） | A 子网拿到 alice 的 key、伪造的 Authorization 被覆盖、无匹配 → 404 | topology §10 证据 8 |
| P3-2 | 成本按客户项目聚合 | 拉 gateway usage → `usage_ledger` | `source='gateway'` 的行，按 `key_alias`/`project_id` 聚合 | model §5 |
| P3-3 | 改 endpoint 不起作用 | [measured] 出口策略落地之后 | 外部 LLM 域名不可达，只有 `llm.<base>` 可达 | spec §11（安全团队策略依赖，issue #3） |
| P3-4 | 审计 | `audit_log` 查询（关键动作：登录 / 端口分配 / preview 授予 / LLM 调用） | 关键动作落审计日志且可检索 | spec §14 |

---

## 2. 隔离约定

### 2.1 单元测试隔离（硬规则）

单元测试必须满足：

1. **路径参数注入**：任何涉及用户配置、容器网络、bind mount 或宿主路径（`/docker`）的代码，路径必须经构造器/工厂注入（默认值只为生产而存在）；单元测试注入临时目录（`fs.mkdtempSync` / `os.tmpdir()`），**不碰真实的 `/docker`**。
2. **不碰真实 docker**：容器生命周期、网络与 socket 逻辑的测试一律用**接口注入的假货**（`DockerApi` 接口的内存/HTTP 桩）—— 没有 `docker.sock`，没有 `docker run`。
3. **不碰真实 DB**：DB 逻辑的单元测试用 SQL 语义层的假货或 `pg-mem` 这类内存库；真正需要 Postgres 约束（唯一索引、CAS、`FOR UPDATE SKIP LOCKED`、`NOTIFY`）的验证走集成层（§2.2），因为内存库模拟不了这些语义。
4. **时间可注入**：lease/心跳/TTL/重试退避的时间一律靠 clock 注入；单元测试用假 clock；不 `sleep`。
5. **随机可复现**：任何涉及 `crypto.randomBytes` 的东西（token、run_id、claim_token）都经 seed/桩注入；断言用不变量（长度、字符集、唯一性、hash 只存哈希），不用具体随机值。

> 判定：单元测试进程里出现 `/docker`、`/var/run/docker.sock`、真实 `docker ps` 或真实 DB 连接 → 隔离算被破，该测试不算通过。反例（允许）：`psql -f schema.sql` 的空库可执行性检查是**集成层**的验收命令（§2.2.2），不是单元测试。

### 2.2 集成测试的临时栈

#### 2.2.1 临时 Postgres（隔离、可弃、随机名）

```bash
DB_NAME="station-test-$RANDOM"
NET_NAME="station-test-net-$RANDOM"

# 起一个临时网络 + 临时 postgres:16（--rm，退出即删）
docker network create $NET_NAME
docker run -d --rm --name $DB_NAME --network $NET_NAME \
  -e POSTGRES_USER=station -e POSTGRES_PASSWORD=test -e POSTGRES_DB=station_test \
  postgres:16

# 等它就绪（pg_isready 是容器自带的）
docker exec $DB_NAME pg_isready -U station -d station_test -t 15
# 预期：输出 "<host>:<port> - accepting connections"
```

判定：`pg_isready` 在 15s 内返回 `accepting connections`，否则集成测试不启动。

##### 真库用例的两条口径（`TEST_DATABASE_URL` 与夹具串行化）—— 跑全量前先读这两条

- **`TEST_DATABASE_URL` 是「真库用例」的总开关**：它指向一个**一次性** postgres:16（上面 §2.2.1 那个），
  绝不指向真库 `station-db`。**未设置 ⇒ 整个真库文件 `skip`，而 skip 不是「假通过」**：入口文案
  由 `portal/test/pg-fixture.js` 里的 `SKIP_WITHOUT_PG` 单点持有（"TEST_DATABASE_URL 未设置：真库用例需一次性
  postgres:16（docs/testing.md §2.2.1），无 PG 时整体跳过"），**每个真库文件都用这同一句** —— **不要引入第三种说法**。
  （**本页不列真库文件清单** —— 清单一直在长，硬写必漂移（261127 漂过一次：这里曾写「两个」，grep 现在已能查到十几个）。
  要清单就现取：`grep -rl SKIP_WITHOUT_PG portal/test test`（结果里 `portal/test/pg-fixture.js` 是**定义本身**，
  不是用例文件）。还有**一条不走这个入口的腿**：`portal/test/migrate-fresh-db.test.js` 早于 `SKIP_WITHOUT_PG` 导出，
  它内部是**同一段文案的字面复制** ⇒ 上面那条 grep 抓不到它。
  ⇒ **改那段 skip 文案必须一次改两处**：`pg-fixture.js` 里的导出 + `migrate-fresh-db.test.js` 里的字面串；
  每个新真库文件一律 `import { SKIP_WITHOUT_PG } from './pg-fixture.js'` —— 别另起一句。）
  ⇒ 读门禁报告时，**「N skipped」既不是失败也不是绿**：要真验迁移/夹具链路，必须带着 `TEST_DATABASE_URL` 跑全量
  （`npm test` 自己就已经把它们自动包含进去了；没有 PG 的 CI 只是跳过）。**不必手写一整套 PG 跑法**：`scripts/real-db-legs.sh`。）
- **夹具自己串行化 —— 不要手工串行化，也不要手工删锁**：`portal/test/pg-fixture.js` 用一个**跨进程文件锁**
  （默认 `os.tmpdir()` 下的 `station-test-bootstrap.lock`，即 `/tmp/station-test-bootstrap.lock`），覆盖**建库 → 基线/bootstrap/增量迁移 → 测试正文 → 删库** 的整段。
  为什么要锁（查过的，不是猜的）：**每个**真库文件（当前三个，见上面那条）都会在注入的实例上跑 `bootstrap.sql` 的**集群级**角色 DDL
  （`ALTER ROLE … LOGIN/PASSWORD`、`CREATE ROLE`），写的是同一行 `pg_authid` ⇒ 两个连接在两个**不同**的新库里同时改它
  ⇒ `tuple concurrently updated`（XX000）；而 `migrate.js` 的 `pg_advisory_lock` **挡不住**它
  （advisory lock 的作用域带 database OID，两个持锁者分处两个新库 ⇒ 互相看不见）⇒ 锁必须活在**数据库之外**。
  Node 没有 `flock(2)` 绑定，于是用原子 `open(…,'wx')` 创建 + **pid 存活探测 + mtime 兜底**提供等效语义
  （崩掉的持锁者不会把后续套件卡死）；**释放只认自己的令牌**（超时腿放手后绝不删别人的锁）。
  ⇒ 带 PG 跑全量 `npm test` **不需要**手工按文件拆分，也别把 `rm` 掉锁当收尾（`STATION_TEST_LOCK_TIMEOUT_MS`
  默认 900s；拿不到锁它宁可把一条测试标红，也不把整个 `npm test` 挂住）。

##### 一条命令跑完所有真库腿：`scripts/real-db-legs.sh`（是工具，不是门禁）

上面那个总开关的另一面：**`TEST_DATABASE_URL` 未设置时这些文件整体 skip，而 skip 既不是红也不是绿**
⇒ 真库腿里的判据可以长期无人看见地漂移（判据存在 ≠ 判据生效）。`scripts/real-db-legs.sh` 把
「按本节起一个一次性 PG → **现取**真库文件清单 → 带 `TEST_DATABASE_URL` 跑 → 删容器」
收成一条随手能跑的命令，好让「真库文件全都默认跳过」这个局面至少有一条命令当场翻页：

```bash
./scripts/real-db-legs.sh          # 起一次性 PG → 现取清单 → 跑 → 删容器；退出码原样透传
./scripts/real-db-legs.sh --keep   # 跑完不删容器；打出它的名字与连接串，方便反复驱动同一个实例
```

- **清单是现取的**（`grep -rl SKIP_WITHOUT_PG portal/test test`）：脚本既不硬写文件名也不硬写条数
  （与本节口径一致）：任何新真库文件，只要挂上 `SKIP_WITHOUT_PG` 入口，就自动被这条命令覆盖。
- **判定只认退出码**（AGENTS.md §4）：最后一行 `real-db-legs: rc=<n> files=<n>` 里的 `rc` 是 `node --test` 的
  退出码原样透传；脚本也会把 `# pass` / `# fail` / `# skipped` 三行原样透出来，但那只是给人看的。
  `skipped` 不为 0 = 这些文件根本没连上过 PG，意味着这一腿没跑成。
- **它不是门禁**：CI 里没有 PG ⇒ 这些文件在 CI 里**照样 skip**，这个脚本不会替 CI 把它们变绿；
  要不要给 CI 加 PG service 在 issue #873 里等决策。
- 它按本节口径起的是一个**一次性**实例（绝不指向真库 `station-db`）；宿主端口与镜像可以用
  `--port` / `--image` 覆盖（宿主端口占用是本地坐标 ⇒ 冷层，见 AGENTS.md §5）。

#### 2.2.2 schema.sql 空库可执行性（D3 验收锚，集成层）

```bash
docker exec -i $DB_NAME psql -U station -d station_test -v ON_ERROR_STOP=1 \
  < docs/data/schema.sql
# 预期：输出 CREATE TABLE / CREATE INDEX / COMMIT；退出码 0
# 失败（任一语句报错）→ 整体回滚（schema.sql 是单个事务 BEGIN;…COMMIT;），非零退出码
```

判定：在 `ON_ERROR_STOP=1` 下退出码 0，且没有 `ERROR`。这就是 D3（「`psql -f schema.sql` 在空库上可执行」）在临时栈上的可复现形态。

#### 2.2.3 伪造 FDE 容器（whoami 假货容器 + 手写 port_allocations）

> 集成测试不真的跑 FDE 镜像（那属于 e2e/真机）。用一个 `traefik/whoami -port <p>` 假货容器顶替「dev server」，然后**把手写的 `fde_networks` / `port_allocations` / `route_outbox` 行写进临时库**，好让 reconciler 能发布路由、让 forwardAuth/隔离测试能打到它们。`traefik/whoami` 支持用 `-port` 设监听端口（[measured] 本机经 `--help`），可以直接监听 4000 以对齐语法端口。
>
> **本节起两个 `/29` + 两个 whoami（`-a`/`-b`）**：它们同时服务 N1–N3/N6（单 FDE）与 P2 的 N4（FDE A → FDE B 跨桥拒绝）。下面所有变量都在 §3.1 里复用。

```bash
# 镜像钉法：先 pull，再记下解析出的 digest（供 §3.1 网络连通性/DNS 断言）
CURL_IMAGE="curlimages/curl:8.9.1"
ALPINE_IMAGE="alpine:3.20"
docker pull $CURL_IMAGE $ALPINE_IMAGE

# 两个 /29（默认池的样例，前缀 10.200.x.0/29）
FA_NET="fde-testfake-a"; FA_SUBNET="10.200.9.0/29";  FA_GW="10.200.9.1";  FA_IP="10.200.9.2"
FB_NET="fde-testfake-b"; FB_SUBNET="10.200.10.0/29"; FB_GW="10.200.10.1"; FB_IP="10.200.10.2"

docker network create --subnet $FA_SUBNET $FA_NET
docker network create --subnet $FB_SUBNET $FB_NET
# 起假货 dev server：各自在 .2，监听 4000（whoami 会回显请求头，便于断言注入了/没注入）
docker run -d --rm --name ${FA_NET}-svc --network $FA_NET --ip $FA_IP traefik/whoami -port 4000
docker run -d --rm --name ${FB_NET}-svc --network $FB_NET --ip $FB_IP traefik/whoami -port 4000

# 手写 DB 行（用于复现反向断言「不在路由表里 = 不可达」）—— 经临时库执行：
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
-- ⚠ After migration 0019 (#246): ports of **non-released** port_allocations rows must fall within the global pool 22000–29999 and **must not repeat across FDEs** (`port_allocations_live_global_port_key`), otherwise 23514/23505 on the spot; only rows with `state='released'` may keep historical numbers in the 4000 range.
INSERT INTO port_allocations (id, fde_id, scope, project_id, run_id, port, role, hostname, url, exposure, state) VALUES
  ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000a1',
   'project', '00000000-0000-0000-0000-0000000000c1', NULL,
   22000, 'frontend', 'alice-p-22000.fde.test', 'https://alice-p-22000.fde.test', 'private', 'allocated'),
  ('00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-0000000000a2',
   'project', '00000000-0000-0000-0000-0000000000c2', NULL,
   22010, 'frontend', 'bob-p-22010.fde.test',   'https://bob-p-22010.fde.test',   'private', 'allocated');
SQL
```

> 注：上面这份最小 seed 满足 `users`/`projects`/`fde_networks`/`port_allocations` 的外键与 CHECK（schema.sql §2/§4/§9）；两个 `fde_networks` 的 CHECK `pool='default' ∧ prefix_len=29 ∧ subnet << 10.200.0.0/16` 与 `gateway = host(subnet)+1` 都成立，且两条 `port_allocations` 的生效 `hostname` 全局唯一（`port_allocations_live_hostname_key`），不冲突。**触发路由发布**还需要 `route_outbox` + `route_revisions` 行（见 §3.5；此处不复述），而本节的 seed 只证明「假货容器 + 手写 port_allocations」这条隔离/鉴权测试的前置通路。

判定：假货容器从宿主可达（`docker run --rm --network host $CURL_IMAGE -s http://$FA_IP:4000` 与 `... http://$FB_IP:4000` 都返回 whoami 的回显），且 reconciler 能用这些行创建/删除对应的 Traefik 路由（§3.5）。

#### 2.2.4 测试数据清理约定（硬规则）

- **一次性容器/网络**：一律 `--rm` + `docker rm -f`/`docker network rm`，名字里带 `-test`/`-$RANDOM` 前缀，且**绝不**与生产栈的名字（`station-db`、`fde-<name>`、`backend`）相撞。
- **临时 DB**：用完 `docker rm -f`（`--rm` 已保证），**不带宿主卷**（不挂 `/docker/fde-station/db`）；数据随容器一起消失。
- **宿主 bind mount**：集成测试若需要物化，写进注入的 `$(mktemp -d)` 临时目录（§2.1），**不要写 `/docker`**；测试末尾 `rm -rf`。
- **失败兜底**：测试脚本用 `trap '... cleanup ...' EXIT`，即使断言失败也能清掉临时容器/网络/目录；CI 与本地都保留「没有 `station-test-*` 残留」的 `docker ps -a` 断言。
- **清理断言**：集成测试的最后一条断言 = 残留检查（`docker ps -a --filter name=station-test-` 为空，`docker network ls --filter name=station-test-net-` 为空）。

#### 2.2.5 预检 `present` 的语义边界（#575）

集成预检的 `observeHostPath()` / `waitForHostFile()`（`portal/integration/lib/e2e-preflight.mjs`）把宿主路径分类成
`present` / `missing` / `unreadable`（探测错误里不在表里的走 `unknown` 出口，不是本节的话题）。`present` 这句话的射程必须钉住，否则后人会把它当成「一切都已就绪」：

- **`present` 只承诺两件事**：当前宿主用户能**穿越**路径上每一层祖先目录（逐段 `X_OK`），且能**读**这个
  **已知的文件名**（叶子 `R_OK`）。判定只看这两件；它对别的事什么都不说。
- **它不承诺「可枚举」**：祖先只需要 `X_OK`，不需要 `R_OK`。「列不出目录」与「读不到一个已知路径」是两回事；
  把 `readdir` 通不通当成预检依据，会把一条本来正常的路径误判成阻塞。
- **也不承诺「可写」**：预检从不探测 `W_OK`。能不能写进去是另一件事，而且预检的观察者与真正写入者往往不是同一个身份。

**为什么祖先不含 `R_OK`（不含可枚举性）**：bind 来源目录允许恰好是 `0o111` 这种形态（给穿越、不给枚举），而预检的祖先
掩码历史上写成「`R_OK` 也必须有」，于是这类来源被误判成「不可读」—— 集成测试在 12–53ms 内报出一条**假红**说「权限被挡」
（不是真被挡：同一个已知路径在当时仍可读）。把掩码放宽（祖先只要 `X_OK`，只有叶子才要 `R_OK`）的是 PR #567。
⚠ 「顺手再收紧回去」看着更像防御，其实是把那条假红放回仓库：钉住它的用例是
`test/integration-e2e-preflight.test.js` 的 `#575① A1`（祖先 `0o111`）/ `A2`（祖先 `0o311`）；两格都带真实 `chmod` 夹具与一个
`fsImpl` 注入的双胞胎（在 root 机器上，当某格里真实 `chmod` 那一半不可达时由双胞胎接手；跳不跳由 [measured] 结果决定，与 §2.2 里 #570 的写法同口径）。

**宿主全绿 ≠ 容器写得进**：预检是**宿主用户**视角的观察，而容器侧的物化器用的是**另一个 UID/GID**（容器内用户
与宿主用户 id 不同；[measured]，同一目录里就出现过混合场景 —— 「目录属容器用户、文件属 root」）⇒ 宿主侧 `present`
全绿推不出「容器里那个用户写得进那个目录」。这一条不许靠推断 —— 它需要真机判定：
`portal/integration/fde-userspace-write.mjs`（用 `docker exec --user <真容器内 uid:gid>` 在那个用户自己的目录里写一个探针，
再用同一 uid 读回并比对，然后取一个**不是目录属主的 uid** 跑反向腿，确认「写不进时真的会失败」），以及测试面
`test/integration-fde-userspace-write.test.js`（先 [measured] docker/容器在不在，再决定跑或跳过；不许拿注入版冒充真机版）。

#### 2.2.6 隔离 e2e 的阶段子测试粒度（#227.4）

五个隔离 wp 套件（`wp2a/wp3a/wp3b/wp5/wp6-llm-e2e.mjs`）曾经是「各自只有 1 个顶层 `test()`」的整块：
红的时候 TAP 永远报 `# tests 1`，定位不到是哪个阶段炸的。现在的约定：把整块 `test()` 正文里的**阶段块**包成
`t.test('phase: <阶段名>', async (t2) => { … })` 子测试，**每个套件至少 3 个**，沿脚本里已有的分段注释自然切开
（例如 build / up+迁移 / 断言组）。效果：TAP 报 `# tests N`（N = 1 个顶层 + 各阶段），红可以直接映射
到阶段名。

- **粒度服务定位，不判语义**：断言内容与顺序、`safe()`/`teardown()` 语义、隔离环境推导，以及共享 dev 栈的红线
  全部**保持不变**；变的只是「形状」（多一层子测试），不是判定。
- **teardown 必须留在最外层**（`t.after`）：前面的阶段失败时子测试不会跑，把 teardown 包进子测试会把清理漏掉。
- **含外层 `t.skip()` 的阶段块不要包**：外层 `t.skip()` 会跳过整个套件，而子测试里的 skip 只跳过那个子测试 —— 包了会改行为；
  这类阶段原样留在外层。
- **跨阶段共享的变量留在外层作用域**（cookie / run id / 路径 / 容器名 / 绑定 等）：把它们移进子测试会让后面的阶段够不着
  ⇒ 行为改变；需要时把 `const` 提成外层的 `let`，在阶段里赋值。
- **快速失败护栏**（与 wp2a 已有的 `step` 口径对齐）：外层一个 `let fatal = null`，每块第一行 `if (fatal) { t2.skip(…); return; }`，
  正文用 `try/catch` 存下第一次失败再 `throw`；第一个阶段失败后，后续阶段**整段跳过**（不在已被破坏的前置条件上继续跑）。末尾 `if (fatal)
  throw fatal` 把失败重新抛回原来的 `catch`（带日志 dump 的那些套件靠它保持原有行为）。
- **结构闸（只判形状，不判语义）**：`portal/integration/isolation-negative.mjs` 读那五份源码并断言
  `t.test(` + `phase:` 出现的次数 **≥3**（先把以 `//`、`*`、`/*` 开头的整行丢掉；模板串与跨行调用都算），
  顶层 test 计数**恰好 1**，覆盖 `test`/`it`（[measured] `it === test`）× 裸调用 / `.only|skip|todo(` /
  `['only'|'skip'|'todo'](` —— 六种形态（R3 加了计算属性，R4 加了 `it` 与 `todo`；到此封顶；以后再出现的登记形态
  按「有案可查」处理，闸不再加宽）。**这条闸故意只做文本形状**：它保证「有人把阶段并回一个整块 `test()` 会被抓到」；
  它不保证 AST 级严谨（行内注释、没按 `*` 排版的多行注释、以及模板串里长得像代码的文本都可能被误计数）；
  升到解析层要引一个 JS parser 依赖，为一条形状闸不值 —— 改它的人必须在 #227 里写清理由。
- **这条闸由 `npm test` 跑**（#227.4，现验：此前 `package.json` 与 CI 都没有**引用** `isolation-negative.mjs`，
  只在文档里被提到 ⇒ 等价于没有闸）。当前链路：`node --test && check-integration-syntax && isolation-negative --strict`。
- **改形状不能代替真跑**：结构闸过了 ≠ 真的跑过；改完至少真跑一个套件，并把 TAP 输出里的 `phase:` 名字与 `# tests N` 原样留作证据。


---

## 3. 必测清单（逐项映射到契约文档小节）

> 每条给出：**契约依据（文档小节）→ 测试动作 → 命令 → 预期输出 → 通过判据**。网络隔离与鉴权用例是**安全回归**（需要真机，见 §4.2）。

### 3.1 网络隔离（守住不变式 1/2；契约 = topology §5.1/§6.1/§7 + env §5.3）

**契约依据**：topology §6.1「分层防火墙模型」+「验收矩阵」，§7「连通矩阵」，§5.1「来源规则派生（唯一口径）」；env §5.3 的规则语义同源。验收矩阵（topology §6.1）共 6 行，必须逐行匹配，**一行都不许跳过**：

> 下面的命令复用 §2.2.3 的变量（`$FA_NET`/`$FA_GW`/`$FA_IP`/`$FB_IP`/`$CURL_IMAGE`/`$ALPINE_IMAGE`）；先跑 §2.2.3 完成镜像 pull + 网络/假货容器/seed；要换到别的 FDE 网络，只改 §2.2.3 里的 `FA_SUBNET`/`FB_SUBNET`。

| # | 用例（映射到 topology §6.1 验收矩阵） | 命令（本地可跑） | 预期输出 | 通过判据 |
|---|---|---|---|---|
| N1 | FDE → 宿主 `:443`（Traefik）可达 | 在 FDE 网络内发起：`docker run --rm --network $FA_NET $CURL_IMAGE -sk -m 5 https://$FA_GW:443/` | TLS 握手成功（`-k` 因为自签），Traefik 有应答（404/路由应答都可接受，重点是**连接建立了**） | 可达（退出码 0 或收到 HTTP 应答） |
| N2 | FDE → 宿主 `:8080`/`:4000`（portal / LLM 数据面回环）被拒 | `docker run --rm --network $FA_NET $CURL_IMAGE -s -m 3 http://$FA_GW:8080/` | 连接超时/被拒（没有 HTTP 应答） | 被拒（curl 非 0，`Connection refused` 或超时） |
| N3 | FDE → 宿主发布 `gitea:3000`/`mssql:1433`/`portainer:9000` 被拒 | `docker run --rm --network $FA_NET $CURL_IMAGE -s -m 3 http://$FA_GW:3000/`（1433/9000 同法） | 超时/被拒 | **三个端口全被拒**（任一可达 = 防火墙规则未生效，封堵失败） |
| N4 | FDE A → FDE B 任意端口被拒（直接跨桥；**P2 多 FDE 验收**） | `docker run --rm --network $FA_NET $CURL_IMAGE -s -m 3 http://$FB_IP:4000/` | 超时/被拦（DOCKER-ISOLATION） | 被拒（映射到 topology §7「FDE A → FDE B 禁止」） |
| N5 | FDE → 公网 HTTPS 按出口策略 | [measured] 在目标环境（出口策略在这台 dev 机上未实现 → 本地不测，见 §5） | 按安全团队的策略（issue #3） | [measured] 在目标环境 |
| N6 | FDE → DNS 可达（netns `127.0.0.11`） | `docker run --rm --network $FA_NET $ALPINE_IMAGE nslookup github.com 127.0.0.11` 或 `getent hosts` | 解析成功 | 可达（默认内嵌 DNS） |

> 关键实现约束（编成断言，不只是人工验证）：
> - **N3 必须覆盖全部三个宿主服务**（`gitea:3000`/`mssql:1433`/`portainer:9000`）—— 这是对 topology §6.1「所有方案共同缺口」的 [measured] 反例；少测任一个就是假通过。
> - **来源规则派生是唯一口径**（topology §5.1）：断言「允许/拒绝规则来自 `fde_networks` 里 `state ∈ {allocated,active}` 条目的**精确 `subnet`** 值（`/29`/`/28`），不是来自 `/16` 聚合池」。测试：当 `fde_networks` 只含 `10.200.1.0/29` 时，`10.200.1.8`（同 /16、不同 /29）访问内部 API 必须被 `ipAllowList` 拒（Traefik 403）。
> - **N2 的 `:8080` 是「回环发布」**：portal 只发布 `127.0.0.1:8080`，FDE 打网关 IP 命中的是宿主的非回环地址，本来就不该匹配到那条发布；靠防火墙的兜底 DROP 接住残余路径。两层合起来才让这条成立（topology §6.1 分层）。
> - **防火墙 fail-closed**（deploy §4.4 ④）：规则缺失或校验失败时追加兜底 DROP（`10.200.0.0/16`、`10.201.0.0/16` 收紧到宿主本地端口与 DNAT，443 除外）；断言「清空 `STATION-INPUT`/`STATION-DOCKER-USER` 后，N2/N3 仍被拒」。

**假货容器 / 假货网络的准备**（复用 §2.2.3）：N1–N3/N6 需要一个 `/29` + 一个 whoami 假货容器；**N4 需要两个 `/29` + 两个 whoami**（P2 多 FDE 验收；§2.2.3 已经把 `-a`/`-b` 一起建好了）；N3 的宿主服务在这台 dev 机上真实存在（§1.3），但**在目标环境 [measured]** 仍要按 topology §6.1 在目标机器上重跑。

### 3.2 鉴权与边缘授权（守住不变式 2；契约 = portal §2.5/§2.7/§2.8 + topology §5.2）

> ⚠️ **P1 范围**：preview 路由（`*.fde.<base>` forwardAuth + preview ticket/cookie）属于 **P2**（deploy §7.2 —— P1 完全不部署 preview 路由）。所以 §3.2 的 preview-ticket 用例是 **P2 验收**；P1 的鉴权验收只覆盖「portal 自己的会话 cookie」+「内部 API token」+「forwardAuth 不漏 cookie 的结构断言（如果 P1 写了 fde-auth 中间件却没有 preview 路由，那 P1 的断言就是『未部署 preview 路由 = fail-closed』）」。

**A. portal 会话 cookie（P1）**

| 用例 | 命令 | 预期 | 通过判据 |
|---|---|---|---|
| A1 未鉴权访问 portal API → 401 | `curl -s -o /dev/null -w '%{http_code}' https://station.<base>/api/me`（或 dev `http://station.localhost:8090/api/me`） | `401` + `{"error":{"code":"unauthorized"}}` | HTTP 401，code=`unauthorized` |
| A2 会话 cookie 仅宿主（无 `Domain`、`__Host-` 前缀） | 登录后检查 `Set-Cookie`：`curl -sv -X POST .../login/totp ... 2>&1 | grep -i set-cookie` | 生产 `__Host-fde_session=...; Secure; HttpOnly; SameSite=Lax; Path=/`，**没有 `Domain=`**；`HttpOnly` 防 XSS | cookie 属性逐项匹配（portal §2.5） |
| A3 preview 域名收不到 portal cookie | 断言 `Set-Cookie` 里没有 `Domain`（A2 已覆盖它）；对 `*.fde.<base>` 的请求不带 `__Host-fde_session` | 浏览器请求 preview 域名时，`Cookie` 头里不含 `__Host-fde_session` | 抓包 / playwright 网络断言（P2） |

**B. forwardAuth / preview ticket（P2 验收；契约 = portal §2.7/§2.8）**

> 每条用例都要回答「返回什么码」+「**会不会漏出 portal 会话 cookie**」。用 whoami 假货容器当上游（回显请求头），并断言上游收到**没有** cookie。

| 用例 | 动作 | 预期返回码 + code | 通过判据 |
|---|---|---|---|
| B1 未鉴权访问任意 `*.fde.<base>` | `curl -s -o /dev/null -w '%{http_code}' https://alice-p-4000.fde.<base>/` | `403`（`preview_ticket_required`；没有 ticket，也没有 preview cookie） | 403，且**响应/上游里不含 `__Host-fde_session`** |
| B2 hostname 没有匹配的分配 | 访问 `https://nope-p-4000.fde.<base>/` | `404`（`not_found`） | 404（路由表里没有条目 = 不可达；在真 dev 机上，是一条带 #57 可操作提示的 body） |
| B3 ticket 过期 / 找不到 / 格式错 | `?preview_ticket=<expired/fake>` | `401`（`preview_ticket_expired`/`preview_ticket_invalid`） | 401 |
| B4 ticket 已用过（重放） | 同一张 ticket 第二次 | `403`（`preview_ticket_used`） | 403，重放保护 |
| B5 ticket 被吊销 | 置上 `revoked_at` 后再用 | `403`（`preview_ticket_revoked`） | 403 |
| B6 ticket 与分配不匹配 | 拿 A 的 ticket 访问 B 的 hostname | `403`（`preview_ticket_mismatch`） | 403 |
| B7 分配已释放 | 释放分配之后再访问 | `403`（`allocation_released`，portal §2.7 step 2） | 403 |
| B7b 同名已释放历史行盖住生效行（#275） | 在管理台把 preview 块移走、再**移回用过的区间**（例如 `22000→22030→22000`，让同一 hostname 的生效行与已释放行并存），然后点「打开 preview」 | **允许**（无凭据时 `403 preview_ticket_required`；带 ticket 时 `302`/`200`）—— **不是** `allocation_released` | 签发 ticket 仍是 201；审计的 `grant_kind` 不为 `NULL`（ticket 分支真的被走过）；`SELECT state,count(*) FROM port_allocations WHERE hostname='<preview host>' GROUP BY 1` 同时显示生效行与已释放行 |
| B8 forwardAuth 失败 → 全拒 | 停掉 portal（或把 forwardAuth 地址指到不通的地方）后访问 preview | Traefik **拒绝**（典型是 503），**请求没打到上游** | 上游 whoami 没有访问记录（access log 不涨）+ 客户端拿到的不是来自上游的 200 |
| B9 不漏 portal 会话 cookie（贯穿 B1–B8） | 检查 preview 响应与上游 | preview 路径上**任何地方**都不出现 `__Host-fde_session`；上游 dev server 从来收不到 portal cookie | portal §2.7（forwardAuth 永远忽略 portal 会话 cookie） |

**C. 内部 API token（P1；契约 = portal §9.1/§9.2 + topology §5.2 链路 ③）**

| 用例 | 命令 | 预期 | 通过判据 |
|---|---|---|---|
| C1 没有 token | `curl -s -o /dev/null -w '%{http_code}' -X POST https://station.<base>/api/internal/claim` | `401`（`token_invalid`） | 401 |
| C2 token 不对 | `-H 'Authorization: Bearer WRONG'` | `401`（`token_invalid`） | 401 |
| C3 token 被吊销 | 用已吊销 / 已被替换的 `api_tokens` 容器令牌 | `401`（`token_revoked`） | 401 |
| C4 来源不在 `ipAllowList` | 从**非 FDE 精确子网**访问内部 API（例如宿主的外部网络 / 另一个 bridge，或同一 /16 但不同 /29 里的容器） | Traefik `403`（被 ipAllowList 拦，**到不了 portal**） | 403，且 `audit_log` 里什么都没落（portal 没收到它） |
| C5 伪造/重复的 `X-Forwarded-For` 不影响来源判定 | 从白名单外 `-H 'X-Forwarded-For: 10.200.1.2'` 访问内部 API | 仍是 403（来源按 remote address 判，topology §5 通用约定） | 403（XFF 改变不了判定） |
| C6 越界 run（token 对，但 run 不属于这个 FDE） | 拿 alice 的 token 写 bob 的 run | `403`（`run_ownership_mismatch`）或 `404`（不泄露存在性） | 403/404（portal §9.13） |
| C7 会话 cookie 调不动内部 API / token 调不动公开 API | 交叉调用 | 两套鉴权方案不可互换（portal §9） | 各自 401/403 |

### 3.3 文件物化（守住不变式 3；契约 = user-space §4/§5/§6/§7/§8）

> 契约依据：user-space §5.1（原子写）、§5.3（manifest 提交点）、§5.5（幂等序列化）、§6.1/§6.2（UID/权限）、§7.3（磁盘满 / 权限错误）、§8（重建幂等）。测试用**临时目录注入**（§2.1），绝不碰真实的 `/docker`。

| 用例 | 动作 | 预期 | 通过判据 |
|---|---|---|---|
| M1 原子写（看不到半截文件） | 物化期间并发读目标文件（临时段） | 读者要么看到**旧的完整文件**，要么看到**新的完整文件**，绝不会看到半截/空文件（同目录 tmp+rename，user-space §5.1） | 多次并发读，sha256 恒等于旧的或新的，没有中间态 |
| M2 跨文件一致性（manifest 提交点） | 一次物化批次同时改 `ports.json`+`manifest.json`，读者在两次 rename 之间读 | 读者发现 sha256 不匹配 → 重读并收敛到同一代（user-space §5.3） | 最终读到的 `ports.json.generation == manifest.generation` |
| M3 manifest generation 单调 + 内容不变就不自增 | 对同一份 DB 快照重物化 | generation 不变，文件逐字节相同（user-space §5.5/§8.2） | 两次输出的 sha256 相等 |
| M4 权限/属主 | 物化后 `stat` | 平台文件 root:root `0644`/`0444`（manifest `0444`）；workspace 目录 `erix`(1000) `0770`（user-space §6.2，**无 setgid**；代码传 `2770` 但落盘是 `0770` —— 成因与「为什么不是缺陷」见该节「为什么是 `0770` 而不是 `2770`」，issue #273） | 逐项匹配 |
| M5 容器重建后重物化幂等 | 触发一次全量重物化（user-space §8.1） | 内容不变 → 不重写，generation 不变（§8.2） | 文件 mtime 不变 + sha256 不变 |
| M6 磁盘满（ENOSPC） | 在临时写入里注入 ENOSPC | 不写半截文件、保留上一版、标 `failed` + code=`disk_full` + 把告警状态写进数据库（user-space §7.3） | 上一版文件完好 + 失败状态可查 |
| M7 权限错误（EACCES/EPERM） | 目录属主设错 / 挂载只读 | 立刻告警 code=`permission_denied`，靠低频对账重试，不做高频盲重试（user-space §7.3） | 告警状态可查 |
| M8 路径被篡改（symlink） | 把 `.erix` 目录换成一个 symlink | 拒写 + 告警 `materialize_path_tampered`（user-space §6.3/§7.3） | 不跟随、不写入、有告警 |
| M9 读取方必须走 manifest（硬规则） | worker/agentd 裸读 vs 校验读 | 禁止裸读（user-space §5.4）；实现必须「先 manifest → 校验 sha256 → 再使用」 | 代码评审断言（没有裸读路径） |

> M6/M7/M8 的「告警状态」：告警**通知渠道**是 P2+ 的延后项（user-space §7.3），但 `failed` + code 是物化器写进数据库的事实，P1 就可查。断言「状态落库了」；不要求「收到了邮件/IM」。

### 3.4 崩溃恢复 / 幂等（守住不变式 3；契约 = runner §6/§7/§9 + schema.sql + model §2.8）

> 契约依据：runner §6.4/§6.5（崩溃路径）、§7.3/§7.5/§7.6（事件幂等 / spool / run_end）、~~§9.5（revision CAS）~~ —— 已退役（issue #640）；schema.sql §5（`run_events.client_event_id` 唯一）、§8（`run_queue` lease 字段）；~~§5（快照表单行，表名见冻结基线）~~（被迁移 `0041` 删除，issue #640 ⇒ 恢复面只剩 `transcript_rounds` + `transcript_recovery_rows`）；model §2.8（Plan B 恢复流程）。

| 用例 | 动作 | 预期 | 通过判据 |
|---|---|---|---|
| R1 kill agentd | `docker kill fde-alice`（agentd = 容器主进程） | Docker `unless-stopped` 把它拉起来；心跳丢 3 次（45s）→ 90s lease 过期 → 重新认领（`resume:true`）→ ~~从检查点恢复~~ **从账本恢复**（`transcript_rounds` + recovery rows；快照路径随 #640 一起没了）（runner §6.4） | run 未达终态前，在同一个 run_id 下被重新认领；`run_queue.attempts` +1；`resume=true` |
| R2 kill worker | 只杀 worker 进程（agentd 还活着） | agentd `release`（`worker_crashed`）→ 立即重新认领（`attempts++`、`resume:true`）（runner §6.4） | 同上，但 release 由 agentd 发起 |
| R3 容器重启（整容器） | `docker restart fde-alice` | 新 agentd 扫描 spool → 重传未 ack 的事件 → 重新认领并续跑（runner §7.5/§6.4） | spool 不丢（在 HOME bind-mount 的持久卷上）+ 事件既不重复也不丢 |
| R4 重复批次（同一 `client_event_id`） | 重发同一个 U3 批次 | `INSERT ... ON CONFLICT (run_id, client_event_id) DO NOTHING`，响应是 `stored < requested count`、`200`，不产生重复事件（schema.sql §5 + portal §9.4） | `run_events` 里那条 `client_event_id` 恰好一行 |
| R5 乱序批次 | 把 attempt N 与 N+1 的批次乱序重发 | 逐事件幂等去重；`seq` 按到达顺序赋值且**单调递增**（自 #502 起**允许空洞**：流层记录不占号 + 重复投递会烧号）；run 内的逻辑顺序由 `client_event_id` 的 `(attempt,count)` 编码（runner §7.3） | 没有重复行 + `seq` 单调递增（**不要求连续**） |
| ~~R6 旧 revision 的检查点被拒（CAS）~~ | **已退役（issue #640）**：U8/U9 端点被删 ⇒ 打它们返回 `404 not_found`（回归断言在 `portal/test/http-runstate.test.js`） | ~~`409 checkpoint_stale`~~ | — |
| ~~U-旧 `saveRunState`/`loadRunState` + S-旧 `saveSessionRunState`/`loadSessionRunState`（`/runstate*`）~~ | **已退役（issue #1347 切片 B）**：六个 `/runstate*` 端点，带合法内部鉴权去打，必须返回 `404 not_found`（**不是 500/405**）；判据在 `portal/test/http-runstate.test.js`；四个 store 方法 `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 已从 runner 契约面移除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP | ~~`204` / `409 lease_lost` / `run_state_status_corrupt`~~ | — |
| R7 过期 lease 回收 + `claim_token` 围栏 | 让 lease 过期（不续期）→ 另一个 agentd 重新认领 → 旧 agentd 来写 | reaper 回收 lease；带旧 `claim_token` 的任何写入 → `409 lease_lost` / 心跳 `lease_lost`（runner §4.2/§6.4） | 旧写入被拒且不污染 DB |
| R8 spool 满 | 把 spool 配额填满（每 run 256MB / 每容器 1GB ⚠️）并把内存队列也填满 | 事件不被静默丢弃，run 显式变成 `spool_full`（可重试）（runner §7.5 + portal §6.4） | run 的失败 code = `spool_full` |
| R9 spool 损坏（撕裂写） | 把最后一行弄成不完整 | 扫描截断到最后一个完整换行，丢掉不完整的尾行并告警（runner §7.5） | 不崩、不重传半截行、记一条告警 |
| R10 `run_end` 的唯一生产者 | 跑完一个 run | `run_end` 事件**只由 portal 在 U2 终态事务里合成**（worker 不经 U3 发 run_end，runner §7.6）；该事件的 seq 是该 run 的最大值 | 该 run 在 `run_events` 里恰好一条 `type='run_end'` 行，且其来源是 U2 终态事务 |
| R11 终态屏障 | 终态之后再写 U3/run-state | `409 run_terminal`（portal §9.6/§9.13） | 终态之后不再有任何写入 |

### 3.5 路由发布（守住不变式 2；契约 = topology §5/§8 + schema.sql `route_outbox`/`route_revisions` + model §2.5）

> 契约依据：topology §8「路由发布预算与收敛机制」（debounce / 原子替换 / 失败保留上一版 / reload SLO），§5（每条分配一个 router+service）；schema.sql §9（`route_outbox` 状态机 + `route_revisions` head）；model §2.5。

| 用例 | 动作 | 预期 | 通过判据 |
|---|---|---|---|
| T1 `route_outbox` → Traefik 动态配置端到端 | 写一条 outbox 行 → reconciler 消费它 → 检查 file provider 文件 | 生成一个 `fde-<name>-<port>` router+service（backend = 容器 IP:端口），file provider reload（topology §5/§8） | 配置文件里含有预期的 router/service，且 Traefik 生效（`curl` 经 Traefik 打到假货容器） |
| T2 debounce / 批次合并 | 在 200ms 窗口内连续写多条 outbox 行 | 同批 revisions 聚合起来一次生成整份配置，而不是逐行 reload（topology §8） | reload 次数 < outbox 行数（日志/计数器断言） |
| T3 原子替换 + 失败保留上一版 | 生成到临时文件 → schema 校验 → `mv`；注入一次校验失败 | 失败时保留上一版文件（不回退成空/半截）；`attempts < max` 回到 `pending` 并带退避重试（topology §8 / model §2.5） | 失败后旧配置仍然生效 + outbox 行回到 `pending` |
| T4 过期 revision 被丢弃（latest-wins） | 同一聚合迟到的旧 revision 行 | `revision < head` 被丢弃、不发布（schema.sql §9 注释 + model §2.5） | 不会产生过期版本的路由 |
| T5 过期 tombstone 被丢弃 | 同一聚合的旧 `op='delete'` tombstone 迟到 | 被丢弃（latest-wins） | 已经 upsert 的生效路由不会被过期 tombstone 误删 |
| T6 孤儿 processing 被回收 | 造一条 `state='processing' AND lease_until < now()` | reaper 把它回收到 `pending`（attempts+1）（schema.sql §9 注释） | 不会死锁，回到可发布 |
| T7 `active` 触发器不重发布路由 | forward-auth 放行触发 `allocated→active`（spec §8.6） | 这次升级不写 outbox、也不重发布路由（spec §8.6「不触发路由重发布」） | 没有多余的 outbox 行 / 没有 reload |

### 3.6 API 契约（内部 U1–U12；契约 = portal §9 + runner §4/§5 + schema.sql）

> **本文不重新定义契约**：U1–U12 的请求/响应/错误码以 portal §9.2–§9.13 为唯一事实来源（runner §4.2 同源）。这里给的只是「契约测试怎么接线，以及每个端点必须测哪些码」。

#### 3.6.1 错误码统一（400 vs 422 的结论）

内部通道与公开端点的 `validation_failed` **统一为 `400`**（portal §9.13「✅ 已统一」+ §1.2 收尾）。契约测试必须显式断言：

| 断言 | 预期 |
|---|---|
| payload 非法 → | `400 validation_failed`（**绝不用 422**） |
| 资源不属于自己 → | `403 run_ownership_mismatch` 或 `404`（不泄露存在性，portal §1.2/§9.13） |
| token 不对/被吊销 → | `401 token_invalid` / `401 token_revoked` |
| lease 不匹配 → | `409 lease_lost` |
| 终态之后写入 → | `409 run_terminal`（幂等命中算成功，portal §9.13） |
| ~~旧 revision 的检查点 → `409 checkpoint_stale`~~ | **已退役（#640）**：`checkpoint_stale` 在本机任何路径都不再产生（表与端点都没了）；旧 agentd 打它会拿到 `404 not_found` |
| 5xx / 网络 → | 不设上限的指数退避重试（在 agentd 侧，portal §9.13/§4.5） |

#### 3.6.2 U1–U12 契约测试矩阵（最小必测集）

> 以 portal §9 各端点的「错误」表为准；下表是**每个端点必须覆盖的幂等/错误分支最小集**，逐行落成 `node --test` 用例（打真 HTTP 或进程内桩，见 §2.1/§2.2）。

| 端点 | 必测的幂等 / 错误分支 |
|---|---|
| U1 claim | `400`（capacity/hold_ms 越界）、`200`/`204`（长轮询）、重新认领条件（lease 过期 / attempts<max / user_id 路由，portal §9.3） |
| U2 state | 合法迁移表逐行 + `409 invalid_transition` + 重复终态同 payload `200`（`idempotent:true`）/ 不同 payload `409 run_terminal`（portal §9.6） |
| U3 events | 空批次 `200 {stored:0,seq_first:null,seq_last:null}`、重复批次 `stored < requested count`、`400`（超限 / 非对象 payload / 格式错），终态 `409 run_terminal`（portal §9.4） |
| U4 heartbeat | 逐 run lease 续期 `renewed` / `lease_lost`（reason 取值）、靠 `401 token_revoked` 吊销（不是 200 `revoked:true`，审计 #34 F-C）、`stop_run_ids` 兜底（portal §9.5） |
| U5 transcript | 同轮同 body `200 {inserted:false}` / 不同 body `409 round_conflict` / 不同 dedupKey `409 round_conflict`（portal §9.7） |
| U6/U7 load/recall | 分页 `next_cursor`（U6 的 run 作用域 = 轮号；S1 的 session 作用域 = 不透明串 `<round>:<append_seq>`，portal §9.8b），U7 的 `501 not_implemented` 降级（P1 可以返回 501，portal §9.7）。⚠ 旧文案里列的 `400 response_too_large` **并不存在**（`grep -rn response_too_large portal/src` 零命中；读侧没有大小闸，见 portal §9.7 的更正） |
| ~~U8/U9 checkpoint~~ | **已退役（#640）**：四个 `/checkpoint*` 端点，带合法内部鉴权去打，必须返回 `404 not_found`（**不是 500/405**）；判据在 `portal/test/http-runstate.test.js`；表被迁移 `0041` 删除，真库用例在 `portal/test/migrate-fresh-db.test.js` |
| ~~U8′/U9′ `/runs/:runId/runstate*` + S5/S6 `/transcript/:key/runstate*`~~ | **已退役（issue #1347 切片 B）**：erix-agent ≥ 0.42 不再读写 run-state ⇒ 端点删除并返回 `404 not_found`；**U2 `PUT /runs/:id/state`（`setRunState`）保留**——它是 `runs.status` 的唯一权威写入口，且 `runs.run_state` 继续承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach` | ~~`204` / `400 validation_failed`~~ | — |
| U10/U11 approvals | 重复创建返回原 ticket `200`、迟到的决策 `409 approval_expired`、U11 轮询（portal §9.10） |
| U12 release | `requeued`/`failed_max_attempts`/`cancelled` 三个分支 + 重复 release 幂等 + `409 lease_lost`（portal §9.11） |

#### 3.6.3 与 `erix-agent` 的 `contract-tests` 集成

> 契约锚：runner §1.3 "契约测试 | `erix-agent/contract-tests` | `package.json:23-27` exports；`test/contract/index.js` 导出 `transcriptStoreContract` / `modelConfigProviderContract`"。**这个包只导出 `.` / `./tools` / `./contract-tests`**，深路径导入会被 `ERR_PACKAGE_PATH_NOT_EXPORTED` 拒。

集成步骤（**本文此前那句「当前 `erix-agent` 尚未安装」已过期**；261128 现验：根 `package.json` 与 `runner/package.json` 都把 `erix-agent` 钉在 `0.34.0`（当天 bump，#895；写这句时是 0.33.0），且三套契约用例已在跑 ⇒ §5 表里第 4 行同步修正；下面的命令作为「升级后重新验一遍导出面」的可复现配方保留）：

```bash
# 1) 安装并钉版本（**版本钉法以现读 `package.json` / `runner/package.json` 的 `erix-agent` 字段为准**；本文不硬写版本号，spec §14/§13.2）
ERIX_AGENT_VERSION="$(node -p "require('./package.json').dependencies['erix-agent']")"
npm install "erix-agent@$ERIX_AGENT_VERSION"

# 2) 校验导出面（只允许这三个入口）
node --input-type=module -e \
  "import('erix-agent/contract-tests').then(m => { console.log(Object.keys(m).sort().join(',')); })"
# 预期输出里含有：transcriptStoreContract,modelConfigProviderContract（261128 在 **0.34.0** 上现读：这个子路径共导出 12 个契约，两个名字都在其中 ⇒ 预期成立；0.33.0 同法实测也是 12 个且清单逐字未变；`erix-agent/tools/jail` 仍报 `ERR_PACKAGE_PATH_NOT_EXPORTED`）

# 3) 深路径导入必须被拒（反向断言）
node --input-type=module -e \
  "import('erix-agent/tools/jail').then(() => process.exit(1), e => { console.log(e.code); process.exit(e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' ? 0 : 1); })"
# 预期输出：ERR_PACKAGE_PATH_NOT_EXPORTED（退出码 0）
```

集成落点（**每项标「已集成 / 未集成」，判据是仓内读到的 import 点，不是本文的意图**）：

- **store adapter 契约测试**（✅ **已集成**：`runner/test/store-contract.test.js` 与 `portal/test/transcript-store.test.js` 都 `import { transcriptStoreContract } from 'erix-agent/contract-tests'`）：用 `transcriptStoreContract` 跑**本平台的 HTTP store adapter**（实现 `TranscriptStore` 当前的方法，映射到 portal 内部 U5–U7 与 run-state 端点；**U8/U9（run 快照）已随 #640 退役**，runner §9.1）。跑法：起一个实现这些端点的进程内桩（§2.1 假货），把 adapter 指向那个桩，让契约测试逐方法断言。**这验的是「我们的 adapter 满足上游 store 接口语义」，不是 portal 的业务逻辑**。
- **config provider 契约测试**（❌ **未集成 ⇒ 真实缺口**：`grep -rnw modelConfigProviderContract` 在 `portal/`、`runner/`、`test/` 的全部 `*.js`/`*.mjs`/`*.ts`/`*.vue` 文件里**0 命中**；它只被本文与 [`design/runner-integration.md`](design/runner-integration.md) §1.3 的表格点名（文档里的提及数随本文自身编辑而变，别抄那个数字 —— 判据是上面那条 `grep -rnw`）⇒ 那些地方陈述的是**期望**，不是现状；⚠ 引擎侧**确实有**这个导出，261128 在 0.34.0 上现读的 `erix-agent/contract-tests` 导出面含 `modelConfigProviderContract`（这个子路径有 12 个契约，清单从 0.33.0→0.34.0 逐字未变）⇒ 缺的是**本机没在跑它**，不是上游没有）。要补的内容：拿 `modelConfigProviderContract` 去跑**本平台的物化 `config.json`** 的解析结果（顶层键 `slots` + 占位键 + `endpoint=https://llm.<base>/v1` + `default/audit/fold` 三个槽，user-space §4.3.2）过 `createJsonFileModelConfigProvider` —— 断言三槽可解析、占位键可读（真键由 Traefik 注入，容器内零凭据，runner §11.1）。本机**已经在用**那个 provider（`runner/worker.js` 里 import `createJsonFileModelConfigProvider`），只是没跑上游那套契约 ⇒ 缺口是「装配没被上游语义钉住」，不是「功能没做」。
- **其它已集成的套件**（此前没在这份文档里登记过）：`runner/test/file-tools-contract.test.js` 跑 `fileToolsContract`（issue #228），`runner/test/tool-result-envelope-contract.test.js` 跑 `toolResultEnvelopeContract` ⇒ 判据是这两个文件里的 `import ... from 'erix-agent/contract-tests'`。反例：`engineApiContract` 已不再被本机集成（`portal/src/display-projection.js` 之后，见 `portal/test/engine-upgrade-299.test.js` 里的注记）。
- **CI 集成**：spec §13.2-6 "`erix-agent/contract-tests` 应集成进 CI（长驻宿主机必需）" —— 落点是 `npm test` 的子集（`contract-tests` 目录），随全绿门禁一起执行。✅ 已满足：上面点名的三套套件都在 `node --test` 的根发现面上（`runner/test/*.js` 与 `portal/test/*.js`），随 `npm test`（`ci.yml` step ②）执行。

### 3.7 浏览器验证流程（playwright MCP → 截图 → vision MCP；守住不变式 2，P1 验收主路径）

> 全局 §2.2/§2.3：Playwright MCP 截图 → vision MCP 读图确认。工具名带 `playwright_` / `vision_` 前缀；截图落在 `/docker/playwright-mcp/`（默认实例，宿主路径）。SSE `Last-Event-ID` 断线续传的验收步骤在 §3.7.2。

#### 3.7.1 标准三步浏览器验证

```text
① navigate: playwright_browser_navigate { url: "http://station.localhost:8090" (dev) or https://station.<base> }
② snapshot / interaction: browser_snapshot to confirm elements → browser_click/browser_type/browser_fill_form to walk the flow
③ screenshot + read the image: browser_take_screenshot { filename: "p1-login.png" }
   → vision_playwright_screenshot { path: "/home/node/.playwright-mcp/p1-login.png", question: "Does the page show the login form?" }
   (or read the host path directly /docker/playwright-mcp/p1-login.png: vision_analyze_image)
```

通过判据：vision 返回「预期的 UI 元素/文案/状态出现了」的确认；console 没有致命错误（`browser_console_messages` 按 `error` 过滤）；关键请求成功（`browser_network_requests` 按 5xx 过滤）。

**项目自己的 Playwright 实例不是默认实例——参数名不同**（[measured] 261012；261214 用 `docker ps` 复核容器仍在，MCP 调用当天未复跑）：点击 / 填表用 **`target`**（不是 `ref`），`browser_console_messages` **必给** `level`，`browser_network_requests` **必给** `static`，`browser_take_screenshot` **必给** `scale`（只接受 `css` / `device`）。拿默认实例的参数名去打项目实例（`<project>_playwright`；本机本站那台叫 `erix_station_playwright`）会一路报错。

**P1 验收主链路（对应 spec 的 §15 P1 行）**，每步一张截图 + 一次 vision 确认：

| 步骤 | 断言（vision 读图确认） |
|---|---|
| 登录（本地账号 + TOTP） | 登录表单 → 两步 → 进入项目列表 |
| 建项目 | 表单 → 出现项目卡片（含分配到的端口/URL，取自 `PortAllocation.url`，前端不拼接） |
| 对话 | 发一条消息 → SSE 逐字 / 工具卡片动画（`assistant_delta` → `tool_use`/`tool_result` 卡片） |
| 停止 | 停止后 run 收敛到 `termination.reason="aborted"`，UI 显示为已停止 |

#### 3.7.2 SSE `Last-Event-ID` 断线续传验收步骤

> 契约：portal §5.2（`id` 字段恒等于 `seq`；重连时带 `Last-Event-ID` 重发 seq 大于它的事件；没有 `Last-Event-ID` 的首次连接不重发）。验收分两层：

**API 层（curl，快，可脚本化）**：

> cookie 名随 `COOKIE_PROFILE` 切换（env §10 / portal §2.5）：`prod` → `__Host-fde_session`（`Secure`），`dev-http` → `fde_session_dev`（`Secure=false`）。下面的命令以 `prod` 为例；开发期 http 联调时换成 `fde_session_dev` 并把协议改成 http。

```bash
# 1) 打开 SSE，记录事件 seq（用 curl -N 抓前几行）
curl -sN -H 'Cookie: __Host-fde_session=<token>' \
  'https://station.<base>/api/sessions/<sid>/events' | head -5
# 预期：data 行里含有递增的 seq，id: <seq>

# 2) 断线后带 Last-Event-ID 重连，验证重发
curl -sN -H 'Last-Event-ID: 128' -H 'Cookie: ...' \
  'https://station.<base>/api/sessions/<sid>/events'
# 预期：先把 seq>128 的历史事件全部重发一遍，再切到实时流（portal §5.2 第 2 步）

# 3) boundary: Last-Event-ID > last_seq → 404; less than the archive retention → 410 replay_unavailable (currently not triggered, see portal §5.2 注)
curl -s -o /dev/null -w '%{http_code}' -H 'Last-Event-ID: 999999999' .../events
# 预期：404
```

**浏览器层（playwright + vision，模拟 EventSource 自动重连）**：

```text
① playwright opens the conversation page, using browser_evaluate to create an EventSource('/api/sessions/<sid>/events'),
   collect the received seq into window.__seqs
② use browser_evaluate to disconnect the EventSource (close()), wait 1s then rebuild (EventSource automatically carries Last-Event-ID)
③ browser_evaluate returns window.__seqs, assert: no duplicates, **after the rebuild no already-confirmed seq is lost** (the seq received after reconnect
   are all > the maximum before disconnect). ⚠ **you must not assert "no gaps / seq is continuous"** — since #502 gaps are legal (the stream tier does not consume a number +
   duplicate deliveries burn a number), taking continuity as the criterion is a false red (for the wording see `docs/data/model.md` §1.12 and portal.md §5.1).
④ screenshot + vision confirms "the conversation bubbles are complete, with no missing segments"
```

通过判据：`seq` **单调递增，以 `UNIQUE(session_id, seq)` 作兜底**（**不要求连续无洞**，空洞不是丢事件），重发不丢事件
（重连后从断点之后继续，且不会丢掉已落库的事件），不重复。**客户端不得把空洞当作重连触发器**（portal.md §5.1 的
#25 裁决；#502 之后它是更硬的事实：否则每个有流式输出的 run 都会被误判成丢事件 → 重连风暴）。

---

### 3.8 容器进程模型冒烟（守住不变式 1；契约 = deploy §6.2 + runner §2.4/§11.3）

> 对应 B7（agentd 跨 UID 杀 worker 需要 `CAP_KILL`）、B12（单一 init，不是双 init）与 #1290（worker 必须以**空能力集**运行）。在真机栈起来后跑（起一个 FDE 容器）；本地可用伪造 FDE 镜像（含 `station-agentd` 二进制）预验。

| 用例 | 命令（真机 FDE 容器 `fde-alice`） | 预期 | 通过判据 |
|---|---|---|---|
| S1 单一 init | `docker inspect fde-alice --format '{{.HostConfig.Init}} {{.Path}}'` | `Init=true` 且 `Path` 是 `station-agentd`（**不是** `tini`） | 没有双 init（deploy §6.2/§1） |
| S2 僵尸回收 | 在容器里起一个后台进程并让它退出后：`docker exec fde-alice ps -ef` | 没有 `<defunct>` / `Z` 状态残留 | tini 回收（deploy §6.2 注） |
| S3 跨 UID kill（B7） | 认领一个 run；agentd（UID 1001）在 stop/lease_lost 时向 worker（UID 1002）发 `SIGTERM`→`SIGKILL`；用 `docker exec fde-alice ps -o uid,pid,cmd` 确认 worker 已退出 | worker 进程被终止，退出码合理，没有 `EPERM` 日志 | agentd 以 **ambient** 能力持有 `CAP_KILL`（deploy §6.2 注：`entrypoint.sh` 直接 `exec setpriv --ambient-caps=+setuid,+setgid,+kill`——实现里没有 `prctl(PR_SET_KEEPCAPS)`/`capset()` 这一步；失败就是 `EPERM`，需要切到同 UID/监督进程模型） |
| S4 worker 能力集为空（#1290） | run 在飞时：`docker exec fde-alice sh -c 'p=$(pgrep -f -n "erix/worker.js"); grep -E "^Uid\|^Cap" /proc/$p/status'` | `Uid` 行是 1002，且 `CapPrm`/`CapEff`/`CapAmb` 全零；`CapBnd` 仍是 Docker 交进来的值（实际 `0xe0`） | `spawnWorker` 经 `setpriv --inh-caps=-all --ambient-caps=-all --no-new-privs` 起 worker（deploy §6.2 注 / runner §11.3）。`CapEff`/`CapAmb` 非零就意味着 worker 能 `setpriv --reuid=0 id` 变回容器内 root——那正是 #1290 修掉的实测症状，且 shell 子进程会整体继承。**不要**要求 `CapBnd=0`：收窄 bounding set 需要 `CAP_SETPCAP`，容器没授它 |

### 3.9 P1 对话验收用的 LLM mock 网关（deploy §7.3）

> 集成对话经 LiteLLM 原生的 `mock_response` 验证真实产品路径，不访问真实上游 LLM。

| 用例 | 动作 | 预期 | 通过判据 |
|---|---|---|---|
| L1 请求发出去了 | 经管理台 API 建一个 LiteLLM credential/mock model 并绑到该 FDE；worker 经 Traefik 发 `/v1/chat/completions` | LiteLLM 的原生 mock 响应返回 assistant 消息，run `finished` | 请求走通了真实路由与密钥注入链路 |
| L2 模型白名单 | 用 FDE 虚拟 key 请求一个选中的模型、一个未选中的模型，以及 `/v1/models` | 选中模型 200；未选中模型 403；列表里只含被允许的模型 | WP6 e2e |
| L3 零真实凭据 | 检查 runner 配置、容器环境与 LiteLLM 测试凭据 | FDE 不持有真实上游凭据；测试凭据里不含真实 key | deploy §7.3 红线 |

---

## 4. 验收判定与门禁

### 4.1 「P1 交付完成」的条件

P1 交付完成 = 下面每条同时成立（P1 的历史脉络见 §1.4）：

1. **语法/单元测试全绿**：`node --check` 0 错误 + `npm test` 全绿（§1.2.1/§1.2.2）。
2. **临时栈集成通过**：§2.2 的 `psql -f schema.sql` 在空库上跑通 + 集成测试（DB 约束/路由/物化/lease CAS）通过，且临时资源清理断言通过（§2.2.4）。
3. **P1 真机主链路跑通**：spec §15 P1 行「登录→建项目→对话→工具卡片→停止」经 playwright + vision 跑通（§3.7.1），截图可读，console 无致命错误。
4. **P1 范围的安全回归通过**：§3.1 里本地可跑的 N1–N3/N6 + §3.2 C（内部 token）+ §3.4 R4/R7/R10/R11 在真机上通过（R6 已随 #640 退役 ⇒ 不再是待办项，判据见那条 §3.4 行；§4.2 认定为「必须真机」的项目；N4 属于 P2）。
5. **契约测试已接线**：§3.6.3 的 `erix-agent/contract-tests` 跑通（store adapter ✅ 已接线；config provider ❌ **未接线 ⇒ 这一条今天只满足一半**，判据与要补的内容在 §3.6.3 的「接线落点」），且深路径导入被拒的反向断言通过（✅ 当前可复现：`node --input-type=module -e "import('erix-agent/tools/jail').then(()=>process.exit(1),e=>console.log(e.code))"` ⇒ `ERR_PACKAGE_PATH_NOT_EXPORTED`）。

> ⚠️ **P1 是否包含 preview/真实 LLM（待决策者确认）**：按 deploy §7.2 已定 **P1 排除** preview iframe、多 FDE，以及**真实 LLM 网关**（属于 P2/P3）；**P1 对话验收用 mock 网关、零真实凭据（deploy §7.3 + §3.9）**。因此：
> - **若按「P1 排除 preview/真实 LLM」**（当前文档的定稿立场）：§3.2 B（preview ticket）、§3.1 N4 的「多 FDE」完整版，以及真实 LLM 注入（topology §4-L7）**都不属于 P1 验收**，属于 P2/P3；P1 只需保证单点「未部署的 preview 路由 = fail-closed」（`*.fde.<base>` 没有路由 → 404/不可达），对话路径用 §3.9 的 mock 断言。
> - **若决策者改判「P1 包含 preview」**：把 §3.2 B 与 §3.5 T1（preview 路由端到端）提进 P1 验收，并要求先签核 preview ticket 的 TTL（60s ⚠️）与 preview 会话（服务端 `expires_at`）的 TTL（15min ⚠️）（portal §2.8 ⚠️）。**若「P1 包含真实 LLM」**：把 topology §4-L7 的真实 LLM 注入验收（A 子网拿到 alice 的 key / B 子网拿到 bob 的 key / 伪造的 Authorization 头被覆盖 / 无匹配来源 404，topology §10 证据 8）提进 P1，且需要一个真实 LLM 网关（LiteLLM）—— 这会引入「真实 LLM 配额」依赖（§5），决策者必须明确接受。

### 4.2 哪些测试必须在真机上跑（只靠单元测试不够）

| 类别 | 为什么必须真机跑 | 落点 |
|---|---|---|
| §3.1 网络隔离（N1–N3/N6） | 验证 docker 网络 / 宿主防火墙的真实行为，单元测试模拟不了 | N1–N3/N6 本地开发可跑；N4 属于 P2；N5 [measured] 在目标环境 |
| §3.2 鉴权（B/C） | Traefik forwardAuth/ipAllowList/XFF 是真实中间件行为 | 真实 Traefik + portal 栈 |
| §3.5 路由发布（T1–T3） | file provider + reload 是真实 Traefik 行为 | 真实 Traefik |
| §3.7 浏览器验证 | 渲染 / SSE 断线续传是真实浏览器行为 | Playwright MCP + vision MCP |
| topology §6.1 验收矩阵完整版 | 目标环境的宿主服务事实（gitea/mssql/portainer） | **在目标环境 [measured]，逐项打勾**（topology §6.1） |

**只靠单元测试就够的**：纯逻辑（§1.2.2）—— 除 seq 分配的 SQL 语义外的纯函数、幂等键格式、hostname 语法、revision CAS、manifest 校验、exposure 矩阵判定、错误码映射。

### 4.3 失败时的处理（拦下合并 vs. 开 issue）

| 失败类型 | 处理 |
|---|---|
| **语法 / 单元测试失败** | **拦下合并**（全局 §3.2 硬门禁） |
| **集成测试失败**（DB 约束 / CAS / 幂等 / 清理残留） | **拦下合并**（破坏不变式 3） |
| **安全回归失败**（§3.1 N1–N4，§3.2 B/C，§3.5 T1–T3） | **拦下合并**（破坏不变式 1/2，安全红线） |
| **契约测试失败**（erix-agent contract-tests） | **拦下合并**（store/config 与上游不兼容 = 引擎跑不起来） |
| 已知的外部依赖缺失（LLM 配额、目标环境出口策略、DNS-01） | **开 issue + 显式标 [unverified]**，不做假通过（§5） |
| `⚠️ 待决策者确认` 的参数未签核（TTL/容量/spool 配额 等） | 按文档当前意向值接受 + **开 issue 给决策者**，不拦合并（参数是意向值，不是正确性缺口） |
| 非关键 UI 瑕疵（vision 读出的一处布局小问题） | **开 issue**，不拦（但「主链路跑不通」仍然拦） |

---

## 5. 已知不可测 / 尚未测（避免假通过）

| # | 事项 | 为什么还没测 | 处置 |
|---|---|---|---|
| 1 | **真实 LLM 配额 / 调用**（P3） | 需要真实 LLM 网关 + 上游配额；P1 对话用的是**无真实凭据的 mock/测试网关**（deploy §7.3，容器里仍只有占位键 + `endpoint`，没有 `LLM_DEV_*` 变量） | P1 用 mock/占位来断言「请求发出去了、错误码映射（`rate_limited`→429、`checkpoint_failed`）正确」（§3.9）；真实配额在 P3 接受 |
| 2 | **目标环境网络策略（出口管控）** | 外部依赖（安全团队，issue #3），本地 dev 机没实现 | N5（FDE→internet）[measured] 在目标环境；「改 endpoint 不起作用」（P3 验收）依赖安全团队的策略，未实现时降级为审计 + 告警（spec §11.4） |
| 3 | **由 LLM 注入的真实虚拟 key 会覆盖伪造的头**（topology §4-L7/§10 证据 8） | 只有到 P3 才部署 `llm-gateway` + LLM 注入路由（deploy §7.2） | 属于 P3 验收；P1 不测（不做假通过） |
| 4 | **config provider 契约没跑**（`modelConfigProviderContract` 在本机 0 个使用方） | 引擎侧**确实有**这个导出（截至 261128，现读 0.34.0 的 `erix-agent/contract-tests` 导出面含它；0.33.0 也含它），但本机没有任何测试用到它 ⇒ 本文此前写的（「`erix-agent` 依赖未安装」）已过期（根与 `runner/package.json` 都钉 `0.33.0`；`transcriptStoreContract` / `fileToolsContract` / `toolResultEnvelopeContract` 三套已在 `npm test` 面内跑） | 显式标 **[unverified]**：补上「跑物化 `config.json` 的 config provider 契约」之后才能算「测过」（落点与判据 ⇒ §3.6.3）；不要让「别的套件是绿的」冒充这一条是绿的 |
| 5 | **preview ticket / session grant 的服务端 TTL [measured]**（60s/15min ⚠️） | 参数待决策者确认（portal §2.8） | 签核后按值实测；签核前只测「过期即被拒」这个方向性断言，不测具体秒数（PR #998 的真机腿在 60s 压力窗口上 [measured] 了两个方向：闲置到 TTL → `401 preview_session_expired`；期间每次放行都会把 `expires_at` 刷成 now+TTL） |
| 6 | **完整的多 FDE 隔离**（30-FDE 规模） | P2（deploy §7.2「multi-FDE」）；P1 是单 FDE | P1 只测「单 FDE + 假货容器」的拓扑隔离；30-FDE 规模 / 批量下线属于 P2 |
| 7 | **DNS-01 / 真实证书 / VPN-only / 公网可达**（env §1/§2/§3 🕓 部署期） | 部署期事项，P1 开发不需要 | 开发期用 hosts/localhost 变通 + 自签/http；部署期按 env §9 逐项探测再 [measured] |
| 8 | **告警通知渠道**（邮件/IM） | 延后到 P2+（user-space §7.3 / spec §14） | 只断言「告警**状态**在库里可查」，不断言「收到了通知」 |

> 原则（写作纪律）：**上面所有条目都显式标 [unverified] / 延后，绝不写成「已通过」** —— 尤其是 §3.1 N5 与 §5-3（LLM 注入）这类需要目标环境 / 真实网关的用例。

---

## 6. ⚠️ 待决策者确认

### 6.1 本文待决策者确认的条目（按文档当前意向写，不发明新值）

| # | 事项 | 当前意向（引用） | 影响 |
|---|---|---|---|
| 1 | P1 是否包含 preview/真实 LLM | 排除 preview/真实 LLM；对话验收用 mock 网关（deploy §7.3） | §4.1 分支 |
| 2 | preview ticket TTL / preview 会话（服务端 grant）TTL | 60s / 15min（`expires_at` 闲置滚动；自 #997 起 cookie 不带 `Max-Age`）（portal §2.8 ⚠️） | §3.2 B，§5-5 |
| 3 | lease / 心跳 / 事件批 / 背压 / spool 配额 / 容量 | 90s/15s/250ms·2KB/10000·4MB/256MB·1GB/4（env §11.1 + runner §15 ⚠️） | §3.4 R7/R8 |
| 4 | 物化器 outbox 是复用 `route_outbox` 还是新增表 | ✅ 已定稿：新增 `materialize_outbox` + `materialize_revisions`（A7，不复用 `route_outbox`，schema.sql §9 / model §1.22） | §3.3 物化测试 outbox 的落点 |
| 5 | argon2id 参数 / 密码长度 / TOTP 强制 | `m=19MiB,t=2,p=1` / ≥12 / 强制（portal §2.9.4 ⚠️） | §3.2 A |

---

## 7. 交叉引用

| 主题 | 位置 |
|---|---|
| 全局测试 / 浏览器约定 | [`~/projects/AGENTS.md`](../../../projects/AGENTS.md) §2.2/§2.3/§3.2 |
| 总规格（分期 / 不变式） | [`fde-platform.md`](design/fde-platform.md) §15 / §8 |
| 网络隔离与验收矩阵 | [`topology.md`](design/topology.md) §5.1/§6.1/§7/§8/§10 |
| 鉴权与 preview ticket/cookie | [`portal.md`](api/portal.md) §2.5/§2.7/§2.8/§5 |
| 内部端点 U1–U12 | [`portal.md`](api/portal.md) §9；[`runner-integration.md`](design/runner-integration.md) §4 |
| 文件物化契约 | [`user-space.md`](design/user-space.md) §4/§5/§6/§7/§8 |
| 崩溃恢复 / 幂等（~~/checkpoint~~ 已随 #640 退役） | [`runner-integration.md`](design/runner-integration.md) §6/§7/§9；[`model.md`](data/model.md) §2.8（§1.11/§2.9 是历史文案） |
| 路由发布 / reconciler | [`topology.md`](design/topology.md) §5/§8；[`schema.sql`](data/schema.sql) §9；[`model.md`](data/model.md) §2.5 |
| P1 部署范围 / 防火墙 / 迁移 | [`deploy-contract.md`](design/deploy-contract.md) §3/§4.4/§7/§8 |
| 部署变量 / 运行时参数 | [`env.md`](env.md) §0/§5/§10/§11 |
| 上游契约测试 | [`runner-integration.md`](design/runner-integration.md) §1.3/§16 |
