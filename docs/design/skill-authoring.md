# Skill authoring guide

> **Language:** English · [简体中文](skill-authoring.zh.md)

> For **people who publish skills** (admins) and **people who write skill code** (agents included). Contract sources:
> [`capability-market.md`](capability-market.md) §3 (package spec / validation), [`mcp-integration.md`](mcp-integration.md) §4 (config slots, red shapes).
> This doc covers only "how to write a package that the market accepts and the model calls correctly"; the publish / install product surface lives in those two docs.

---

## 0. Decide first: skill or MCP?

**Default to skill.** Make it MCP only when any one of the conditions below holds (a reason must be chosen at publish time, or the market rejects):

| Reason | Criterion |
|---|---|
| `stateful` | Must keep something across calls / across runs: connections, sessions, PTY, background tasks, cursors |
| `tool_surface_gt_12` | Tool count > 12 (the skill cap is 12, and every tool pays context every turn) |
| `shared_quota` | Several FDEs must share the same quota / rate limit |
| `credential_boundary` | Credentials must stay on the platform side, and the platform side must hold the connection |

**A skill's boundary = one function call.** Anything that has to outlive this call (a process, connection, session, cache file, background task)
 does not belong in the package - `erix-ssh` is the cautionary tale: it wanted to be a server, ended up as an MCP, and finally froze as a draft
 (`touwaka/data/skills/erix-ssh/SKILL.md`).

---

## 1. Package structure

```
<slug>/
├── skill.mjs            # required: the single entrypoint (declares tools + exports the same-named executor function)
├── SKILL.md             # optional but strongly recommended: the manual the model reads on demand
└── scripts/             # optional: a set of scripts (any language, see §3)
    ├── extract.mjs
    └── ocr.py
    references/ assets/  # optional: non-executable files such as docs / templates
```

Hard validation constraints (checked by the machine at publish time; a miss returns 400):

| Item | Rule | Reject code |
|---|---|---|
| Root files | **only** `skill.mjs` and `SKILL.md` allowed | `unexpected_root_file` |
| Subdirectories | only `scripts/` `references/` `assets/` allowed (may nest) | `unexpected_dir` |
| `skill.mjs` in a subdirectory | forbidden (no entrypoint would ever read it) | `entrypoint_in_subdir` |
| File count / per file / total | ≤ 50 / ≤ 512 KiB / ≤ 2 MiB | `bytes` / `files` |
| Path | relative, no `..` segment, no backslash, ≤200 chars | `path` |
| `slug` | `^[a-z0-9][a-z0-9-]{0,63}$`, and **must equal** `skill.id` | `skill_id_mismatch` |
| `tools` | 1..12 entries; `name` matches `^[a-z][a-z0-9_]{1,63}$` and is unique; `description` ≥20 chars | `tools_count` / `tool_name_*` / `tool_description_short` |
| `when_to_use` | 8..500 chars, **required** (the model's routing signal) | `when_to_use` |

> Dependencies: do **not** ship `node_modules` in the package. When a dependency is needed the skill installs it itself on first run (the container has network), or write a pure-Node implementation
> into `scripts/` (zero-dependency first - the upstream `bin/mcp.js` is a hand-written client, no SDK).

---

## 2. `skill.mjs` contract

```js
export async function getSkillDefinition() {
  return {
    schema_version: 1,                       // fixed: 1
    skill: { id: 'pdf-tools', entrypoint: 'skill.mjs' },   // id must equal the slug
    tools: [{
      name: 'pdf_extract',
      // ⚠ description is the model's only routing signal: write "what it does + when to use it", not "helps handle PDF"
      description: '抽取 PDF 的文本与表格。当用户要读、转换或检查 PDF 内容时使用。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'PDF 文件路径（相对项目目录）' } },
        required: ['path'],
      },
    }],
  };
}

export async function pdf_extract({ path }) {   // the function name must match tool.name exactly
  return '...';                                  // returning a string is fine; truncate long results yourself
}
```

The three easiest traps:

1. **The executor functions must be exported from the entrypoint module.** The loader checks, one by one, whether each `tools[].name` is an exported function of the entrypoint;
   if even one is missing the **entire package is skipped** (`missingExecutors`). With multiple files you must `export { x } from './scripts/x.mjs'`.
2. **The arguments are filled in by the model**, not configured by the admin. Anything meant for the admin / platform (endpoints, tokens) goes through config slots (§4); don't stuff it into
   `inputSchema` and let the model guess.
3. **Write `inputSchema` clearly**: every property needs a `description` (the model's only usage note). Use `enum` for enumerations.

---

## 3. 一组脚本（多文件 / 外部脚本）

**① 多文件模块（推荐）**

```js
// skill.mjs —— 只做声明 + 转出
export { pdf_extract } from './scripts/extract.mjs';
export { pdf_render } from './scripts/render.mjs';
export async function getSkillDefinition() { /* …声明两个 tool… */ }
```

**② 外部脚本（python / bash / node 都行）**

```js
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));   // ⚠ 唯一正确的自定位方式

export async function ocr({ image }) {
  const script = path.join(HERE, 'scripts', 'ocr.py');
  const out = await run('python3', [script, image]);          // 显式解释器：落盘没有可执行位
  return out.stdout;
}
```

**⚠ 三条硬事实**：

- **必须用 `import.meta.url` 定位包内文件**。loader 不 chdir、不把技能目录传给你；`process.cwd()` 是
  **用户的项目目录**（`deploy/platform-skills/github/skill.mjs:121` 就是这个形状）。
- **落盘文件是 0644，没有可执行位** ⇒ 不能 `./scripts/x.sh`，要 `bash scripts/x.sh` / `python3 …` / `node …`。
- 子进程要自己设 `timeout` 并在超时后 `kill`：技能是 **in-process**，没有 per-tool 超时，hang 住会挂整个 run。

---

## 4. 配置槽与密钥（P1 起可用）

需要「平台配的端点/凭据」时，**不要**让用户在页面上填，也**不要**写死在包里：

1. 发布时声明槽位（管理员填值，加密存平台）：

| 字段 | 规则 |
|---|---|
| `name` | `^[A-Z][A-Z0-9_]{0,63}$`（这就是注入名） |
| `kind` | `config`（URL 这类）\| `secret`（token 这类） |
| `inject` | skill 用 `context`；`secret` **不许**用 `context`（会交给技能代码） |
| `required` | 缺了就不许启用 |
| `description` | 给运维看的「这是什么」 |

2. 运行期从 **`context` 的第二参**取，**不要读 `process.env`**：

```js
export async function web_search(input, context) {
  const base = context?.secrets?.SEARXNG_URL ?? 'http://localhost:8080';   // 缺省值自留兜底
  const key  = context?.secrets?.SEARXNG_KEY;                              // 可能 undefined
  // …
}
```

为什么不让改 `process.env`：技能是 in-process `import()`，改 env 会**污染整个 worker**（同一 run 的其他工具
都看得见），还会被 delegation 子 run 继承，且 run 之间清不干净。

**保留名黑名单**（不允许做槽位名，防「参数把安全关键变量顶掉」）：`PATH` `HOME` `NODE_OPTIONS`
`LD_PRELOAD` `LD_LIBRARY_PATH` `PYTHONPATH` `HTTP(S)_PROXY` `NO_PROXY` `NODE_EXTRA_CA_CERTS`
`SSL_CERT_FILE` 以及 `ERIX_*` / `STATION_*` / `SKILL_*` / `MCP_*`。

---

## 5. 禁止形状（发布时硬拒：`capability_package_shape`）

| 形状 | 为什么 |
|---|---|
| `detached: true` | 自建常驻进程 ⇒ 孤儿、无生命周期管理 |
| 模块级 `setInterval(` / `setTimeout(` | 顶层长驻 ⇒ run 结束仍在跑 |
| `listen(` / `createServer(` | 监听端口 ⇒ 绕过 ingress，且没人回收 |
| `node-pty` / `pty.spawn` | PTY 会话属于形态②③ |
| 写包外持久目录（`~/.erix/`、`/var/`、`/srv/` 出现在写调用参数里） | 状态该由平台持有 |
| 声明常驻（`is_resident` / `resident: true`） | 见 `mcp-integration.md` §2 的形态表 |

需要以上任何一条 ⇒ 这个能力应该做成 **MCP**（并选一条准入理由）。

---

## 6. 执行环境事实（写代码前必须知道）

| 事实 | 含义 |
|---|---|
| 技能在 **worker 进程内** `import()` 执行 | 没有沙箱；一个未捕获的进程级崩溃会打死这次 run |
| **一 run 一 worker 进程** | 模块级变量只在本次 run 内有效；跨 run 必然丢 |
| 执行身份 `erix-worker`(1002):`erix`(1000) | 家目录可读、项目目录可写；不要指望 root |
| `cwd` = 用户的项目目录 | 相对路径写文件会落进用户项目，**要落中间文件请用 `/tmp/`** |
| 没有 per-tool 超时 | 自己给子进程设 timeout；同步长循环会卡住整轮 |
| 每个工具 schema **每轮都发**（≈200 token） | 工具越少越好；30 个动作请合成 1 个工具 + `action` 参数 |
| 审查 run（review-only）与 delegation 子 run **不装技能** | 别把关键能力做成「只有技能有」 |

---

## 7. `SKILL.md` 怎么写

模型只在需要时才 `readFile` 它（路径由平台在提示词索引段里给出），所以：

- **frontmatter**：`name`（= slug）、`description`（一句话，写「做什么 + 何时用」）。
- 正文写**怎么用、边界、坑**：输入从哪来、输出长什么样、失败怎么判、不要做什么。
- 不要把整份 API 文档抄进来（按需读也要付 token）；不要写「本技能很强大」这类话。
- 与工具 `description` 的分工：**description 决定「要不要调」，SKILL.md 决定「怎么调」**。

---

## 8. 发布前自测（5 分钟）

在 FDE 容器里（或任何装了 `erix-agent` 的目录）：

```bash
# 1) 结构自检：入口能加载、tools 合法
node -e "import('./skill.mjs').then(async m=>{
  const d = await m.getSkillDefinition();
  console.log(d.schema_version, d.skill, d.tools.map(t=>t.name));
  for (const t of d.tools) if (typeof m[t.name] !== 'function') throw new Error('缺执行函数: '+t.name);
})"

# 2) 真跑一次执行体（用真实参数，别用假数据糊过去）
node -e "import('./skill.mjs').then(m=>m.pdf_extract({path:'/tmp/sample.pdf'})).then(r=>console.log(r.slice(0,200)))"

# 3) 让 loader 真的装配一次（生产路径：#946 后技能走平台快照，传 skillsDir 只认那一个目录）
#   把 <pkg-parent> 换成你技能包的父目录（里面一个 slug 一个目录，等同快照里的 <hash>/ 层）
node -e "import('erix-agent/tools').then(async m=>{
  const b = await m.buildSkillTools({home:process.env.HOME, cwd:process.cwd(), skillsDir:'<pkg-parent>', builtinNames:[]});
  console.log('tools:', b.tools.map(t=>t.name), 'errors:', b.errors);
})"
```

发布 checklist：

- [ ] `skill.id` == slug（目录名）
- [ ] 每个 tool 的 `description` 写了「何时用」，≥20 字符
- [ ] 每个 `inputSchema` 的属性都有 `description`
- [ ] 脚本用 `import.meta.url` 定位；子进程设了 timeout
- [ ] 没有 §5 的禁止形状
- [ ] `when_to_use` 写清「什么情况下该用」而不是「这是什么」
- [ ] 本地真跑过一次执行体，不是只看它 import 成功

---

## 9. 版本与升级

- 包内容按 `(条目, 版本)` **不可变**存库；改版 = 新版本行 + `items.version` 前移。
- 已装旧版本的 FDE **不会自动升级**：用户点「重装」才落新版（平台不对账磁盘，见 `capability-market.md` §4）。
- 卸载只删 `<slug>/` 目录；DB 里的包留档，所以重装不需要重新上传。

---

## 10. 反例清单（评审时最常被打回的三种）

1. **把 server 塞进 skill**：自己起常驻进程、自己存会话文件、自己维护连接池 ⇒ 应该做 MCP（`erix-ssh`）。
2. **工具爆炸**：把一个 API 的 20 个端点做成 20 个工具 ⇒ 合成 1 个工具 + `action`/`resource` 参数。
3. **description 写「帮助处理 X」**：模型不知道何时该调 ⇒ 写「当用户要 A、B、C 时使用」。
