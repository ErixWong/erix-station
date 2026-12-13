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

> **前端门禁也只有一条命令**（#862 返工）：`npm run check:frontend`（根 = `typecheck` + `vitest`；脚本内部已经做了 `env -u NODE_ENV`）。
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
> `:668-671`；`prompts-effective` 的负向 `POST` 与写/重置 `PUT`（`:317`、`:327`、`:345`）挂在 A1–A3 上，未具名时
> `gather()` 在 `:220-271` 记录原因并返回 ⇒ 三者都跳过。**别被日志骗了**：输出里那两行
> `清理没成功（不影响判据）：docker exec psql: could not connect to server` **不是**真实的 DB 连接，它们是假的 `runPsql`，
> 由 `:925`/`:931` 两个纯判定用例注入（`boom` 抛的正是这句话）。
>
> **所以这条门禁证明的是**：集成脚本里的**纯判定断言**没有过期。**它不证明任何依赖有效凭据的功能腿跑过**
> （未认证的 H0 与 `/api/health` 仍会跑，那是另一回事）。要验证功能腿必须具名 `E2E_UI=1` / `E2E_HTTP=1`。
#### 1.2.3 集成（临时栈）

临时栈的起停命令在 §2.2。集成测试由 `node --test` 或独立脚本驱动，但**必须**满足 §2.2 的隔离与清理约定；判定 = 测试进程退出码 0 + 临时资源（容器/网络/数据卷）已清理完毕（§2.2.4）。

> **另一个集成层：活栈 e2e（不新起隔离栈）** —— `portal/integration/version-surface-e2e.mjs`（`npm run test:integration:version`）与 `portal/integration/seat-content-e2e.mjs`（`npm run test:integration:seat`）验证的是**本机活着的这套栈**（admin 入口 `E2E_UI_BASE` 默认 `https://admin.fde.erix.vip:9443`；密码从 `~/.config/` 下 `mcp/creds/` 里的开发密码文件读取（AGENTS §4 的凭据目录约定；新路径优先，旧路径兜底；文件名与轮换在冷层 `~/projects/docs/station-dev-machine.md`；env `ADMIN_PASSWORD_FILE` 可显式点名以覆盖）；HTTP 腿总是跑，浏览器腿只在具名时跑：`E2E_UI=1 npm run test:integration:seat`（playwright 容器缺失则跳过 —— 不计为红）；具名（`E2E_UI=1` 或 `E2E_HTTP=1`）却找不到密码文件 ⇒ 脚本退出 1，不许静默全跳去捞 rc=0（假通过）；未具名时仍允许跳过。同族还有一个：`portal/integration/prompts-effective-e2e.mjs`（`npm run test:integration:prompts-ui`）验证 admin 控制台「prompts」页的**生效面**（读生效面 DTO 的形状与两本台账 + 三个负向 + 保存/重置后追加一段盯「先不一致、再收敛」；它写开发库 ⇒ 两条腿都只在具名时跑：`E2E_UI=1 npm run test:integration:prompts-ui`；未具名整体跳过到 rc=0；具名却缺密码文件或 playwright 容器 ⇒ 退出 1）。`portal/integration/llm-usage-e2e.mjs`（`npm run test:integration:llm-usage`）是同一约定下第三个活栈脚本，验证「周期 / 用量」列与批量 key 用量端点：HTTP 腿（无凭据 401、`spend_scope` 自洽、响应从不带 key、quota 往返并当场拆除）总是跑；浏览器腿只在具名时跑（`E2E_UI=1`），钉住页眉列名、用量单元格的 data-test 生效且不留加载态、lifetime 灰字整页不得渲染成 `本周期`、周期 hover 用完整词、无裸 i18n key、以及金额格式化；当活栈跑的是改动前镜像（端点 404、前端没有该列）时按环境形状跳过，不计为红。`portal/integration/user-usage-e2e.mjs`（`npm run test:integration:user-usage`）是同一约定下又一个活栈脚本，验证**用户面**：HTTP 腿（无凭据 401、`llm-quota` 8 个键与 key 红线、`llm-usage` 6 个键与 `days` 校验、越界参数被忽略、admin 不带 `fde_name` 返回 400、lifetime quota 往返当场还原并睡过 30s 端点缓存）总是跑；浏览器腿只在具名时跑（`E2E_UI=1`），钉住用户名后紧跟的顶栏徽标、周期文案带完整词 hover、弹窗的已用量/进度条/30 天图、按钮与 Esc 都能关、顶栏不折行，以及每种语言各存一张截图；当活栈跑的是改动前镜像（端点 404、前端没有徽标）时同样按环境形状跳过，不计为红。还有一个常驻纯 UI 腿 `portal/integration/admin-locale-e2e.mjs`（`npm run test:integration:locale`），验证 admin 控制台语言切换 + 经同站 cookie 跨主机共享的语言偏好（在 admin 控制台切到英文后，同一浏览器 ctx 的用户面也应是英文 —— 这正是 #804 要修的故障）；同样浏览器腿只在 `E2E_UI=1` 时跑，密码走上面那个凭据目录（同一约定，坐标不复述）；但这条腿**一旦具名就是硬性要求**：具名却环境没就绪（缺密码 / `docker 不可用` / 容器没起 / 容器里没有 playwright 模块 / 入口 `net::` 不可达）一律判红，要退回跳过必须显式传 `E2E_UI_SOFT=1`（逃生舱）。同一次运行里还有一条**账号级语言偏好**腿（#828 P3，判定正文）：另开一个 ctx、用另一个开发脚本账号（名字来自冷层；密码是上面同一凭据目录里的另一个文件，env `E2E_FDE_PASSWORD_FILE` 可点名）—— 在**用户面**点顶栏切到英文必须真的发出 `PATCH /api/me/locale`（用同时匹配 method + URL + 请求体里那个值的请求监听器钉住；只有 UI 变了不算），然后清掉该 origin 的 cookie 与 `localStorage` 并回读确认真清了（残留算红不算绿：否则「重登后仍是英文」可能被残留骗过去），随后**什么都不点**重新登录：顶栏文案应直接是英文，且两个载体都被账号值重新填充；`finally` 里的清理把该账号的 `locale` 还原为 `null` 并回读确认（别把开发账号留在英文态）。**容器内装的构建产物是共享的**：验证时你把本地构建产物换进静态目录，并行会话随时可能把它换成另一份（#804 [measured] 就被覆盖过一次，探测当场报 "the top bar has no language control"，看着像回归，其实是有人在换包）⇒ 换完先把自己的 `dist/index.html` 的 md5 与 `curl … <admin entry>/ | md5sum` 对上，再跑浏览器腿；读数与本地构建不一致时，**先怀疑包**，不要先改代码。#817/#818 还有一个：`portal/integration/admin-nav-cols-e2e.mjs`（`npm run test:integration:admin-ui`）验证 admin 控制台的**导航腿**（#818：分组侧栏的 15 个链接 / 6 个分组标题 / `关于` 固定在底部且不被分组，点进每一个都会给当前项设 `aria-current="page"`，文档无横向溢出，侧栏与主区两个滚动面，窄视口两态（#929 选定形态：窄屏 + 任一分组展开 ⇒ 侧栏临时渲染成 210px 可读宽轨，子项文字可辨；窄屏全部折叠或手动折叠 ⇒ ~44px 纯图标轨，6 个分组图标与底部 `关于` 在场，组内子项被 CSS 隐藏但 15 个链接仍全在 DOM 里，hover 与键盘 focus-visible 露出单行完整词且浮层不撑宽轨道），默认只展开当前分组、导航到别的分组自动展开，刷新后展开态由 `localStorage` 保持）与**表格腿**（#817：所有 `thead` 表头单行，窄视口时表格外层滚动容器自己横向滚而页面不溢出，`工位` 列每行一个状态且 `workspace 保留中` 只在 hover 时出现，状态列是 `✓/◌/⊘` 形状而非 `●` 装饰点，操作列的 `会话/文件` 与 `编辑` 各含一个内联 `<svg>` 且仍有文字），外加通用的 0 pageerror / 白名单外 0 console error / 无裸 i18n key；HTTP 腿（admin 控制台入口未认证 `GET /api/admin/users` 返回 401）总是跑，浏览器腿只在 `E2E_UI=1` 时跑，密码走上面同一凭据目录（坐标不复述）；**一旦具名就是硬性要求**（缺密码 / `docker 不可用` / 容器没起 / 容器里没有 playwright / 入口 `net::` 不可达一律判红），要退回跳过需要显式 `E2E_UI_SOFT=1`；当活栈跑的是改动前镜像（没有侧栏分组或没有工位列）时按环境形状跳过并写下诊断，不是放松断言去造绿；截图落在临时目录，`REPORT:{json}` 带着全部 [measured] 值。判定**钉的是集合与计数，不只总数**：侧栏钉住 15 个 data-test 的集合（缺失/多余/改名都判红），表头钉住 11 格非空文案（否则表头被清空时「表头单行」会假绿）；量完中文态后切到英文，把表头行盒与文档溢出再量一次（#817 的表头折行最初就是在长英文标签上冒出来的），然后切回中文，切不回去也算红（别把开发账号留在英文态）。#929 选定两态的代价：窄屏上「一屏看全 15 项」不再可能；且手动折叠时分组标题的 caret 仍显示展开态但子项不可见（有意保留的不一致）。折叠态里那 14 个子链接走 `display:none` ⇒ **退出 Tab 顺序与无障碍树**（「仍在 DOM 里」不等于仍可访问；[measured] 活栈上可聚焦的侧栏链接：宽轨态 3 个、折叠态 1 个，可达目标是 6 个分组按钮 + `关于`）。还有一条窄屏判据把两态钉在同一约定上：全部折叠后一旦输入筛选词，侧栏必须切到可读宽轨且匹配链接必须真的可见（筛选强制展开；若宽轨判定只看显式展开态，就地把筛选结果藏掉）。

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

