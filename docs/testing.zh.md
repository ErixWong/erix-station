# 测试与验收契约（testing.md）

> **语言：** [English](testing.md) · 简体中文

> 状态：**契约基线（补齐「阻塞 P1 交付的 D5 缺口」）**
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

