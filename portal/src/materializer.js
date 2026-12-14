// materializer：把 DB desired state 物化为 FDE 用户空间文件（D-6 直写宿主 bind mount）。
// 依据：docs/design/user-space.md（路径映射/文件清单/原子写/manifest/generation/权限/失败状态机）。
// 纯渲染（可单测）+ 原子落盘 + materialize_outbox 消费（revision head 语义 / latest-wins / 失败退避）。

import fs from 'node:fs';
import path from 'node:path';
import {
  sha256,
  atomicWriteFile,
  ensureDirSafe,
  readFileIfExists,
  assertSafePath,
  writeTempFile,
  commitTempFile,
} from './fsutil.js';
import { OBSERVATION_FRESHNESS_SECONDS } from './portalloc.js';
// 写侧渲染闸要按「最长合法工位名」算标识行（评审 F2）：长度只有 `FDE_NAME_RE` 一份真相，
// 它在 `projects.js`（与本文件无循环引用：那边只 import `previewpool.js`）⇒ 这里只拿长度，不拿正则。
import { FDE_NAME_MAX_LEN } from './projects.js';
// issue #596 片 A：`~/AGENTS.md` 的追加段 / 覆写段来自 `platform_prompts`。
// ⚠ 这是一对**双向引用**（`platform-prompts.js` 要从本文件拿渲染器与渲染预算）。两边都**只在函数体里**
//   用对面导出的东西（模块求值期不读）⇒ ESM 循环引用安全；把它改成顶层常量就会碰到 TDZ。
import { resolveEffectiveAgentsMd } from './platform-prompts.js';
// issue #595 §5：市场索引的读库侧在 market.js（渲染在本文件，读在数据层——「谁该装什么」的判据
// 只有一处，物化面与安装面不能各持一份）。只要 SQL/行映射，不要它的错误类，故指名 import。
import { listCapabilitiesForFde, listMcpServersForFde } from './market.js';
// issue #1153（261214-26）：系统提示词注入正文的写侧上限改按 **token** 算，且必须用**引擎同一个**
// 估算器（`erix-agent` 的 `estimateTokens`，实现见 `node_modules/erix-agent/src/tokens.js`：
// CJK 1.5 tok/char、非 CJK 3.5 char/tok、×1.15、向上取整）。本仓**不另写第二套 tokenizer**。
import { estimateTokens } from 'erix-agent';

// 容器内用户名固定 erix（⚠️ 待决策者确认，user-space §2.4）。
export const FDE_CONTAINER_USER = 'erix';
export const CONTAINER_HOME = `/home/${FDE_CONTAINER_USER}`;

// 平台文件权限（user-space §6.2）：普通平台文件 0644，manifest 0444。
const FILE_MODE = 0o644;

// GitHub 钉位 CONNECT 代理（平台随开户下发到 ~/bin/github-pinproxy.py，AGENTS.md「GitHub 拉取」节引用）。
// 为什么平台下发而不是让 agent 现写（2026-10-24 实证）：touwakamate 工位 clone 六连败后，agent 自己
// 重新发明了同款代理（1.3KB、写进不持久的 /tmp）——能赌对，但每个 session 重发明一次就是 N 份会过期
// 的平行真相；脚本本体收进单一真相通道（同 AGENTS.md 自己的理由）。纯 TCP 转发，TLS 端到端，不碰凭据。
// 候选 IP 是历史实测值（含真机验证过的 .3/.4 与 20.205.243.16x）；全拨失败时 AGENTS.md 有自探判据。
const GITHUB_PINPROXY_SCRIPT = String.raw`#!/usr/bin/env python3
# GitHub 钉位 CONNECT 代理（平台物化下发，平台管理、勿改；用法见 ~/AGENTS.md「GitHub 拉取」节）。
# 背景：公司 DNS 间歇性把 github 域名指向不可达的旧边缘地址（TCP 连得上、HTTP 不回话）。
# 本脚本只监听 127.0.0.1，收到 CONNECT 后把 github 域名拨到候选可用 IP；纯 TCP 转发，
# TLS 端到端，证书由 git/curl 自己校验，token/代码对本脚本透明。
# 用法：python3 ~/bin/github-pinproxy.py [端口]    # 默认 18080
#   git -c http.proxy=http://127.0.0.1:<端口> fetch origin
import socket, sys, threading

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 18080
BY_HOST = {
    'github.com': ['140.82.112.4', '140.82.113.4', '140.82.114.4', '140.82.112.3', '20.205.243.166'],
    'api.github.com': ['20.205.243.168', '20.205.243.166', '140.82.113.4', '140.82.112.4'],
    'codeload.github.com': ['140.82.114.4', '140.82.113.4', '140.82.112.4', '20.205.243.166'],
    'objects.githubusercontent.com': ['140.82.112.4', '140.82.113.4', '140.82.114.4'],
    'raw.githubusercontent.com': ['140.82.112.4', '140.82.113.4', '140.82.114.4'],
}
PREFERRED = {}

def pump(a, b):
    try:
        while True:
            d = a.recv(65536)
            if not d:
                break
            b.sendall(d)
    except OSError:
        pass
    finally:
        try:
            b.shutdown(socket.SHUT_WR)
        except OSError:
            pass

def handle(c):
    buf = b''
    while b'\r\n\r\n' not in buf:
        d = c.recv(4096)
        if not d:
            c.close()
            return
        buf += d
    try:
        method, hostport, _ = buf.split(b'\r\n', 1)[0].decode().split()
    except ValueError:
        c.close()
        return
    if method != 'CONNECT':
        c.sendall(b'HTTP/1.1 400 Bad Request\r\n\r\n')
        c.close()
        return
    host, _, port = hostport.rpartition(':')
    port = int(port or 443)
    order = list(BY_HOST.get(host, []))
    if PREFERRED.get(host) in order:
        order.remove(PREFERRED[host])
        order.insert(0, PREFERRED[host])
    s = None
    for ip in (order or [host]):
        try:
            s = socket.create_connection((ip, port), timeout=6)
            if host in BY_HOST:
                PREFERRED[host] = ip
            break
        except OSError:
            pass
    if s is None:
        c.sendall(b'HTTP/1.1 502 Bad Gateway\r\n\r\n')
        c.close()
        return
    c.sendall(b'HTTP/1.1 200 Connection established\r\n\r\n')
    rest = buf.split(b'\r\n\r\n', 1)[1]
    if rest:
        s.sendall(rest)
    threading.Thread(target=pump, args=(c, s), daemon=True).start()
    pump(s, c)
    c.close()
    s.close()

srv = socket.socket()
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(('127.0.0.1', PORT))
srv.listen(64)
print('github-pinproxy on 127.0.0.1:%d' % PORT, flush=True)
while True:
    conn, _ = srv.accept()
    threading.Thread(target=handle, args=(conn,), daemon=True).start()
`;
const MANIFEST_MODE = 0o444;
// 目录权限：工作区目录传 2770，.erix 0750（user-space §6.2）。
// 2770 是历史遗留的意图值，**落盘恒为 0770**（mkdir 交不出 setgid；chown 交出属组后的下一轮 chmod
// 在 portal 缺 CAP_FSETID 时被内核静默清掉）——口径已定 0770，setgid 不承载任何行为。
// **别补 CAP_FSETID、也别把字面量改成 0o0770**；理由见 docs/design/user-space.md §6.2 / issue #273。
const WORKSPACE_DIR_MODE = 0o2770;
const ERIX_DIR_MODE = 0o750;

function json(obj) {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// 纯渲染（同 DB 快照 → 字节级相同输出）
// ---------------------------------------------------------------------------

export function renderConfigJson({ llmBaseUrl }) {
  // erix-agent v0.3.5 实测：createJsonFileModelConfigProvider 读 `slots.{default,audit,fold}` 嵌套结构，
  // 且 OpenAI provider 字段为 `endpoint`（非 baseURL）。占位 key + endpoint，零真实 LLM 凭据（runner §6.3/§11）。
  const endpoint = `${String(llmBaseUrl).replace(/\/+$/, '')}/v1`;
  return json({
    slots: {
      // 占位 model 用真实存在且 relay 支持的名字（#79 教训：冷启动竞态回退时会真发请求，
      //      虚构名会被 relay 拒绝——占位即兜底，必须可用）。
      default: { apiKey: 'erix-placeholder', endpoint, model: 'deepseek-flash' },
      audit: { apiKey: 'erix-placeholder', endpoint, model: 'deepseek-flash' },
      fold: { apiKey: 'erix-placeholder', endpoint, model: 'deepseek-flash' },
    },
  });
}

/**
 * issue #608 §5.1：`~/.erix/mcp.json` —— runner 侧 MCP 客户端的**结构**输入。
 *
 * 三条硬口径：
 *   ① **不含值**：只有槽位声明（`slots[].name/inject/required`）。值在平台 DB 加密存，
 *      run 启动时由 agentd 经内部通道现取（§6.1）⇒ 这个文件被 `readFile` 读到也没有秘密。
 *   ② **形状不是标准 `mcpServers`**：故意用 `{version, servers[]}`——标准形状会让别的工具
 *      以为「这份配置能直接用」，而它其实缺值。名字不同就不会被误读。
 *   ③ **逐字节确定**：按 name 升序、无时间戳、无随机量；空 ⇒ `{"version":1,"servers":[]}`。
 *
 * `exposure` 的差异（§4.3）体现在 `tools` 上：`direct` 带 `inputSchema`（runner 会展开成独立工具），
 * `deferred` 只带 name/description（必须先 search）。单 server 的 schema 总量超上限 ⇒ 丢掉 schema
 * 并把该条降级成 deferred（渲染是纯函数，降级只体现在输出里，不写日志）。
 * @param {Array<object>} servers `listMcpServersForFde` 的形状（hidden 已在上游过滤）
 */
/** §4.3：单 server 的 direct schema 总量上限，超了降级 deferred（渲染侧判，纯函数）。 */
export const MCP_MAX_SCHEMA_BYTES = 64 * 1024;

export function renderMcpJson(servers) {
  const list = Array.isArray(servers) ? servers : [];
  const out = list
    // `hidden` 是**不物化**档（§4.1）：查询层已经滤过一遍，这里再滤一次是纵深防御——
    // mcp.json 是 runner 唯一读得到配置的地方，让它出现就等于「可达」。
    .filter((s) => s && typeof s.name === 'string' && s.name !== '' && s.exposure !== 'hidden')
    .map((s) => {
      const exposure = ['direct', 'deferred', 'hidden'].includes(s.exposure) ? s.exposure : 'deferred';
      const tools = (Array.isArray(s.tools) ? s.tools : [])
        .filter((t) => t && typeof t.name === 'string' && t.name !== '')
        .map((t) => ({
          name: t.name,
          description: typeof t.description === 'string' ? t.description : '',
          ...(exposure === 'direct' && t.inputSchema && typeof t.inputSchema === 'object'
            ? { inputSchema: t.inputSchema } : {}),
        }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      let effExposure = exposure;
      if (exposure === 'direct') {
        const bytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
        if (bytes > MCP_MAX_SCHEMA_BYTES) {
          // 超限 ⇒ 降级 deferred（丢掉 schema 再算一次，避免把 64 KiB 的 schema 送进容器）
          for (const t of tools) delete t.inputSchema;
          effExposure = 'deferred';
        }
      }
      const base = {
        name: s.name,
        // issue #946 阶段 2b：`hub` 必须**原样**写进 mcp.json——runner 按这里的 `transport`
        // 选传输；写成 `stdio` 会让它拿着 `command:''` 去 spawn（平台常驻的 MCP 根本不该在
        // FDE 里起进程）。三态：http / hub / stdio。
        transport: s.transport === 'http' ? 'http' : (s.transport === 'hub' ? 'hub' : 'stdio'),
        exposure: effExposure,
        lifecycle: s.lifecycle === 'run-keep-alive' ? 'run-keep-alive' : 'run',
        timeout_ms: Number.isInteger(s.timeout_ms) ? s.timeout_ms : 60000,
        slots: (Array.isArray(s.slots) ? s.slots : [])
          .filter((x) => x && typeof x.name === 'string')
          .map((x) => ({ name: x.name, inject: x.inject === 'header' ? 'header' : 'env', required: x.required !== false }))
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
        tools,
      };
      if (base.transport === 'stdio') {
        base.command = typeof s.command === 'string' ? s.command : '';
        base.args = (Array.isArray(s.args) ? s.args : []).filter((a) => typeof a === 'string');
      } else if (base.transport === 'http') {
        base.url = typeof s.url === 'string' ? s.url : '';
      }
      // hub：**不带 command / args / url**（调用经 agentd 内部通道走，FDE 里没有可执行的
      // 东西也没有地址可连）。刻意不写这三个键，物化结果逐字节确定。
      return base;
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return json({ version: 1, servers: out });
}

// ---------------------------------------------------------------------------
// `~/AGENTS.md` 的渲染（issue #596 片 A：正文主体可被管理员整段覆写、末尾可追加一节）
//
// 三段式（契约 docs/api/portal.md §4.19-3）：
//   正文主体 = override ≠ '' ? override : 内置模板正文        ← 覆写模式换掉的就是这一段
//   追加段   = addendum ≠ '' ? 节标题与引言（平台写）+ 管理员正文（逐字节照搬） : ''
//   标识行   = `（FDE 标识：<fdeName>）`                      ← 两种模式下都由**代码**追加，永远最后一行
//
// ⚠ **不传新入参时输出逐字节等于今天**（判据 `M1`）：`AGENTS_MD_TEMPLATE_BODY` 就是原来那个数组的
//   `join('\n')`，标识行仍是 `'\n\n' + 标识行 + '\n'` 收尾 ⇒ 既有断言与物化幂等（sha 不变 ⇒ 不重写）
//   全部不受影响。
//
// 追加段的**节标题与引言是平台写的**（措辞由契约定稿：与上面 8 条硬约束冲突时以**上面**为准），
// 管理员正文**逐字节照搬、不加工不改写**（含首尾空白也照搬，代码只在它前后各留一个空行）。
// ---------------------------------------------------------------------------

/** 各段之间的分隔（一个空行）。字节数进 SQL 侧的渲染预算（见 `agentsMdRenderBudget`）。 */
export const AGENTS_MD_SECTION_SEPARATOR = '\n\n';

/** 管理台展示与写侧渲染闸共用的固定示例工位名（零动态量：口径见契约 §6）。 */
export const AGENTS_MD_EXAMPLE_FDE_NAME = 'example';

/** 内置模板的**正文主体**（不含标识行、不含末尾换行）。`renderHomeAgentsMd()` 缺省就渲染它。 */
export const AGENTS_MD_TEMPLATE_BODY = [
    '# FDE 工位约定',
    '',
    '> 本文件由平台（materializer）生成，属平台所有（root:root 0644）；改动会被对账重物化覆盖。',
    '',
    '## 应用约定',
    '',
    `- 一个应用 = \`~/projects/<project>\`（本容器用户 ${FDE_CONTAINER_USER}）——目录即应用，无注册`,
    '- 一个 run 直接在应用目录 `~/projects/<project>` 工作，交付物留在应用目录内',
    // 决策者 2026-12-14：范围约束住这里（平台约定的单一真相），不抄进 runner 的 SYSTEM_PROMPT ——
    // 同 #258：规则抄第二份就是第二个会过期的真相。runner 只负责说「你在哪个目录」（`lib/run-context.js`）。
    '- `~/projects/` 下别的目录是别的应用：**除非用户在本次任务里明确要求，否则不要去读其他 folder**；确实需要参考时说清要读哪一处、为什么，也不要留下改动',
    '- **端口一律从 `~/.erix/ports.json` 取**，不要自己挑；dev server 绑 `0.0.0.0`',
    // 端口呈现优化·防止层第 1 条（观测 MVP 同期的规范层）：同一项目新旧两个 dev server 各占一口
    // 是真机实证过的迷局（用户面对两个长得一样的预览地址分不清哪个是活的）。平台只观测展示不代删，
    // 「先停旧、复用原号」是 agent 侧义务。红线同本节：零端口数字、零域名字面量。
    '- **复用端口前先看旧进程**：清单里的号若已被你自己上一轮的 dev server 占着（同目录/同仓库的旧实例），先停旧进程、**在原号上重起**；不要另领新号——一个项目同时占两口，用户就分不清哪个预览地址是活的（平台会在端口面板如实展示两处监听，但僵尸进程只会制造困惑）',
    // issue #240 引入、#246 交付①改口径：端口事实的「告知」落点之一（另一个是 runner 的 SYSTEM_PROMPT）。
    // 平台在开户时从**全局号池 22000–29999**里给每个 FDE 发一整段预览域名（默认 10 个一段，
    // 管理员可改），号码由平台决定且可回收 ⇒ 这里**不写死端口区间**：清单本身就是唯一真相
    // （写死就会出现「文档说 4000–4009、盘上是 22000–22009」那类告知失败，#246）。
    '- 预览域名由平台在开户时**分配一整段**（默认 10 条，每条带真实 `url`）：**`~/.erix/ports.json` 的清单就是唯一真相**，不要凭记忆猜端口，也不要要求平台加号；不够用就在清单里复用',
    '- 回流走 fork/PR，不直接在主干改',
    '- `node_modules` 每项目一份；依赖缓存（npm cache / pnpm store / corepack / pip）**已由镜像默认指到 `~/cache`**——不要把 store/cache 改到 `~/projects` 下（会在应用列表里长出 `.pnpm-store` 这类目录），也不要在项目里建 `.pnpm-store`',
    '',
    // issue #257 + #258（工单 feat-261012-01）：**平台侧应用要求链的单一真相就落在这一节**。
    // 为什么落在 `~/AGENTS.md` 而不是 runner 的 `SYSTEM_PROMPT`（决策者 2026-10-12 定稿，#258
    // `#issuecomment-6117800165`）：提示词与 portal 常量是两个包里的两份文案，规则抄进提示词就是
    // 埋下第二个会过期的真相源（同 「工具名从注册面取、不手抄清单」）；提示词只留
    // 「先读 `~/AGENTS.md`」的强制指针。前 6 条的实证来源是 2026-10-12 夜班演练 §三（记录已移出仓库）
    // （一个最普通的前后端分离 to-do 要满足 6 条，当时有 3 条压根没告知，靠人发第 3、4 条消息才修通）；
    // 第 7 条来自 issue #262（R-2 演练：应用自己的 cookie 会话在预览域名下必死）+ #263 复测（边缘对
    // `Cookie` 头是**全方法一致**剥除，半通猜想已证伪）。措辞是决策者在 #262 评论里定的稿，不许自行改写语义。
    // 第 8 条来自 issue #285（工单 feat-261014-01，告知面的最后一公里）：前 7 条管「服务怎么起才能被访问到」，
    // 第 8 条管「起好之后有没有把用户能点的那个地址说出来」——容器内 `~/.erix/ports.json` 每条分配**自带现成的
    // `url` 字段**（#246 的告知面），缺的从来不是信息而是行为约束。措辞是决策者定稿：它是**告知义务**，
    // 不是一种错误形态 ⇒ **不往「错误形态对照」表里加行**；逐 host 放行的规则**回指第 6 条**，不在此重述
    // （同一规则住两处 = 两份会过期的真相，同 §8.10）。
    // ⚠ 红线：本节**不许出现端口数字 / 端口区间 / 伞域字面量**（号段与域名都是生成值），由
    //   portal/test/materializer.test.js 钉死；#259（jail 只读例外）落地前家目录文件只能 `cat`。
    '## 预览访问：外部浏览器要用这个应用，必须满足这 8 条',
    '',
    '> 平台负责把请求送到容器，但**容器内不做端口管控**：下面 8 条全在你这一侧，缺一条就有一种挂法（第 8 条缺了不会挂，但用户拿不到能点的地址）。',
    '',
    '1. **端口从 `~/.erix/ports.json` 取**——前后端各占清单里的一条，不要发明端口，也不要凭记忆猜。条目里 `in_use: true` = 此刻有进程在听（平台观测，可能滞后），**优先避开**；真撞上了 `bind` 会报错，换清单里下一个号重试即可。`in_use: null` = 无观测数据，**不要当成空闲**。',
    '2. **服务监听 `0.0.0.0`**（容器内），绑 `127.0.0.1` 等于没人接。',
    '3. **把预览 host 加进 dev server 自己的主机白名单**：host 就取该条分配记录里的 `url`（**窄范围优先**，用到的逐条列全）。后缀匹配（一次放开整棵子域）可以接受，但要在注释里说明它放开了整棵子域；**不要 `allowedHosts: true` / `"all"` 一把梭**。配置项名字各框架不同——Vite 是 `server.allowedHosts`，webpack-dev-server 是 `devServer.allowedHosts`，其它框架按你实际用的版本核实，别一律叫 `allowedHosts`。',
    '4. **跨预览端口调用要带凭据**：前端 `fetch` 传 `credentials:\'include\'`（XHR 用 `withCredentials`）。平台的通行凭证是**每条 host 各自的 host-only `HttpOnly` cookie**，不带凭据会被边缘拒成 `403`，且响应体里的 `code` 是 `preview_ticket_required`。',
    '5. **后端 CORS 不能回 `*`**：带凭据的请求必须**回显请求的 `Origin`**，并带 `Access-Control-Allow-Credentials: true` 与 `Vary: Origin`（`*` 与凭据不兼容）。`OPTIONS` 预检按规范**不带凭据**，要在鉴权**之前**直接答掉，否则「缺票据」会被伪装成「应用 CORS 配错」。',
    '6. **每条预览 host 各需一次放行**：前端那条 host 有票 ≠ 后端那条也有票。现阶段用户需逐条点「打开预览」；自测跨 host 调用前，先把用到的每条 host 都各自放行一次。',
    // 第 7 条（issue #262，措辞为决策者定稿）：应用侧 cookie 会话在预览域名下必死——#263 已证伪「半通」猜想，
    // 边缘对 `Cookie` 头是**全方法一致**剥除（routes.js 每条预览 router 都挂 `strip-cookie`）。
    '7. **应用自己的登录态不要用 Cookie**——边缘会剥掉整个请求的 `Cookie` 头（**所有方法一致**，by design）：浏览器收到的 `Set-Cookie` 能种上，但之后任何请求都不会把它带回应用，**「POST 登录成功、GET 立刻 401/未登录」就是这个形状**。正确做法：登录接口把 token 放进**响应体**，前端 `localStorage` 保存，之后每个请求带 `Authorization: Bearer <token>`。（第 4 条的 `credentials:\'include\'` 只服务于平台票据 cookie 的放行判定，不改变本条。）',
    // 第 8 条（issue #285，措辞为决策者定稿）：告知义务。红线同上——**零端口数字**（对外入口不是 `:<端口>`
    // 这句只写形状不写号）、**零伞域字面量**；逐 host 放行**回指第 6 条**，不重述规则。
    '8. **报「服务已起」时，把用户能点的那个地址说出来**：从 `~/.erix/ports.json` 里取该端口对应的那条 **`url` 原值**，在回复里给出**完整 URL**，并直接给成 `markdown 链接` 让用户可点——**不要只报端口号**：对外入口不是 `:<端口>`，裸端口号对用户没有意义。同时提醒用户：该地址需要先从门户「打开预览」放行，且按第 6 条**每条 host 各需一次**（前后端分离应用要分别放行两次）。',
    '',
    '**错误形态对照**（先分清是谁给的，再决定改哪一侧）：',
    '',
    '- `403` + 正文含 `Blocked request. This host (…) is not allowed.` ⇒ **应用给的**（dev server 主机白名单，第 3 条）。',
    '- `403` + 体形如 `{"error":{"code":"preview_ticket_required",…}}` ⇒ **平台边缘给的**（凭据 / 票据链路，第 4、6 条）。',
    '- `502 Bad Gateway` ⇒ 平台已放行，但**那个端口上没人在监听**（回到第 1、2 条：端口取清单、绑 `0.0.0.0`）。',
    '- `POST` 登录成功、随后 `GET` 变未登录/401 ⇒ **应用自己的 cookie 会话被边缘剥光**（第 7 条）——不是平台鉴权问题（平台缺票给的是 `403` + `preview_ticket_required` 体）。',
    '- 前端渲染错误时把响应里的 `code` / `message` 显示出来；把响应对象直接塞进模板会得到 `[object Object]`，把上面这些线索全吃掉。',
    '',
    '## clone 方式',
    '',
    '- 平台不 clone；平台托管的 git 凭据在镜像的 system 级 credential.helper 里自动生效（你不需要配，也改不动它）；SSH key / 自配 token 由你在容器内自行配置（等同你自己的开发机）',
    '- 空目录：`git clone <地址> .`（`.` 后缀 = clone 进当前目录）',
    '- 或直接 `git init` 新建；目录非空时 clone 到临时目录再搬移',
    '',
    '## 环境事实（先查再用，不要重复安装）',
    '',
    '- Node 22 / npm / pnpm（corepack）、python3 + venv/pip、gcc/g++/make、.NET SDK 8 与 10（side-by-side）已预装',
    // .NET 两版并存的口径（issue #436）：不说清楚「默认选最高版」+「怎么钉 8」，agent 会以为只有 8、
    // 或者反过来以为装坏了。红线同上：不写端口号、不写伞域。
    '- .NET 两版并存时 `dotnet` 默认选**最高版**（现为 10）：要钉 8 的项目在项目根放 `global.json`（`{"sdk":{"version":"8.0.<patch>"}}`）；不钉也能跑，只是 `net8.0` 项目编译时用的是 10 的 SDK',
    '- **Playwright 浏览器已烘焙在 `/ms-playwright`（chromium + headless shell），无需 `playwright install`**；浏览器不在 PATH 上（`which chromium` 为空是正常的），用 `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright` 或 `chromium.executablePath()` 定位',
    '- `which` 探测不到 ≠ 未安装；先查 `/ms-playwright`、`/usr/local/lib/node_modules` 再动手',
    '',
    '## git',
    '',
    '- clone 与 git 凭据：平台托管的主机由镜像级 credential helper 自动代答（`~/.git-credentials` 里看不到它，也别去改）；SSH key / 自配 token（如 GitHub PAT）由你自己配置，写 `~/.git-credentials` 即可（追加，别整文件重写）',
    '- 平台不 clone、不下发 git 凭据，**也不替你提交**：首次运行时平台只会对还不是仓库的目录执行一次 `git init -b main`',
    '- **收工即提交**：任务完成（含你新建/修改的文件，未跟踪的与改过的同样算没兜底）就 `git commit`，有远端就 `git push`。',
    '  别把改动留在工作区——工作台的状态灯靠这个判断，一直亮着就说明没收工',
    '- **一个应用里有多个仓库就逐个仓库分别提交**：父目录的仓库**不包含**子目录里的仓库，在父目录提交是白干的',
    '- 应用还没有远端 ⇒ 提醒用户自行配置（平台不代配）',
    '',
    // GitHub 连通性（2026-10-24 真机：某工位 clone 六连败后靠 tarball 快照才拿到代码）。
    // 只写「症状 + 怎么自己找可用 IP + 兑底手段」，不把可用 IP 当清单拄进来（同上面不写端口号池的理由）。
    '## GitHub 拉取：clone 超时先查解析，不是断网',
    '',
    '- 出口链路没封，但公司 DNS 常把 `github.com` / `api.github.com` 指向一两个**不可达的旧边缘地址**（现象：TCP 连得上、TLS 握得上、HTTP 不回话）。所以 `git clone` 反复超时/挂死时，先怀疑解析结果。',
    '- 3 秒定性（通了就确认是解析问题）：`timeout 10 curl -s -o /dev/null -w "%{http_code}\n" --max-time 8 --resolve github.com:443:<候选IP> https://github.com`，多个候选试到一个返 2xx/3xx 的即拿它当可用 IP；`getent hosts github.com` 看到与可用地址不同即中招。',
    '- 可用期间的正确做法：直接起平台已下发的钉位代理 `python3 ~/bin/github-pinproxy.py`（只监听回环、监听端口见脚本首行用法注释，平台管理别改；端口被占可传参换），再 `git -c http.proxy=http://127.0.0.1:<端口> fetch origin`——**保完整历史**（git 无 `https.proxy` 配置键，`http.proxy` 对 https 远端同样生效）。自己另写代理时脚本放 `~/bin` 不放 `/tmp`（`/tmp` 不持久）。',
    '- 兑底（拿不到代理时）：`codeload.github.com/<owner>/<repo>/tar.gz/HEAD` 拉默认分支快照——**没有历史**，拿到后记得用上面的方法 `git fetch` 补回。',
    '- 容器内**没有 ssh 客户端**，不要规划 SSH 备选路径；`codeload.github.com` 通常不受该解析问题影响。',
].join('\n');

/**
 * `AGENTS_MD_TEMPLATE_BODY` 的**英文版**（issue #1008 方案 A：内置文本双语，按工位属主的
 * `users.locale` 选；`null`/脏值/读不到 ⇒ 中文 = 今天行为）。
 *
 * 硬约束（评审追加约束 2）：
 *   * **与中文逐条一一对应**：行数 65 = 65、顺序一致、条目形状（`#` 标题 / `- ` 列表 / `1.` 编号 /
 *     续行缩进 / 空行）逐行同序 —— 由 `portal/test/materializer.test.js` 的形状判据钉住；
 *   * **不增不减事实**：命令、路径、配置键名、错误码字面量原样保留（`~/.erix/ports.json`、
 *     `server.allowedHosts`、`credentials:'include'`、`preview_ticket_required`、`0.0.0.0` 等），
 *     「第 N 条」交叉引用指向同一编号（zh 的第 12 条 = 本文第 12 条）；
 *   * **字节数 ≤ 中文正文**：写侧字节闸取两种语言的最大值（见 `agentsMdRenderBudget`），英文更长
 *     等于把平台内置部分撑大、挤压管理员正文的空间 ⇒ 这里自律到不超过中文，
 *     **不靠抬高 `AGENTS_MD_INJECT_MAX_TOKENS`** 绕过写侧闸。
 */
export const AGENTS_MD_TEMPLATE_BODY_EN = [
  "# FDE Seat Conventions",
  "",
  "> Generated by the platform's materializer, platform-owned (root:root 0644); edits get overwritten by reconcile.",
  "",
  "## Application conventions",
  "",
  `- One application = \`~/projects/<project>\` (container user ${FDE_CONTAINER_USER}) — the directory is the application, no registry`,
  "- A run works directly in the application directory `~/projects/<project>`; deliverables stay inside it",
  // Same ruling (2026-12-14): the scope rule lives here (single truth for platform conventions), never
  // duplicated into the runner SYSTEM_PROMPT — the runner only states which directory this run is in.
  "- Other dirs in `~/projects/` are other apps: **unless the user asks, don't read other folders**; to peek, say which path and why, leave no changes",
  "- **Always take ports from `~/.erix/ports.json`** — never pick your own; bind the dev server to `0.0.0.0`",
  "- **Check the old process before reusing a port**: if a manifest number is held by an earlier dev server of yours (an old instance in the same directory/repo), stop it first and **restart on the same number**; don't take a new one — two ports on one project and the user can't tell which preview URL is live (the port panel shows both listeners; zombies only add confusion)",
  "- Preview domains are **issued as a whole block** when the seat opens (10 by default, each with its real `url`): **the `~/.erix/ports.json` manifest is the only truth** — never guess a port, never ask for more; if it runs out, reuse entries",
  "- Changes flow back by fork/PR; never edit the trunk",
  "- `node_modules` is per application; dependency caches (npm cache / pnpm store / corepack / pip) are **already pointed at `~/cache` by the image** — never move store/cache under `~/projects` (it grows `.pnpm-store`-style dirs into the application list) and never create `.pnpm-store` in a project",
  "",
  "## Preview access: for the user's browser to use this app, all 8 items below must hold",
  "",
  "> The platform brings the request in but **doesn't police ports inside the container**: all 8 items below are yours, each missing one fails its own way (missing item 8 doesn't error — the user just gets no clickable address).",
  "",
  "1. **Take ports from `~/.erix/ports.json`** — frontend and backend each take one entry; don't invent ports or guess. `in_use: true` = a process listens right now (platform-observed, may lag), **prefer to avoid it**; on a real collision `bind` throws and you retry the next entry. `in_use: null` = no observation data, **never read it as free**.",
  "2. **Listen on `0.0.0.0`** (inside the container); binding `127.0.0.1` means nobody answers.",
  "3. **The dev server's own host allowlist must include the preview host**: take the host from that entry's `url` (**start narrow** — list every host you use). Suffix matching (the whole subdomain tree) is fine but comment that it opens all subdomains; **never `allowedHosts: true` / `\"all\"`**. Option names differ per framework — Vite `server.allowedHosts`, webpack-dev-server `devServer.allowedHosts`; check your version, don't assume one `allowedHosts`.",
  "4. **Cross-preview-port calls must carry credentials**: pass `credentials:'include'` in `fetch` (XHR: `withCredentials`). The platform's pass credential is a **host-only `HttpOnly` cookie per host**; an uncredentialed request gets `403` at the edge, body `code`=`preview_ticket_required`.",
  "5. **Backend CORS must not answer `*`**: credentialed requests must **echo the request `Origin`**, carry `Access-Control-Allow-Credentials: true` and `Vary: Origin` (`*` is incompatible with credentials). An `OPTIONS` preflight carries **no credentials** per spec and must be answered **before** auth, or \"missing preview ticket\" reads as \"app CORS misconfigured\".",
  "6. **Each preview host needs its own grant**: a preview ticket for the frontend host doesn't mean the backend has one. Today the user must click \"Open preview\" per entry; before self-testing a cross-host call, grant each host you use.",
  "7. **Don't use cookies for the app's own login state** — the edge strips the whole `Cookie` header (**every method**, by design): a `Set-Cookie` that reaches the browser is stored, but no later request carries it back, so **\"POST login succeeds, then GET is not-logged-in/401\" is this shape**. Correct way: login returns the token in the **response body**, the frontend keeps it in `localStorage`, later requests send `Authorization: Bearer <token>`. (Item 4's `credentials:'include'` is only for the platform preview-ticket grant.)",
  "8. **When you report \"service is up\", state the address the user can click**: take that port's **`url` verbatim** from `~/.erix/ports.json` and give the **full URL** as a `markdown link` (clickable) — **don't report a port only**: the external entry isn't `:<port>`, a bare number is useless to the user. Remind them the address needs a grant in the portal via \"Open preview\" first, and per item 6 **each host needs its own grant** (frontend/backend split needs two).",
  "",
  "**Error-shape cheat sheet** (first tell who produced it, then decide which side to fix):",
  "",
  "- `403` + body containing `Blocked request. This host (…) is not allowed.` ⇒ **the app produced it** (host allowlist, item 3)",
  "- `403` + body like `{\"error\":{\"code\":\"preview_ticket_required\",…}}` ⇒ **the platform edge produced it** (preview-ticket / credential chain, items 4 and 6)",
  "- `502 Bad Gateway` ⇒ the platform granted access but **nobody listens on that port** (back to items 1 and 2: port from the manifest, bind `0.0.0.0`).",
  "- A `POST` login succeeds, then `GET` is not-logged-in/401 ⇒ **the app's own cookie session was stripped by the edge** (item 7) — not platform auth (a missing ticket gives `403` + a `preview_ticket_required` body).",
  "- When rendering an error, show the response's `code`/`message`; putting the response object into a template yields `[object Object]` and swallows the clues above.",
  "",
  "## How to clone",
  "",
  "- The platform doesn't clone; platform-managed git credentials work automatically via the image's system-level credential.helper (you can't change it); SSH keys / your own tokens you set in the container, as on your machine",
  "- Empty directory: `git clone <url> .` (the `.` = clone into the current dir)",
  "- Or start fresh with `git init`; if the directory isn't empty, clone to a temp dir and move contents in",
  "",
  "## Environment facts (check before use, don't reinstall)",
  "",
  "- Node 22 / npm / pnpm (corepack), python3 + venv/pip, gcc/g++/make, .NET SDK 8 and 10 (side-by-side) are preinstalled",
  "- With two .NET versions `dotnet` picks the **highest** (now 10): to pin 8 put a `global.json` in the project root (`{\"sdk\":{\"version\":\"8.0.<patch>\"}}`); unpinned it still builds — `net8.0` compiles with SDK 10",
  "- **Playwright browsers are baked into `/ms-playwright` (chromium + headless shell), so `playwright install` is NOT needed**; they aren't on PATH (empty `which chromium` is normal) — use `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright` or `chromium.executablePath()`",
  "- Not found by `which` ≠ not installed; check `/ms-playwright` and `/usr/local/lib/node_modules` first",
  "",
  "## git",
  "",
  "- Cloning and git credentials: platform hosts are answered by the image-level credential helper (not in `~/.git-credentials`, don't change it); SSH keys / your own tokens (e.g. a GitHub PAT) are yours — append to `~/.git-credentials` (never rewrite it)",
  "- The platform doesn't clone or hand out git credentials, **and doesn't commit for you**: the first run runs `git init -b main` once, only for an application that isn't a repo yet",
  "- **Commit as soon as you are done**: when the task ends (created/modified files stay undelivered while untracked or dirty) run `git commit`, `git push` if there is a remote",
  "  Don't leave changes in the working tree — the workbench status light reads this; if it stays on you didn't wrap up",
  "- **Several repositories in one application: commit each separately** — the parent's repository does **not** contain subdirectory ones; committing there does nothing",
  "- No remote yet ⇒ remind the user to bind a remote repo first (the platform won't do it for you)",
  "",
  "## GitHub fetching: check resolution before blaming the network",
  "",
  "- Egress isn't blocked, but the corporate DNS often points `github.com` / `api.github.com` at one or two **unreachable stale edge addresses** (TCP connects, TLS handshakes, HTTP never answers) — when `git clone` keeps timing out, suspect resolution first",
  "- 3-second verdict (a pass confirms it is resolution): `timeout 10 curl -s -o /dev/null -w \"%{http_code}\\n\"",
  "--max-time 8 --resolve github.com:443:<candidate IP> https://github.com`; try candidates until one returns 2xx/3xx and use it as the usable IP; if `getent hosts github.com` shows a different address, you're hit.",
  "- While it works: start the pinned proxy the platform ships — `python3 ~/bin/github-pinproxy.py` (loopback only; port is in the usage comment on line 1, don't change it platform-side; pass an argument if taken) — then `git -c http.proxy=http://127.0.0.1:<port> fetch origin`, which **keeps the full history** (git has no `https.proxy` key; `http.proxy` covers https remotes too). Writing your own? Put it under `~/bin`, not `/tmp` (not persistent).",
  "- Fallback (no proxy): take the default-branch snapshot from `codeload.github.com/<owner>/<repo>/tar.gz/HEAD` — **no history**; `git fetch` with the method above restores it.",
  "- There is **no ssh client in the container**; don't plan an SSH fallback; `codeload.github.com` is usually unaffected by this resolution problem.",
].join('\n');

/**
 * 追加段的节标题与引言（**由平台撰写**，管理员正文由代码逐字节接在后面）。
 * 措辞是契约定稿的（§5），要改先改契约。
 *
 * 末尾那**两个**空数组项就是「引言与正文之间恰好一个空行」这件事本身：`join('\n')` 之后
 * 串以 `…第 N 条」。\n\n` 收尾（`docs/api/portal.md` §4.19-3 的样例在引言
 * 与 `<逐字照搬的管理员正文>` 之间画的就是一个空行）。少一项就紧贴（评审 R5 抓的现场：真机宿主
 * 文件里正文直接贴在引言下面），多一项就成两个空行 ⇒ 判据 `P3` 两头都钉：恰好一个，多一个也红。
 */
export const AGENTS_MD_ADDENDUM_HEADER = [
  '## 平台补充约定（由平台管理员撰写）',
  '',
  '> 本节是对上面平台约定的**补充**。与上面的硬约束（预览链路那 8 条）冲突时，**以上面为准**；',
  '> 除非本节明确写出「覆盖上面第 N 条」。',
  '',
  '',
].join('\n');

/**
 * `AGENTS_MD_ADDENDUM_HEADER` 的**英文版**（issue #1008 方案 A）。结构与中文版**逐项同形**：
 * 6 个数组项、末尾**两个**空项（= 引言与管理员正文之间恰好一个空行，判据 `P3` 的同一口径）。
 */
export const AGENTS_MD_ADDENDUM_HEADER_EN = [
  "## Platform addendum (written by the platform administrator)",
  "",
  "> This section **supplements** the platform conventions above; where it conflicts with the hard constraints above (the 8 preview-access items), **the above wins**;",
  "> unless this section explicitly says \"overrides item N above\".",
  "",
  "",
].join('\n');

/** 标识行：两种模式下都由代码追加，永远是文件最后一行（不可被管理员编辑）。 */
export function agentsMdIdentityLine(fdeName, locale = 'zh-CN') {
  return locale === 'en' ? `(FDE identity: ${fdeName})` : `（FDE 标识：${fdeName}）`;
}

/**
 * 渲染整份 `~/AGENTS.md`。
 *
 * @param {object} [opts] `{ fdeName, addendum = '', override = '' }`
 *   `addendum` / `override` 来自 `platform_prompts`（`portal/src/platform-prompts.js` 的读侧）；
 *   **缺省 `''` ⇒ 逐字节等于本单之前的输出**（判据 `M1`）。
 */
export function renderHomeAgentsMd({ fdeName, addendum = '', override = '', locale = 'zh-CN' } = {}) {
  const en = locale === 'en';
  const body = override !== ''
    ? String(override)
    : (en ? AGENTS_MD_TEMPLATE_BODY_EN : AGENTS_MD_TEMPLATE_BODY);
  const addBlock = addendum === ''
    ? ''
    : `${AGENTS_MD_SECTION_SEPARATOR}${en ? AGENTS_MD_ADDENDUM_HEADER_EN : AGENTS_MD_ADDENDUM_HEADER}${String(addendum)}`;
  return `${body}${addBlock}${AGENTS_MD_SECTION_SEPARATOR}${agentsMdIdentityLine(fdeName, locale)}\n`;
}

/**
 * 渲染字节预算的**常量部分**（写侧那条 SQL 要拿它当参数，见 `platform-prompts.js` 的 `SAVE_SQL`）。
 *
 * 为什么要有这张表：注入侧（`runner/lib/agents-md.js`）对**整份文件**有 16 KiB 上限，超了**静默截断**
 * 只留 marker ⇒ 写侧必须在保存前算出「渲染后的整份文件多大」。而那条 SQL 是一体的（旧值 + upsert +
 * 审计同一条语句，并发下 `previous_*` 才取得到紧邻的旧值），渲染算术只能在 SQL 里做，
 * 于是**常量由 JS 算好当参数送进去**（SQL 里不抄数字，口径同 0036 的 `$5/$6`）。
 *
 * 算术（`agentsMdRenderedBytes`）与真渲染（`renderHomeAgentsMd`）的等价性由
 * `portal/test/platform-prompts.test.js` 的 P6b 逐组钉住，不是靠注释声明。
 *
 * ⚠ **两种名字，两种用途**（评审 F2，口径：契约 §4）：
 *   * **预览**（DTO 的 `effectiveText` / `templateBytes`）用示例名 `AGENTS_MD_EXAMPLE_FDE_NAME`：
 *     那是给人看的一份样例，要短要好看。
 *   * **写侧闸**用**最长合法工位名**（`agentsMdGateRenderBudget()`）：保存时不知道这份文件会渲染给
 *     哪些工位，而标识行长度随工位名变（`example` 7 字符 vs 合法上限 63 字符 ⇒ 56 字节的洞）；
 *     拿示例名卡 16 KiB 会放进一些「今天没超、下一个 63 字符的工位一渲染就超」的输入，
 *     而超那一档的后果是注入侧**静默截断**（写侧闸存在的全部理由）。长度从
 *     `projects.js` 的 `FDE_NAME_RE` 单一真相导出（`FDE_NAME_MAX_LEN`），这里不抄 `63`。
 */
export function agentsMdRenderBudget({ fdeName = AGENTS_MD_EXAMPLE_FDE_NAME } = {}) {
  const sepBytes = Buffer.byteLength(AGENTS_MD_SECTION_SEPARATOR);
  return {
    fdeName,
    separatorBytes: sepBytes,
    // 保存时不知道将来会渲染给哪种语言的工位 ⇒ 按两种语言里更大的那份算（issue #1008）。
    templateBytes: Math.max(
      Buffer.byteLength(AGENTS_MD_TEMPLATE_BODY),
      Buffer.byteLength(AGENTS_MD_TEMPLATE_BODY_EN)
    ),
    // 追加段里除管理员正文本身之外的一切：前面的分隔 + 节标题与引言。
    // #1008：节标题也分语言（英文那份 291 B > 中文 242 B）⇒ 同样按最坏情况取大。
    // 少了这一格，「中文装得下、英文节标题把那 49 B 顶过 16 KiB」的输入会被放过（= D2 的洞）。
    addendumOverheadBytes: sepBytes + Math.max(
      Buffer.byteLength(AGENTS_MD_ADDENDUM_HEADER),
      Buffer.byteLength(AGENTS_MD_ADDENDUM_HEADER_EN),
    ),
    // 尾部：分隔 + 标识行 + 文件末尾那个换行。
    identityTailBytes: sepBytes
      + Math.max(
        Buffer.byteLength(agentsMdIdentityLine(fdeName, 'zh-CN')),
        Buffer.byteLength(agentsMdIdentityLine(fdeName, 'en'))
      ) + 1,
  };
}

/**
 * 写侧渲染闸用的那份预算：标识行按**最长合法工位名**算（评审 F2）。
 *
 * 名字现算不存常量：`FDE_NAME_MAX_LEN` 是跨模块绑定，而本模块与 `platform-prompts.js` 互相 import
 * ⇒ 顶层读对面的名字就是 TDZ 风险（口径见 `platform-prompts.js` 头注释与本仓 `P11`）。
 * `FDE_NAME_RE` 只允许 ASCII `[a-z0-9-]` ⇒ 字符数 ≡ 字节数，重复那么多个 `a` 就是字节上的最坏情况。
 */
export function agentsMdGateFdeName() {
  return 'a'.repeat(FDE_NAME_MAX_LEN);
}

/** 写侧渲染闸的预算（与 `agentsMdRenderBudget` 同形状，只有标识行那一档不同）。 */
export function agentsMdGateRenderBudget() {
  return agentsMdRenderBudget({ fdeName: agentsMdGateFdeName() });
}

/** 按预算常量算「渲染后的整份文件字节数」（与 `renderHomeAgentsMd` 同口径，P6b 钉等价性）。 */
export function agentsMdRenderedBytes(
  budget, { addendum = '', override = '' } = {},
) {
  const bodyBytes = override === '' ? budget.templateBytes : Buffer.byteLength(String(override));
  const addBytes = addendum === ''
    ? 0
    : budget.addendumOverheadBytes + Buffer.byteLength(String(addendum));
  return bodyBytes + addBytes + budget.identityTailBytes;
}

/**
 * 内置模板正文的**最坏情况 token 数**（issue #1153，261214-26）：保存时不知道这份正文将来会注入给
 * 哪种语言的工位 ⇒ 中 / 英两份模板各估一次 token、取更大的那份（实测 zh ≈ 4180、en ≈ 3019）。
 *
 * 与上面字节预算 `templateBytes` 的取大口径**同形**，只是单位换成 token、估算器换成引擎那一份。
 * 这是 token 闸与 DTO 展示共用的**唯一一份**真相（不许在别处再估一遍）。
 */
export function agentsMdTemplateWorstTokens() {
  return Math.max(
    estimateTokens(AGENTS_MD_TEMPLATE_BODY),
    estimateTokens(AGENTS_MD_TEMPLATE_BODY_EN),
  );
}

/**
 * 「本次保存后会被注入的那段正文」的 token 数（写侧 token 闸的算的就是这个数）。
 *
 * 注入正文（261214-21 起）= `override || 内置模板`——**追加段与标识行都不进 prompt**，所以它们
 * 不进这道闸：
 *   - `override` 非空 ⇒ `estimateTokens(override)`（覆写文自己就是注入正文，与语言无关）；
 *   - `override` 为空 ⇒ 内置模板按**最坏情况**（中 / 英取大，见 `agentsMdTemplateWorstTokens`）。
 *
 * SQL 算不了 token ⇒ 这个数由 JS 算好后当参数喂进 `SAVE_SQL` 比较（见 `platform-prompts.js`）。
 */
export function agentsMdGateRenderTokens(override) {
  return String(override ?? '') !== ''
    ? estimateTokens(String(override))
    : agentsMdTemplateWorstTokens();
}

/**
 * 一段**已解析好的注入正文**的 token 数（DTO 展示「当前正文 tokens」用）。
 *
 * 与闸的差别只在：DTO 那一格显示的是**当前这一份**正文（按属主语言解析出的模板或覆写），
 * 而闸按**最坏情况**模板算。同一个估算器、同一个口径，只是喂进去的正文不同。
 */
export function agentsMdBodyInjectTokens(bodyText) {
  return estimateTokens(String(bodyText ?? ''));
}

/**
 * issue #595 §5：`~/.erix/capabilities.json` —— 市场与 runner 之间唯一的通道。
 * 三条硬要求（缺一就整个方案不成立）：
 *   ① **逐字节确定**：system 是引擎标记的 prompt 缓存稳定前缀，文件里出现时间戳就等于每次物化
 *      都把整条前缀缓存打飞（所以这里**没有** generated_at 这一项）；
 *   ② **不含密钥**：`~/.erix` 是 runner 文件面的只读例外（#259），agent `readFile` 直接读得到 ⇒
 *      这个文件一旦带上 token 就等于把密钥贴给模型。判据在 test/materializer.test.js 的 secret 扫描；
 *   ③ **空市场也是合法文件**：`{"version":1,"skills":[]}`，runner 读到它渲染出空段 = 提示词逐字节不变。
 * 排序在渲染侧再做一次（SQL 里也排）：两侧各自都能兑现字节确定性，判据不同源。
 * @param {Array<object>} capabilities §5 形状的条目（含 enabled=false 的，runner 要用它的 id）
 */
export function renderCapabilitiesJson(capabilities, mcpServers = []) {
  const list = Array.isArray(capabilities) ? capabilities : [];
  const skills = list
    .filter((s) => s && typeof s.id === 'string' && s.id.length > 0)
    .map((s) => ({
      id: s.id,
      name: typeof s.name === 'string' ? s.name : s.id,
      summary: typeof s.summary === 'string' ? s.summary : '',
      when_to_use: typeof s.when_to_use === 'string' ? s.when_to_use : '',
      enabled: s.enabled !== false,
      tools: (Array.isArray(s.tools) ? s.tools : []).filter((t) => typeof t === 'string'),
      // null = 包里没带 SKILL.md：runner 侧据此决定要不要提示「需要时 readFile」
      readme: typeof s.readme === 'string' ? s.readme : null,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // §5.2：MCP 段**只放路由信号**（name/description/exposure/tool_count），**不放工具名**——
  // 工具名进提示词就是几百 token，而工具清单已经在 `mcp.json` 里（runner 读得到）。
  const mcp = (Array.isArray(mcpServers) ? mcpServers : [])
    // hidden 不进清单：它在提示词里出现就等于告诉模型「有个用不了的东西」，纯噪音。
    .filter((s) => s && typeof s.name === 'string' && s.name !== '' && s.exposure !== 'hidden')
    .map((s) => ({
      name: s.name,
      description: typeof s.description === 'string' ? s.description : '',
      exposure: ['direct', 'deferred'].includes(s.exposure) ? s.exposure : 'deferred',
      tool_count: Array.isArray(s.tools) ? s.tools.length : 0,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return json({ version: 1, skills, mcp });
}

// P5 去项目化（directory-as-project §3/§5）：ports.json 升为 FDE 级单一文件 ~/.erix/ports.json——
// allocations 不再按项目分组（port_allocations.project_id 已退役，迁移 0008）。
export function renderPortsJson({ fdeName, allocations, generation, observedPorts = null }) {
  // schema 2（#361）：只载**分配事实**（哪些号归我 + 逐条现成 url），使用面事实不上文件。
  // 旧字段 state/role/run_id/scope/exposure 剃除：P5 后 role 恒 spare、run_id 恒 NULL、
  // state 只表示「放行过一次」——全是使用面幻觉，agent 消费不了还误导。
  // in_use = 新鲜观测镜像（≤45s）的**咨询位**：起服务前避开被占的口；仲裁仍是 bind()
  //（内核原子 test-and-set，EADDRINUSE 即拒绝）——平台不据观测做任何管控，#246 不变。
  // observedPorts=null ⇒ 无观测数据（旧 agentd / 观测表不可用），in_use 整体降级为 null（=「不知道」，≠空闲）。
  const ports = allocations.map((a) => Number(a.port)).sort((x, y) => x - y);
  return json({
    schema: 2,
    fde: fdeName,
    generation,
    block: ports.length > 0 ? { start: ports[0], end: ports[ports.length - 1] } : null,
    allocations: allocations.map((a) => ({
      port: Number(a.port),
      url: a.url,
      in_use: observedPorts === null ? null : observedPorts.includes(Number(a.port)),
    })),
  });
}

export function renderManifest({ fdeName, generation, entries, materializedAt }) {
  // files 键字典序（幂等序列化，user-space §5.5）。
  const keys = Object.keys(entries).sort();
  const files = {};
  for (const k of keys) {
    files[k] = { sha256: entries[k].sha256, revision: entries[k].revision };
  }
  return json({
    schema: 1,
    fde: fdeName,
    generation,
    materialized_at: materializedAt instanceof Date ? materializedAt.toISOString() : materializedAt,
    files,
  });
}

/**
 * 计算 hostPath（宿主路径 = <root>/<fde> 前缀 + 容器相对路径）。
 * 容器绝对路径 /home/erix/... → 宿主 <root>/<fde>/home/...。
 * D8 修订 + P5：projects/cache 是独立挂载（user-space §2.4），worktrees 挂载已拆除（#81 P2.5）。
 */
export function hostPathFor(root, fdeName, containerPath) {
  const rel = containerPath.replace(new RegExp(`^${CONTAINER_HOME}/`), '');
  const top = rel.split('/')[0];
  // 容器内 projects/cache 是独立挂载（user-space §2.4），直接映射到 <root>/<fde>/<top>；
  // 其余（home 内容：AGENTS.md、.erix/* 等）映射到 <root>/<fde>/home/<rel>。
  if (top === 'projects' || top === 'cache') {
    return path.join(root, fdeName, rel);
  }
  return path.join(root, fdeName, 'home', rel);
}

/**
 * 纯函数：由 DB desired state 渲染该 FDE 全部平台文件（不含 manifest）。
 * P5：项目级物化（.gitignore / .erix/ports.json / .erix/AGENTS.md）整体退役——平台文件只落家目录
 * 骨架 + FDE 级 ports.json；旧项目脚手架靠 stale 清理（manifest 机制）自然移除。
 * @returns { files: [{ containerPath, hostPath, content, mode }] }
 */
/**
 * 有效 MCP server 清单：**降级判定只做一次**，`mcp.json` 与 `capabilities.json` 共享同一份结果。
 * 为什么必须共享（审计必修）：两边各算一次时，超 64 KiB 的 `direct` server 在 mcp.json 里已降级成
 * `deferred`，而索引里仍写 `direct` ⇒ runner 按 direct 期待独立工具、实际一个都没有（静默不一致）。
 * @returns {Array<object>} 每项是 server 的浅拷贝，`exposure` 已是**生效值**
 */
export function effectiveMcpServers(servers, { log = null } = {}) {
  const list = Array.isArray(servers) ? servers : [];
  return list.map((s) => {
    if (!s || s.exposure !== 'direct') return s;
    const tools = Array.isArray(s.tools) ? s.tools : [];
    const bytes = Buffer.byteLength(JSON.stringify(tools.map((t) => ({ ...t }))), 'utf8');
    if (bytes <= MCP_MAX_SCHEMA_BYTES) return s;
    log?.warn?.(`[materializer] mcp direct 降级 deferred：server=${s.name} schema=${bytes}B > ${MCP_MAX_SCHEMA_BYTES}B`);
    return { ...s, exposure: 'deferred', tools: tools.map((t) => ({ name: t.name, description: t.description })) };
  });
}

export function buildFilePlan({ fdeName, baseDomain, llmBaseUrl, allocations, observedPorts, root, generation,
  capabilities = [], mcpServers = [], log = null }) {
  const files = [];
  const add = (containerPath, content, mode = FILE_MODE) => {
    files.push({ containerPath, hostPath: hostPathFor(root, fdeName, containerPath), content, mode });
  };

  // 工单 261214-21（用户 2026-12-14 拍板）：**平台约定不再物化成 `~/AGENTS.md`**——它在 claim 时随
  // ticket 的 `agents_md` 直接注入 system prompt（`internal.js` ⇒ `runner/worker.js`），盘上那份文件
  // 于是成了「第二本会过期的账」：改了 DB 要等对账、跑着的 run 还读旧值、模型也可能自己去 cat 它。
  // 现在**只注入、不落盘**。
  // 老容器盘上那份仍在：它不在本次 desired plan 里、又在 `isPlatformManagedPath()` 的集合里 ⇒
  // `collectStaleFiles()` 会把它当 stale 删掉（下一拍对账生效；用户自己建的同名文件不进 manifest，不动）。
  add(`${CONTAINER_HOME}/bin/github-pinproxy.py`, GITHUB_PINPROXY_SCRIPT);
  add(`${CONTAINER_HOME}/.erix/config.json`, renderConfigJson({ llmBaseUrl }));
  const effectiveMcp = effectiveMcpServers(mcpServers, { log });
  add(`${CONTAINER_HOME}/.erix/mcp.json`, renderMcpJson(effectiveMcp));
  add(`${CONTAINER_HOME}/.erix/ports.json`, renderPortsJson({ fdeName, allocations, observedPorts, generation }));
  // #595：能力市场索引。缺省空数组 ⇒ 没装任何东西时它就是个空清单文件（不是「文件不存在」），
  // runner 因此永远有一条确定的读路径，不必区分「没装」与「还没物化过」。
  add(`${CONTAINER_HOME}/.erix/capabilities.json`, renderCapabilitiesJson(capabilities, effectiveMcp));
  return files;
}

// ---------------------------------------------------------------------------
// 落盘（原子写 + 权限 + 属主 + 幂等 + manifest 提交点 + 删除清理）
// ---------------------------------------------------------------------------

/**
 * 创建 materializer（root/uid/gid 可注入，供单测隔离；生产 root=0, uid/gid=1000）。
 */
export function createMaterializer({ root, uid = 1000, gid = 1000, log = console }) {
  if (!root) throw new Error('materializer root is required');

  function ensureWorkspaceDirs(files) {
    // 顶层 userspace root：0755 root:root（仅 portal 可写，user-space §6.2）。
    ensureDirSafe(root, root, { mode: 0o755, uid: null, gid: null, log });
    // 逐文件父目录：<root>/<fde> 及以下工作区目录传 2770（落盘 0770，见 WORKSPACE_DIR_MODE 注释），.erix 0750，属主 erix(1000)。
    const seen = new Set();
    for (const f of files) {
      const dir = path.dirname(f.hostPath);
      const rel = path.relative(path.resolve(root), path.resolve(dir));
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      let acc = path.resolve(root);
      for (const seg of rel.split(path.sep)) {
        acc = path.join(acc, seg);
        if (seen.has(acc)) continue;
        seen.add(acc);
        const mode = seg === '.erix' ? ERIX_DIR_MODE : WORKSPACE_DIR_MODE;
        ensureDirSafe(root, acc, { mode, uid, gid, log });
      }
    }
  }

  /**
   * 渲染 + 落盘该 FDE 全部平台文件 + manifest（提交点）。
   * 返回 manifest 内容与最终 generation（供测试断言）。
   */
  async function materialize({ fdeName, baseDomain, llmBaseUrl, allocations, observedPorts, generation, prevManifest,
    capabilities = [], mcpServers = [], materializedAt = new Date() }) {
    const rootReal = path.resolve(root);
    const prevFiles = (prevManifest && prevManifest.files) || {};

    const files = buildFilePlan({ fdeName, baseDomain, llmBaseUrl, allocations, observedPorts, root: rootReal, generation,
      capabilities, mcpServers, log });

    ensureWorkspaceDirs(files);

    // 3) 逐文件原子写（内容不变则跳过，user-space §8.2）；记录最终 entries。
    // F6：用 lstat 判断（不跟随 symlink）——即使同内容，目标为 symlink 也强制走 atomicWriteFile，
    //    由 assertSafePath 拒绝（materialize_path_tampered），绝不静默保留 symlink。
    const entries = {};
    let contentChanged = false;
    for (const f of files) {
      const prev = prevFiles[f.containerPath];
      const newSha = sha256(f.content);
      let current = null;
      let isSymlink = false;
      try {
        const st = fs.lstatSync(f.hostPath);
        if (st.isSymbolicLink()) isSymlink = true;
        else current = readFileIfExists(f.hostPath);
      } catch {
        current = null;
      }
      const changed = isSymlink || current !== f.content;
      if (changed) contentChanged = true;
      const revision = changed ? (prev?.revision ?? 0) + 1 : (prev?.revision ?? 0);
      if (changed) {
        atomicWriteFile(f.hostPath, f.content, { mode: f.mode, root: rootReal });
      }
      entries[f.containerPath] = { sha256: newSha, revision };
    }

    // M2：stale-only 变更也算「变更」——本次实际会删除的 stale 文件数 > 0 时，materialized_at 必须更新。
    // 预扫描（不实际删除），保证「先备好新 manifest 再删除」的提交点顺序不被打乱。
    const desiredPaths = new Set(Object.keys(entries));
    const staleScan = collectStaleFiles(prevFiles, desiredPaths, rootReal, fdeName);
    const anyChanged = contentChanged || staleScan.candidates.length > 0;

    // F8：内容未变（且无 stale 删除）时沿用旧 manifest 的 materialized_at，保证同快照字节级相同（幂等）。
    const effectiveMaterializedAt = (!anyChanged && prevManifest?.materialized_at)
      ? prevManifest.materialized_at
      : materializedAt;

    // 4) 提交点（F5）：新 manifest 先写 tmp（不 rename）→ 删除 stale → 最后 rename manifest。
    //    先备好新 manifest 再删除，避免「删了 stale 才发现 manifest 写失败」破坏旧版本。
    const manifestPath = path.join(rootReal, fdeName, 'home', '.erix', 'manifest.json');
    const manifestContent = renderManifest({ fdeName, generation, entries, materializedAt: effectiveMaterializedAt });
    if (readFileIfExists(manifestPath) !== manifestContent) {
      const tmp = writeTempFile(manifestPath, manifestContent, { mode: MANIFEST_MODE, root: rootReal });
      try {
        removeStaleFiles(prevFiles, desiredPaths, rootReal, fdeName, log);
        // L5：commitTempFile 返回 false（rename 已提交但目录 fsync 失败）时按失败处理，不标记发布成功。
        if (!commitTempFile(tmp, manifestPath, { root: rootReal })) {
          throw new Error(`fsync directory failed after manifest rename: ${manifestPath}`);
        }
      } catch (err) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
        throw err;
      }
    } else {
      removeStaleFiles(prevFiles, desiredPaths, rootReal, fdeName, log);
    }

    return { generation, manifest: manifestContent, files: entries };
  }

  return { materialize, ensureWorkspaceDirs };
}

/**
 * 平台管理路径的精确判定（不用「后缀猜」）：只认平台自己会生成的路径——
 * home/.erix 目录、home/AGENTS.md（精确）、projects/<project>/.gitignore（恰好在项目根）、
 * projects/<project>/.erix/*。用户自建的嵌套 .gitignore/AGENTS.md（如 projects/<project>/<repo>/.gitignore）不在此列。
 *
 * 导出理由（工单 feat-261012-01）：`~/AGENTS.md` 自 #257/#258 起是平台约束的**单一真相**，
 * 「它算平台文件」这条判定必须直接钉住（`portal/test/materializer.test.js`）——走行为面只能证伪
 * 反面（用户嵌套同名文件存活），正面分支（rel === 'AGENTS.md'）因为 AGENTS.md 恒在 desired plan 里
 * 而无法从 stale 清理路径跑到。
 */
export function isPlatformManagedPath(containerPath) {
  if (typeof containerPath !== 'string' || !containerPath.startsWith(`${CONTAINER_HOME}/`)) return false;
  const rel = containerPath.slice(CONTAINER_HOME.length + 1);
  if (rel === 'AGENTS.md') return true;
  if (rel === 'bin/github-pinproxy.py') return true;
  if (rel.startsWith('.erix/')) return true;
  if (!rel.startsWith('projects/')) return false;
  const parts = rel.split('/');
  // projects/<project>/.gitignore（项目根，不含再往下的嵌套 repo 路径）
  if (parts.length === 3 && parts[2] === '.gitignore') return true;
  // projects/<project>/.erix/<file>
  if (parts.length === 4 && parts[2] === '.erix') return true;
  return false;
}

/**
 * 预扫描上一版 manifest 中需要删除的 stale 文件（不实际删除）。
 * 返回 { candidates: [{containerPath, hostPath}], skipped: [{containerPath, message}] }。
 * 与 removeStaleFiles 共用同一判定，保证「预判将被删」与「实际删除」一致。
 */
function collectStaleFiles(prevFiles, desiredContainerPaths, root, fdeName) {
  const rootReal = path.resolve(root);
  const fdeRoot = path.resolve(rootReal, fdeName);
  const candidates = [];
  const skipped = [];
  for (const containerPath of Object.keys(prevFiles)) {
    if (desiredContainerPaths.has(containerPath)) continue;
    try {
      // F1：删除路径来自磁盘 prevManifest，不可信——无论是否平台管理路径，先重新规范化 + assertSafePath，
      // 强制处于当前 FDE root 之内；任何逃逸 / 含 symlink 的可疑路径跳过并告警（不删、不 500）。
      const hostPath = path.resolve(hostPathFor(rootReal, fdeName, containerPath));
      const rel = path.relative(fdeRoot, hostPath);
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`stale path escapes FDE root: ${containerPath}`);
      }
      assertSafePath(fdeRoot, hostPath);
      // 只清理「平台管理路径集合」中、且已不在本次 desired plan 的文件；其余一律不动（不告警，属用户自建文件）。
      if (!isPlatformManagedPath(containerPath)) continue;
      if (fs.existsSync(hostPath)) candidates.push({ containerPath, hostPath });
    } catch (e) {
      skipped.push({ containerPath, message: e.message });
    }
  }
  return { candidates, skipped };
}

function removeStaleFiles(prevFiles, desiredContainerPaths, root, fdeName, log) {
  const { candidates, skipped } = collectStaleFiles(prevFiles, desiredContainerPaths, root, fdeName);
  for (const s of skipped) {
    log.warn?.(`[materializer] skip stale file ${s.containerPath}: ${s.message}`);
  }
  let deleted = 0;
  for (const { containerPath, hostPath } of candidates) {
    try {
      fs.unlinkSync(hostPath);
      deleted += 1;
    } catch (e) {
      log.warn?.(`[materializer] skip stale file ${containerPath}: ${e.message}`);
    }
  }
  return deleted;
}

// ---------------------------------------------------------------------------
// materialize_outbox 消费（revision head / latest-wins / 失败退避）
// ---------------------------------------------------------------------------

const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
const MAX_ATTEMPTS = 5;

// issue #506（空闲退避）：与 routes.js 同一形状、同一价。旧代码固定 `sleep(250)` 且 `BACKOFF_MS`
// 只服务异常分支 ⇒ 平台完全空闲时两个循环仍各 4 拍/秒，每拍 4~5 条语句（2026-11-14 实测：
// 空闲态 26.4 事务/秒、64.2 次表扫/秒）。本循环的 `runMaterializerOnce` **本来就**返回
// `{ processed, claimed }`，所以这里的退避信号直接用 `claimed`（= 本次认领了几行）。
// 旋钮：MATERIALIZE_IDLE_BACKOFF_MAX_MS（默认 2000）/ MATERIALIZE_ORPHAN_RECOVERY_INTERVAL_MS（默认 10000）。
// 没动（红线）：认领 SQL 语义、`lease_until` 租约、revision head / latest-wins 与失败重试状态机。
const IDLE_TICK_MS = 250;
const IDLE_BACKOFF_MAX_MS_DEFAULT = 2000;
const ORPHAN_RECOVERY_INTERVAL_MS_DEFAULT = 10000;

// issue #506 评审（copilot 验收意见①）：与 routes.js 同一处修法——退避时长最终交给 `setTimeout`，
// 而 Node 的 timer 只吃 **32 位有符号整数**（现查 v22.23.2：`setTimeout(()=>{}, 3e9)` 打印
// `Timeout duration was set to 1.`）⇒ 把 `MATERIALIZE_IDLE_BACKOFF_MAX_MS` 配成 3e9 不是「退避变长」，
// 而是**退化成 1ms 空转**，比 #506 要修的 250ms 空转更糟。故旋钮带安全上限，越界**回落默认 + warn**。
const NODE_TIMER_MAX_MS = 2147483647;
// 业务上限：空闲退避超过 60s 对 outbox 消费没意义（用户改一次配置要等一分钟才落到盘上）。
export const MAX_BACKOFF_MS_SAFE = Math.min(NODE_TIMER_MAX_MS, 60_000);
// 孤儿回收间隔 = 崩溃恢复的最长延迟，10min 内可接受，但同样不许越 Node timer 上限。
const ORPHAN_RECOVERY_INTERVAL_MS_SAFE = Math.min(NODE_TIMER_MAX_MS, 600_000);

// 严格正整数：**trim 后整串**必须全是十进制数字（copilot 第四轮复审③）。
// 改前用 `parseInt(raw, 10)`（前缀匹配），它吃的是**前缀**⇒ `'1e4'` → **1**、`'10000abc'` → **10000**，两种都**静默**：
//   · `*_ORPHAN_RECOVERY_INTERVAL_MS=1e4`（运维习惯把 10000 写成 `1e4`）的真实后果是回收间隔变成 **1ms**
//     ⇒ 那条与有没有活无关的回收**每拍都跑**，把 #506 刚省下来的空闲开销原样吐回去；
//   · `'10000abc'` 则是「配了一个垃圾值，却按 10000 生效」——比直接不认更难查。
// 口径：**先 trim 再整串匹配**——前后空格算合法（compose / env-file 里带空格很常见，与既有 `.trim()` 一致），
// 但 `+10000` / `1_0000` / `0x10` / `1e4` / `10000abc` 一律不认 ⇒ 回落默认 + warn（与越界同一口径）。
const STRICT_POSITIVE_INT_RE = /^\d+$/;


/**
 * 正整数 env（issue #506 评审①）。非法值 / 越界一律**回落默认并 warn**（越界绝不静默夹取——
 * 夹取会让运维以为配置生效了，而真实后果是 Node 把 3e9 截成 1ms 空转）。没配（空串）静默用默认。
 * 「非法」的判定在第四轮复审③ 收紧为**整串严格匹配**：`parseInt('1e4', 10) === 1` 这类前缀误读
 * 会把孤儿回收间隔变成 1ms（每拍跑），宁可不认并 warn，也不要静默按一个谁都没写的值跑。
 * @param {string} name @param {number} fallback @param {{max?: number, log?: object}} [opts]
 */
function envInt(name, fallback, { max = MAX_BACKOFF_MS_SAFE, log = console } = {}) {
  const raw = String(process.env[name] ?? '').trim();
  if (raw === '') return fallback;
  // 不认前缀匹配：整串不是纯数字就当 NaN，与「非法值」走同一条回落分支（copilot 第四轮复审③）。
  const n = STRICT_POSITIVE_INT_RE.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n) || n <= 0) {
    log.warn?.(`[env] ${name}=${raw} 不是严格正整数（trim 后整串必须是十进制数字；'1e4' / '10000abc' 这类科数或带尾巴的值不认）`
      + ` ⇒ 回落默认 ${fallback}ms（这行配置没生效）`);
    return fallback;
  }
  if (n > max) {
    log.warn?.(`[env] ${name}=${n} 超过安全上限 ${max}ms ⇒ 回落默认 ${fallback}ms`
      + `（不夹取：夹取会让人以为这行配置生效了）`);
    return fallback;
  }
  return n;
}

/**
 * issue #506：第 `idleTicks` 个**连续空闲拍**该等多久。`idleTicks = 0` 表示上一拍认领到了活
 * ⇒ 回基准 250ms；否则 250 起指数翻倍、夹在 `maxMs`（默认 2000）封顶。
 * 导出的理由：判据是「退避真的发生」，阶梯必须能被直接读出而不是靠间接推。
 *
 * issue #506 评审①：这里**自己也夹一次**（不假定调用方已经过 `envInt`）——直接调用方传 3e9 就会
 * 造出 1ms 空转。返回值恒在 `[IDLE_TICK_MS, MAX_BACKOFF_MS_SAFE]`。
 */
export function idleDelayMs(idleTicks, maxMs = IDLE_BACKOFF_MAX_MS_DEFAULT) {
  if (!(idleTicks > 0)) return IDLE_TICK_MS;
  const cap = Number.isFinite(maxMs) && maxMs > 0
    ? Math.min(Math.max(IDLE_TICK_MS, maxMs), MAX_BACKOFF_MS_SAFE) // 下限：配置不许把基准节拍压低
    : IDLE_BACKOFF_MAX_MS_DEFAULT;                                 // NaN / Infinity / 负数 ⇒ 生产默认
  return Math.min(IDLE_TICK_MS * 2 ** (idleTicks - 1), cap);
}

/**
 * issue #506：可中断 sleep —— `stop()` 不许再等满一个退避窗口（旧代码退避到 2s 时，优雅关闭
 * 最多要白等 2s，测试里也会挂住）。resolve(true)=睡满了，resolve(false)=被 abort。
 * @param {number} ms @param {AbortSignal} [signal]
 */
export function sleepCancellable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve(false);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readFdeDesiredState(pool, fdeId, config, log = console) {
  // issue #183：awaiting_credential 也是「活」状态（容器/工作区已在，只是 Git 凭据待补），
  // 平台文件应照常物化——凭据待补不应阻塞 ~/.erix（否则 agent 每次 run 都 ENOENT config.json）。
  // 仅排除 disabled（offboarding 后不再物化）。
  const user = await pool.query(
    `SELECT id, fde_name FROM users WHERE id = $1 AND status IN ('active', 'awaiting_credential')`,
    [fdeId],
  );
  if (user.rows.length === 0) return null;
  const fdeName = user.rows[0].fde_name;
  // P5：FDE 级单一 ports.json——allocations 平铺（不再按项目分组；projects 表不再参与物化）。
  const allocs = await pool.query(
    `SELECT id, scope, port, role, run_id, url, exposure, state
       FROM port_allocations WHERE fde_id = $1 AND state <> 'released' ORDER BY port`,
    [fdeId],
  );
  // #361：in_use 咨询位的数据源 = 新鲜观测（与门户列端点同口径 45s）。观测表不可用 ⇒ null 降级，
  // 分配告知照常——ports.json 的第一职责（告知分配）永不被观测面拖死。
  let observedPorts = null;
  try {
    const obs = await pool.query(
      `SELECT DISTINCT port FROM port_observations
        WHERE fde_id = $1 AND observed_at > now() - interval '${OBSERVATION_FRESHNESS_SECONDS} seconds'`,
      [fdeId],
    );
    observedPorts = obs.rows.map((r) => Number(r.port));
  } catch {
    // 观测表缺失/读失败：咨询位降级 null
  }
  // #595 §5：市场索引按 fde 现查。读失败 ⇒ 空数组 + 一条 warn，**绝不让这轮对账停**：
  // 市场读不到与 ports.json 读不到不是一个量级——前者只是「模型这次看不见技能」，
  // 后者才是平台文件面的事故。让 0039 的读面问题把整条物化链打死是本末倒置。
  // ⚠ 降级成**空清单**而不是「保留上一次的值」：P0 没有缓存层，读不到时写旧值会让
  //   「库里已卸、文件里还写着」变成一份没人负责的幽灵账（§5 允许两种做法，这里选空）。
  let capabilities = [];
  try {
    capabilities = await listCapabilitiesForFde(pool, fdeId);
  } catch (err) {
    log.warn?.(`[materializer] capabilities read failed fde=${fdeId}: ${err.message}`);
  }
  // §5.1：MCP server 清单（只取 published && enabled && 非 hidden）。与 skills 同一条降级口径：
  // 读失败 ⇒ 空数组 + warn，**不让对账停**（最坏结果是这一轮容器里没有 MCP，而不是平台文件面崩掉）。
  let mcpServers = [];
  try {
    mcpServers = await listMcpServersForFde(pool, fdeId);
  } catch (err) {
    log.warn?.(`[materializer] mcp servers read failed fde=${fdeId}: ${err.message}`);
  }
  return {
    fdeName,
    allocations: allocs.rows,
    observedPorts,
    capabilities,
    mcpServers,
    llmBaseUrl: config.llmPublicBaseUrl,
    baseDomain: config.baseDomain,
  };
}

async function readPrevManifest(root, fdeName) {
  const p = path.join(root, fdeName, 'home', '.erix', 'manifest.json');
  const raw = readFileIfExists(p);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 领取 materialize_outbox head 行（revision==head），并丢弃 revision<head 的晚到旧事件。 */
async function claimMaterializeRows(pool, workerId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE materialize_outbox o
         SET state = 'published', published_at = now(), last_error = NULL
        FROM materialize_revisions r
       WHERE o.fde_id = r.fde_id AND o.revision < r.revision AND o.state = 'pending'`,
    );
    const rows = await client.query(
      `UPDATE materialize_outbox o
          SET state = 'processing', claimed_at = now(), lease_until = now() + interval '60 seconds', worker_id = $1
        WHERE o.state = 'pending'
          AND o.id IN (
            SELECT o2.id FROM materialize_outbox o2
            JOIN materialize_revisions r ON r.fde_id = o2.fde_id AND r.revision = o2.revision
            WHERE o2.state = 'pending'
            ORDER BY o2.created_at
            FOR UPDATE OF o2 SKIP LOCKED
            LIMIT 10
          )
        RETURNING o.id, o.fde_id, o.revision, o.op`,
      [workerId],
    );
    await client.query('COMMIT');
    return rows.rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function markMaterializePublished(pool, id) {
  await pool.query(
    `UPDATE materialize_outbox SET state = 'published', published_at = now(), last_error = NULL WHERE id = $1`,
    [id],
  );
}

async function markMaterializeFailed(pool, id, error) {
  const r = await pool.query(
    `UPDATE materialize_outbox SET attempts = attempts + 1, last_error = $2,
       state = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE 'pending' END,
       claimed_at = NULL, lease_until = NULL, worker_id = NULL
     WHERE id = $1 RETURNING state`,
    [id, String(error?.message ?? error), MAX_ATTEMPTS],
  );
  return r.rows[0]?.state;
}

/**
 * 消费一轮 materialize_outbox。返回 { processed, stale } 供测试/观测。
 */
export async function runMaterializerOnce(pool, config, { log = console, workerId = 'materializer-1' } = {}) {
  const mat = createMaterializer({
    root: config.userSpaceRoot,
    uid: config.fdeUid ?? 1000,
    gid: config.fdeGid ?? 1000,
    log,
  });
  const rows = await claimMaterializeRows(pool, workerId);
  let processed = 0;
  for (const row of rows) {
    try {
      const state = await readFdeDesiredState(pool, row.fde_id, config, log);
      if (!state) {
        await markMaterializePublished(pool, row.id);
        continue;
      }
      const prevManifest = await readPrevManifest(config.userSpaceRoot, state.fdeName);
      // 工单 261214-21：平台提示词**不再参与物化**（它走 claim ticket 注入），所以这里也不读它——
      // 少一条每拍一次的 DB 查询，且物化结果与提示词内容彻底解耦（改提示词不再触发对账）。
      await mat.materialize({
        fdeName: state.fdeName,
        baseDomain: state.baseDomain,
        llmBaseUrl: state.llmBaseUrl,
        allocations: state.allocations,
        observedPorts: state.observedPorts,
        // #595：市场索引随 desired state 一起下来（读失败时是空数组，见 readFdeDesiredState）
        capabilities: state.capabilities,
        // #608：MCP server 清单同理（只取 published && enabled && 非 hidden）
        mcpServers: state.mcpServers ?? [],
        generation: Number(row.revision),
        prevManifest,
      });
      await markMaterializePublished(pool, row.id);
      processed += 1;
    } catch (err) {
      log.warn?.(`[materializer] failed fde=${row.fde_id}: ${err.message}`);
      await markMaterializeFailed(pool, row.id, err);
    }
  }
  return { processed, claimed: rows.length };
}

/** 崩溃恢复：回收 processing 且租约过期的孤儿行（materializer 启动/定时调用）。 */
export async function recoverMaterializeOrphans(pool) {
  await pool.query(
    `UPDATE materialize_outbox
        SET state = 'pending', attempts = attempts + 1, claimed_at = NULL, lease_until = NULL, worker_id = NULL
      WHERE state = 'processing' AND lease_until < now()`,
  );
}

/** 启动全量重物化所有 FDE（portal 重启后从 DB 重建缺失状态，user-space §8.1）。 */
export async function rebuildAllFdes(pool, config, { log = console } = {}) {
  const mat = createMaterializer({
    root: config.userSpaceRoot,
    uid: config.fdeUid ?? 1000,
    gid: config.fdeGid ?? 1000,
    log,
  });
  const users = await pool.query(
    // issue #183：与 readFdeDesiredState 同口径——awaiting_credential 照常物化，disabled 跳过。
    `SELECT id, fde_name FROM users WHERE fde_name IS NOT NULL AND status IN ('active', 'awaiting_credential')`,
  );
  for (const u of users.rows) {
    const state = await readFdeDesiredState(pool, u.id, config, log);
    if (!state) continue;
    const rev = await pool.query(`SELECT revision FROM materialize_revisions WHERE fde_id = $1`, [u.id]);
    const generation = Number(rev.rows[0]?.revision ?? 1);
    const prevManifest = await readPrevManifest(config.userSpaceRoot, state.fdeName);
    // 同 `runMaterializerOnce`：提示词不参与物化（见那里的注释）。
    await mat.materialize({ ...state, generation, prevManifest });
  }
  return users.rows.length;
}

/** 启动一个常驻消费循环（由 cli serve 调用）。 */
export function startMaterializerLoop(pool, config, {
  log = console,
  workerId = 'materializer-1',
  onPause,
  // issue #506 旋钮与可测缝：生产不传 ⇒ 真 setTimeout / Date.now / env 默认值。
  sleep = sleepCancellable,
  now = () => Date.now(),
  // #506 评审①：旋钮带上安全上限；越界/非法 ⇒ 回落默认 + warn（`log` 在同一参数列表里已先绑定）。
  idleBackoffMaxMs = envInt('MATERIALIZE_IDLE_BACKOFF_MAX_MS', IDLE_BACKOFF_MAX_MS_DEFAULT, { max: MAX_BACKOFF_MS_SAFE, log }),
  orphanRecoveryIntervalMs = envInt('MATERIALIZE_ORPHAN_RECOVERY_INTERVAL_MS', ORPHAN_RECOVERY_INTERVAL_MS_DEFAULT, { max: ORPHAN_RECOVERY_INTERVAL_MS_SAFE, log }),
} = {}) {
  let consecutiveFailures = 0;
  let idleTicks = 0;                                 // 连续认领 0 行的拍数；认领到活就清 0
  let lastOrphanRecoveryAt = Number.NEGATIVE_INFINITY; // 首拍必跑（保留原语义：启动就回收孤儿）
  const abort = new AbortController();
  const done = (async () => {
    // 启动全量重物化（幂等：内容不变不重写，user-space §8.1）。
    try {
      await rebuildAllFdes(pool, config, { log });
    } catch (err) {
      log.warn?.(`[materializer] startup rebuild failed: ${err.message}`);
    }
    while (!abort.signal.aborted) {
      try {
        // #506：孤儿回收是一条与「本轮有没有活」无关的 UPDATE ⇒ 独立节拍（默认 10s）。
        const tickAt = now();
        if (tickAt - lastOrphanRecoveryAt >= orphanRecoveryIntervalMs) {
          await recoverMaterializeOrphans(pool);
          lastOrphanRecoveryAt = tickAt;
        }
        const { claimed = 0 } = await runMaterializerOnce(pool, config, { log, workerId });
        consecutiveFailures = 0;
        idleTicks = claimed > 0 ? 0 : idleTicks + 1;
        if (!(await sleep(idleDelayMs(idleTicks, idleBackoffMaxMs), abort.signal))) break;
      } catch (err) {
        consecutiveFailures += 1;
        log.warn?.(`[materializer] loop error: ${err.message}`);
        onPause?.('materializer', err);
        const backoff = BACKOFF_MS[Math.min(consecutiveFailures - 1, BACKOFF_MS.length - 1)];
        if (!(await sleep(backoff, abort.signal))) break;
      }
    }
  })();
  // issue #506 评审③：`done` 是裸 async IIFE 的 Promise，`cli.js` 过去不消费它 ⇒ 循环里
  // `onPause` / `log.warn` / 注入的 `sleep` 在异常分支抛错时，`done` 变 rejected 且无人 catch
  // = **未捕获拒绝**（本仓已知陷阱：测试摘要全绿，进程却 rc=1）。所以启动时**立刻**挂处理器。
  // 语义没动：`done` 仍是同一个 promise（await 它照样看到 resolve/reject），`settled` 是
  // 「永不拒绝」的那份，给只想等退出、不关心失败细节的调用方用。
  let loopFailure = null;
  const settled = done.catch((err) => {
    loopFailure = err;
    try {
      log.warn?.(`[materializer] 消费循环异常退出（已就地接住，未成为未捕获拒绝）：${err?.message ?? err}`);
    } catch {
      // 日志面自己坏了（注入的 log.warn 抛错）不许再制造第二条未捕获拒绝
    }
  });
  return {
    stop() {
      abort.abort(); // 可中断：否则退避到 2000ms 时优雅关闭要白等 2s
    },
    done, // 循环真正退出时 resolve（优雅关闭与单测可 await；拒绝也照原样冒给 await 它的人）
    // #506 评审③：已挂拒绝处理器的版本（永不拒绝）。优雅关闭走 `stopLoopsAndWait` 用它也行，
    // 单测想断言「没有未捕获拒绝」时 await 这一份，不会自己把拒绝吃掉又漏掉别的。
    settled,
    /** #506 评审③：循环异常退出时的那个错误（正常退出为 null）。 */
    failure: () => loopFailure,
  };
}
