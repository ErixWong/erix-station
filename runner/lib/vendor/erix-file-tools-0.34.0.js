// runner/lib/vendor/erix-file-tools-0.34.0.js — **vendored（收编）文件，见下方 provenance 头**
//
// ─── provenance（工单 261204-02 / S2，V 方案）───────────────────────────────────────────
// 来源：**erix-agent v0.34.0** 的 `src/tools/file-tools.js`（npm tarball `erix-agent-0.34.0.tgz`）。
//   同版 `src/tokens.js` 一并收在 `./erix-tokens-0.34.0.js`（它零 import，无需适配）。
//
// 为什么收编（而不是跟着升到 0.35）：erix-agent **0.35.0** 删掉了 `createFileTools` 的
//   `allowRead`/`allowWrite` 两个谓词（上游 issue **#1051**，传了直接抛 `TypeError`），
//   并退役了 `searchText`（上游工单 **#261202-07**）。而本站的 **jail 读边界**、**只读例外**
//   （#259 `readExceptions`）、**`maskedPaths` 遮蔽**（#231）、**写边界**全部寄生在这两个谓词上
//   （见 `../file-tools.js` 的 `createStationFileTools`）——ADR-009「牢笼由宿主提供」意味着
//   **路径边界只能由宿主提供**，0.35 把宿主喂边界的唯一入口删了。所以收编 0.34.0 这份带谓词的
//   实现、本站继续喂谓词 = **行为零变化**；先例：显示投影收编（#812）。
//
// 适配：**只有下面两行 import**（`../loop/abort.js` → `../abort.js`，本站 `runner/lib/abort.js`
//   导出同名 `throwIfAborted`；`../tokens.js` → `./erix-tokens-0.34.0.js`）。**其余逐字未改**。
//
// 纪律：改这个文件必须**同批**改 `runner/test/vendor-provenance.test.js` 里的 sha256 常量，
//   并在 commit 正文写清理由。**不要**把它替换成 0.35 的版本——那份没有谓词，换上去就是
//   `TypeError` + jail 全线失效。sha256 现算：`shasum -a 256 runner/lib/vendor/erix-file-tools-0.34.0.js`。
// ────────────────────────────────────────────────────────────────────────────────────────

// src/tools/file-tools.js — 文件工具规范实现（issue #184；ADR-005 第二层）
//
// 分层：凡「可被 import」的实现放 src/tools/，`bin/` 只做装配与呈现（先例 src/tools/notes.js）。
// 本文件是 readFile/rg/grep/tree/writeFile 的规范实现，CLI 反过来 import 它。
//
// 边界（ADR-009「牢笼归宿主」）：库只暴露 `allowRead`/`allowWrite` 两个布尔谓词，
// 默认 `() => true` —— 与历史 `path.resolve(cwd, value)` 行为完全一致（不做 containment）。
// 库负责把路径 `path.resolve` 归一后把**绝对路径**喂给谓词，并在遍历中**逐条**判定
// （宿主在外面包一层 executeTool 做不到这件事，所以必须在库里挂钩）。
// 越界一律返回「错误：…」**文本结果而非抛**（沿用 bin/tools.js 既有的「错误结果而非异常」口径），
// 库不引入任何错误类型、不做任何安全承诺。
//
// 「静默撒谎」收口（ADR-010「默认去噪合法，但必须可撤销」）：
//   * rg/grep/tree 共用同一套 vendor/隐藏目录跳过逻辑，跳过数量写进结果尾部**排除账** + 开关名；
//   * 无命中统一 `（无命中）`，rg 不再返回空串；**但**搜索根不存在返回错误结果而不是无命中
//     （issue #219：假阴性比报错贵——模型会把「路径写错了」读成「代码里没有」）；
//   * rg/grep 的弃用提示按**本次入参**给出迁移 mode（issue #221：写死 `regex` 会把字面量调用
//     静默换成正则语义）；
//   * tree 截断必须带 marker + 剩余计数；
//   * readFile 有界读（按块扫行 + 早停），不再整文件 `readFileSync`（几百 MB 会 RangeError/OOM）。
//   * readFile 归一化/钳制过入参就挂 `[参数校正：…]`，offset 越界给 `[已到末尾：…]` 而非空串（#358）；
//   * tree 首行永远是**可回放的相对路径**（根 → `./`，非根 → `<父目录>/sub/`），#215 + #358；
//   * 读侧路径不存在仍抛（引擎才会记 `is_error`），但 message 用本模块句式且只带相对路径（#358/#234）；
//
// 可中止：遍历每 `ABORT_CHECKPOINT_EVERY` 个条目让出一次事件循环（`setImmediate`）并检查
// `context.signal.aborted`；同步遍历不让出时，宿主的下行中止处理器根本跑不到（纯 node 递归
// walk 同理）。**无 signal 时完全不插入让出**，非中止路径行为与开销零变化。
import {
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import path from "node:path";

import { throwIfAborted } from "../abort.js";
// issue #867：readFile 返回末尾的 token 估值行**只用**估算器，不改它（口径见 `readTokenEstimateLine`）。
import { estimateTokens } from "./erix-tokens-0.34.0.js";

// 搜索类工具的单文件读取上限（超过即跳过并计入排除账）。
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_TREE_ENTRIES = 500;
// `edit` 整文件载入的字节上限（issue #191）：匹配必须对着原文做，所以 edit 天生要读整份文件；
// 这个上限只挡「一次调用把几百 MB 读进内存再回显」，不改变小文件的行为（与 readFile 的
// 有界读同一个防 OOM 口径）。超限返回错误结果并给出下一步，不抛、不静默截断。
export const EDIT_MAX_FILE_BYTES = 4 * 1024 * 1024;
// `edit` 的 diff 输出预算（issue #191）：diff 是「让模型不必回读就能自证」的**最小凭证**，
// 不是整文件回显——一次编辑回显几千行，等于把 #191 要省下来的输出预算原地花回去。
export const EDIT_DIFF_CONTEXT_LINES = 3;
export const EDIT_DIFF_MAX_LINES = 200;
export const EDIT_DIFF_MAX_CHUNKS = 8;
// 报错里回显 `oldText` 开头的长度：够模型认出「我刚才传的是哪一条」，又不至于把整段回显回去。
export const EDIT_OLDTEXT_PREVIEW_CHARS = 80;
// 多处命中时数到几个就收（只服务错误文案里的「到底几处」）：到了这个量级肯定是「满文件都是」，
// 继续数完几百万次不改变结论，只烧时间。
export const EDIT_HIT_COUNT_CAP = 100;
// 单次调用最多几条 edit：每条都要对原文扫一遍（未命中时是 O(文件长 × 条数)），所以要有硬顶。
// 64 是参考 pi 的 maxEditItems（本仓没 transcript 证据说模型会一次发上百条）。
export const EDIT_MAX_EDITS = 64;
// 搜索上限硬顶：防爆输出（2026-09-20 基准：无上限搜索曾单次返回数千行拖慢主循环）。
export const GREP_MAX_RESULTS_HARD_CAP = 200;
export const FILE_READ_MAX_BYTES_DEFAULT = 262_144; // 256 KiB；scripts/docs-drift-check.mjs 的真值锚点
const FILE_READ_MAX_BYTES_MIN = 1_024;
const FILE_READ_MAX_BYTES_CEILING = 4 * 1024 * 1024;
// 搜索命中行的行宽上限：`grep` 与 `rg` **共用这一个数**（#184 追加轮 A 收口第三条：此前只有 `grep`
// 截行、`rg` 原样输出，同一个库里两个搜索工具口径相反——与刚修掉的「两个工具默认值相反」同形状）。
// 名字里的 GREP 是历史遗留（这个数最早只有 `grep` 在用），口径唯一，**不要再引入第二个常量**。
// 上限语义：整行 ≤ 上限原样返回；> 上限截到上限 + 尾部一个 `…`。
// 为什么保留截断：真实 `rg`/`grep` 命令**都不截行**（已实测 807 字符的命中行逐字节原样输出），
// 所以这是我们**本实现自己的输出预算**，不是对宿主或对真实命令的模仿——一个超长行（minified
// 文件常见：一行几百 KB）就能独自把一次工具调用撑爆。该偏离写进了两个工具的描述与契约文档。
const GREP_LINE_LIMIT = 500; // 值不动：200 会把正常代码行截成半行，模型看到半行容易误判（#184 追加轮 A）
const ABORT_CHECKPOINT_EVERY = 32;
const READ_BLOCK_BYTES = 64 * 1024;
// 结果尾部 marker 的字节预留：保证「单次返回不超过 max_bytes」对整段文本成立。
const READ_MARKER_RESERVE = 512;
// 「下一步」子句的统一前缀（issue #196 R1）：所有截断 marker 都以它收尾，措辞只在这里定义一次
// （与「marker 文案只在 toolMarker 里」是同一条纪律）。scripts/docs-drift-check.mjs 的锚点取
// **这一行的真值**：改前缀 = 模型可见的承诺变了 → 检查变红 → 必须同步中英契约文档两处。
// ⚠ 子句里允许出现的工具名只有 `readFile` / `searchText`（理由见 toolMarker 的文档注释）。
const NEXT_STEP_CLAUSE = "下一步：";
const VENDOR_DIRECTORIES = new Set(["node_modules", "dist", "build", "target", "vendor"]);

// ---------------------------------------------------------------------------
// 通用小工具（原 bin/tools.js 私有 helper，随实现一起下库）
// ---------------------------------------------------------------------------

/** env 三件套（照抄 erix-station runner/lib/shell-tools.js）：非法/越界回退默认，默认值自动钳进区间。 */
function parseIntEnv(raw, defaultValue, { min, max }) {
  const clampedDefault = Math.min(Math.max(defaultValue, min), max);
  const value = Number(raw);
  if (raw === undefined || raw === null || raw === "" || !Number.isInteger(value) || value < min || value > max) {
    return clampedDefault;
  }
  return value;
}

/**
 * readFile 单次返回字节上限：`ERIX_FILE_READ_MAX_BYTES` 可覆盖，钳到 [1KiB, 4MiB]。
 * @deprecated issue #429: removed in 0.31 — no in-tree replacement; the limit is
 *   在 `createFileTools` 内部解析，宿主不需要（也没有）单独的解析入口。
 */
export function resolveFileReadMaxBytes(raw = process.env.ERIX_FILE_READ_MAX_BYTES) {
  return parseIntEnv(raw, FILE_READ_MAX_BYTES_DEFAULT, {
    min: FILE_READ_MAX_BYTES_MIN,
    max: FILE_READ_MAX_BYTES_CEILING,
  });
}

function normalizeNonNegativeInteger(value, fallback) {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function escapeRegExpLiteral(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 字节数 → 人类可读（issue #196 R2）。标签按 issue 规格写 `KB`/`MB`，**基数是 1024**
 * （与 `MAX_FILE_BYTES` 那处的 `MiB` 标签同基数、不同字面，别混进同一段文本）。
 *
 * - `< 1024`            → `NNNB`
 * - 整 KB（可被 1024 整除）→ `NNNKB`（无空格）
 * - 非整除              → 按 KB 四舍五入到整数（`1536` → `2KB`）
 * - `>= 1024*1024`      → 一位小数 `x.yMB`（`1572864` → `1.5MB`、`262144` → `256KB`）
 * - `>= 1GB` / `>= 1TB` → 同规则继续晋级 `x.yGB` / `x.yTB`（追加轮 R6：原先 1e12 会吐
 *   `953674.3MB`——六位数单位等于没单位，模型读不出「这是几十 GB 的日志」这个量级）
 * 四舍五入进位到 1024KB 时晋级 MB（`1048575` → `1.0MB`），免得产出「1024KB」这种看着像 bug 的值；
 * MB→GB、GB→TB 用同一条判据（**按渲染后的值**判，不是按原值），所以 `1073741823` → `1.0GB`
 * 而不是 `1024.0MB`。
 * 非有限值/负数按 0 处理：marker 是给模型读的事实，不额外开异常通道。
 *
 * ⚠ **同一段结果文本里不得同时出现人类可读值与裸字节数**（issue #196 R2）：两个数说的是同一件事，
 * 模型会对不上账。阈值本身在文档与 `metadata` 里仍写裸数字（那里没有并排的第二份数）。
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatSize(bytes) {
  const raw = Number(bytes);
  const value = Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
  if (value < 1024) return `${value}B`;
  if (value < 1024 * 1024) {
    const kb = Math.round(value / 1024);
    if (kb < 1024) return `${kb}KB`; // 整除时 Math.round 是恒等 → 天然满足「整 KB → NNNKB」
  }
  // 晋级判据统一是「**渲染后**的值到没到 1024」：到就换上一档，永远不产出 1024.0MB / 1024.0GB。
  const mb = value / (1024 * 1024);
  if (Number(mb.toFixed(1)) < 1024) return `${mb.toFixed(1)}MB`;
  const gb = mb / 1024;
  if (Number(gb.toFixed(1)) < 1024) return `${gb.toFixed(1)}GB`;
  return `${(gb / 1024).toFixed(1)}TB`;
}

/**
 * 截断**展示用**文本（不是截断文件内容）：超过 `limit` 就砍到 `limit` 并补 `…`。
 *
 * @param {unknown} value 任意值，按 `String(value ?? "")` 取值
 * @param {number} limit 保留的字符数（UTF-16 码元，不是字节）
 * @returns {string}
 */
export function truncateDisplayText(value, limit) {
  const text = String(value ?? "");
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

function splitLines(text) {
  if (text === "") return [];
  const lines = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function resolveToolPath(root, value) {
  return path.resolve(root, value);
}

/**
 * `~` / `~/x` 展开（不解析环境变量、不猜别的简写）。
 *
 * **只认正斜杠 `~/`**：`~\x` 不是「Windows 风格的家目录」而是一个普通文件名（POSIX 下反斜杠是
 * 合法文件名字符），把它当分隔符展开就是给模型一条「有时能用」的陷阱；`~x`（未知用户前缀）
 * 一律不展开、原样返回。
 *
 * 导出而不是留在模块内：`examples/pi-extension/erix-run-core.js` 的 `expandUserPath` 是同一条口径
 * 的第二份实现（宿主形态不能 import 库），#194 要拿它做**跨通道逐一相等**的断言。**没有**加进
 * `src/tools/index.js`——`erix-agent/tools` 的公开面不变（包 `exports` 也不放深层路径）。
 *
 * @param {string} value
 * @returns {string}
 */
export function expandHomePath(value) {
  if (value === "~") return homedir();
  if (typeof value === "string" && value.startsWith("~/")) {
    return path.resolve(homedir(), value.slice(2));
  }
  return value;
}

function normalizeToolInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  if (typeof input.path !== "string") return input;
  return { ...input, path: expandHomePath(input.path) };
}

/** 搜索上限：`max_results`（grep 旧名）与 `maxResults`（rg 旧名）都收，钳到 [1, 200]。 */
function searchResultLimit(input, fallback) {
  const requested = input?.max_results ?? input?.maxResults ?? fallback;
  return Math.min(
    Math.max(1, normalizeNonNegativeInteger(requested, fallback)),
    GREP_MAX_RESULTS_HARD_CAP,
  );
}

/** 模式编译：字面量模式走 escapeRegExpLiteral；无效正则返回工具错误结果文本而非抛（grep 既有口径）。 */
function compileSearchPattern(pattern, { literal }) {
  try {
    return {
      expression: literal
        ? new RegExp(escapeRegExpLiteral(pattern))
        : new RegExp(String(pattern)),
    };
  } catch {
    return { error: `错误：无效正则：${truncateDisplayText(pattern, 80)}` };
  }
}

/**
 * `name_pattern` → 仅**文件名**匹配的正则（只支持简单 `*` 通配，**不跨目录分隔符**）。
 *
 * issue #195 R2：这个参数原先叫 `glob`，却只有「简单 `*` + 只匹配 basename」这一子集能力
 * （`**\/*.test.js` 一类完整 glob 模式一律不命中）。顶着 glob 的名字带着一整套 ripgrep
 * `--glob` 的先验，模型按先验写 `**\/*.ts` 就会静默 0 命中——#184 修的那批「静默撒谎」，
 * 只是撒谎主体从输出换成了**参数名**。故 `searchText` 里它叫 `name_pattern`，且描述里写死
 * 「只匹配文件名、不跨 `/`」；`grep` 别名为保持入参形状不变继续吃 `glob`（见 FILE_TOOL_DEFINITIONS）。
 */
function compileNamePattern(namePattern) {
  if (typeof namePattern !== "string" || namePattern.trim() === "") return undefined;
  return new RegExp(`^${namePattern.split("*").map(escapeRegExpLiteral).join(".*")}$`);
}

/**
 * `searchText` 的 `mode` 取值集合（issue #195 R1）：**无默认值**，缺失与非法一律返回错误结果。
 *
 * 为什么不给默认：本工具的存在理由就是「入口名字不带先验，所以不给任何默认」——#184 之前
 * `rg` 字面量 / `grep` 正则两个默认相反就是同一族缺陷，「默认 literal」只是把歧义留给调用方。
 * `scripts/docs-drift-check.mjs` 的「searchText mode 必填」规则以这一行为锚点。
 */
const SEARCH_MODES = new Set(["literal", "regex"]);

/** `mode` 缺失/非法的错误结果文本（**不回落默认**：回落就是本轮要修的谎）。 */
function searchModeError(mode) {
  const shown = mode === undefined ? "未提供" : truncateDisplayText(JSON.stringify(mode) ?? String(mode), 40);
  return `错误：searchText 必须显式给出 mode，取值 ${[...SEARCH_MODES].join(" 或 ")}（无默认值）；实际：${shown}`;
}

/**
 * `rg`/`grep` 别名的 `mode` 映射（issue #195 R3）：入参形状不变，继续吃 `is_regex`。
 * 不传 `is_regex` = 正则（真实 `rg` / `grep -E` 的默认，也是 #184 追加轮 A 定下的口径），
 * `is_regex === false` 才是字面量（`rg --fixed-strings` / `grep -F`）。
 * `scripts/docs-drift-check.mjs` 的「rg 默认搜索模式为正则」规则以这一行为锚点。
 */
function aliasSearchMode(input) {
  return input?.is_regex === false ? "literal" : "regex";
}

function normalizeFlag(value) {
  return value === true;
}

/** vendor / 隐藏目录跳过判定（rg/grep/tree 共用）；返回排除账字段名，未跳过返回 undefined。 */
function directorySkipReason(entry, { includeVendor, includeHidden }) {
  if (!entry.isDirectory()) return undefined;
  if (!includeVendor && VENDOR_DIRECTORIES.has(entry.name)) return "vendorDirectories";
  if (!includeHidden && entry.name.startsWith(".")) return "hiddenDirectories";
  return undefined;
}

/**
 * 排除账：计数 + 每类被跳过目录的**名字样本**（issue #222）。
 *
 * 名字必须来自遍历现场：此前 marker 写死「node_modules/.git 等 N 个目录」，于是
 * `include_vendor=true` 之后 vendor 计数已经是 0、`node_modules` 也确实搜了，marker 还
 * 在点名它 —— 模型据此判定「参数没生效」，弃用工具改跑 shell（宿主 erix-station 实录）。
 * 名字样本只进 marker 文案，**不进** `metadata.searchSkipped`（那里的形状保持不变）。
 */
function createSkipAccount() {
  return {
    vendorDirectories: 0,
    hiddenDirectories: 0,
    vendorDirectoryNames: [],
    hiddenDirectoryNames: [],
    largeFiles: 0,
    binaryFiles: 0,
    deniedPaths: 0,
  };
}

/** marker 里每类最多点名的目录名个数（再多的用「等」收尾，不把结果撑爆）。 */
const SKIP_NAME_SAMPLES = 3;

/**
 * `toolMarker` 的 `values` 是 `Record<string, unknown>`：计数一律经这里取值，不靠 `as` 糊过去
 * （#214 类型棘轮：只减不增，所以这里给出一个窄化点而不是新增 `unknown > number` 比较）。
 */
function markerCount(value) {
  return typeof value === "number" ? value : 0;
}

/** 记一笔目录跳过：计数与名字样本同源，两处遍历（search / tree）共用。 */
function recordDirectorySkip(account, category, name) {
  account[category] += 1;
  const names = category === "vendorDirectories"
    ? account.vendorDirectoryNames
    : account.hiddenDirectoryNames;
  if (names.length < SKIP_NAME_SAMPLES && !names.includes(name)) names.push(name);
}

/**
 * 所有「跳过 / 截断 / 空命中」提示文案的**唯一**出口（issue #188 分级预备）。
 *
 * 方括号、分隔与固定措辞只在这里出现一次：工具 executor 只传语义值，不许各自拼字面量。
 * marker 文案属 **Experimental**（改文案/加字段只动这一处 + 同步契约测试）；
 * `allowRead`/`allowWrite` 的形状与「false → 返回错误结果而不抛」属 **Stable**（issue #188）。
 *
 * 「下一步」措辞统一为 `；下一步：<工具名> 传 <参数>=<本次真值>`（issue #196 R1）：只报状态不给
 * 出口的 marker 等于让模型自己猜取回方式，而 `metadata` 不上 wire，模型读得到的只有这段文本。
 *
 * ⚠ **文案里只允许出现本模块自己的工具名（`readFile` / `searchText`），不得写 `exec`/`sed`/`awk`。**
 * issue #196 原文举例提到过「用 exec/sed 取回完整行」，本收紧相对原文一步：`exec` 属 CLI 装配层
 * （`bin/tools.js`）而不是本库（ADR-005 把「会执行的工具」挡在库外），库不能假设宿主装了它，
 * 否则就是给模型开一张兜不了现的支票（照做只会拿到「未知工具」），而 marker 是模型唯一的通道。
 *
 * @param {"skipped"|"noMatch"|"searchTruncated"|"treeEntryCap"|"treeDepthCap"
 *   |"readBytesCap"|"readMoreLines"|"readNotScanned"|"readLineTruncated"
 *   |"readParamAdjusted"|"readEof"|"editDiffTruncated"|"readTokenCap"} kind
 * @param {Record<string, unknown>} [values] 语义值（计数、上限、offset）
 * @returns {string}
 */
export function toolMarker(kind, values = {}) {
  switch (kind) {
    case "skipped": {
      // 排除账（一次说清，不占多少 token）：模型不知道被排除了就无从发起取回，
      // 退化成不可召回的丢失（ADR-010）。
      //
      // issue #222：类别名与目录名样本**只从本次真实账目来**（`values.*Directories` 计数 +
      // 遍历现场收集的名字样本）。此前这里写死「node_modules/.git 等 N 个目录」，于是只开了
      // `include_vendor=true` 的那次调用仍在点名 `node_modules`——marker 说的不是真相，
      // 模型判定「参数没生效」而弃用工具。同理，尾部开关提示只提**尚未开启**的 flag。
      const parts = [];
      // `label` 自带前导空格：`1 个 vendor 目录`（latin 词与「个」之间留空格）/ `1 个隐藏目录`。
      const directoryPart = (count, samples, label) => {
        const names = Array.isArray(samples) ? samples.slice(0, SKIP_NAME_SAMPLES) : [];
        const list = names.length === 0
          ? ""
          : `（${names.map((name) => `${name}/`).join("、")}${count > names.length ? "等" : ""}）`;
        return `${count} 个${label}${list}`;
      };
      const vendorDirectories = markerCount(values.vendorDirectories);
      const hiddenDirectories = markerCount(values.hiddenDirectories);
      const largeFiles = markerCount(values.largeFiles);
      const binaryFiles = markerCount(values.binaryFiles);
      const deniedPaths = markerCount(values.deniedPaths);
      if (vendorDirectories > 0) {
        parts.push(directoryPart(vendorDirectories, values.vendorDirectoryNames, " vendor 目录"));
      }
      if (hiddenDirectories > 0) {
        parts.push(directoryPart(hiddenDirectories, values.hiddenDirectoryNames, "隐藏目录"));
      }
      if (largeFiles > 0) {
        parts.push(`${largeFiles} 个 >${MAX_FILE_BYTES / (1024 * 1024)}MiB 文件`);
      }
      if (binaryFiles > 0) parts.push(`${binaryFiles} 个二进制文件`);
      if (deniedPaths > 0) parts.push(`${deniedPaths} 个宿主边界拒绝的路径`);
      const switches = Array.isArray(values.suggestSwitches) ? values.suggestSwitches : [];
      const switchHint = switches.length > 0
        ? `；要一起搜传 ${switches.join(", ")}`
        : "";
      return `[已跳过 ${parts.join("、")}${switchHint}]`;
    }
    case "noMatch":
      // 无命中统一口径：空串会让模型分不清「没搜到」与「搜了但被静音」
      return "（无命中）";
    case "searchTruncated": {
      // 规范入口与两个薄别名**共用同一个数**（#196 追加轮 R5 主 agent 裁决）：`nextOffset` =
      // 调用方传入的 offset + 本次实际返回的命中条数，与 `metadata.searchNextOffset` 同源，
      // 不在这里另算一套。别名**不接受** offset 入参（#188：入参形状属 Stable），但「不吃入参」
      // 不是「把真值藏起来」的理由——模型照抄这个数到 `searchText` 上就能续读，不给就得自己数命中行。
      // 两侧文案差异只剩「改用 …」前缀与「（本别名不接受 offset）」这句限定，数字同源。
      // （#196 前这里是不带任何出口的纯状态文本；#188 的「别名不得被继任入口带跑」约束的是命中行、
      //  分组形状与 `max_results` 数字，三者仍逐字不变。）
      return values.alias === true
        ? `[命中过多，已按 max_results=${values.limit} 截断；${NEXT_STEP_CLAUSE}改用 searchText 传 offset=${values.nextOffset} 继续（本别名不接受 offset）]`
        : `[命中过多，已按 max_results=${values.limit} 截断；${NEXT_STEP_CLAUSE}searchText 传 offset=${values.nextOffset} 继续]`;
    }
    case "deprecated": {
      // 别名弃用告警（issue #188 三层分级：工具名与入参形状属 Stable → 本轮只加告警不删）。
      // ⚠ 文案里不得出现 `…`：既有的「未触顶的行不得带省略号」断言比对的是整段结果文本。
      //
      // issue #221：迁移提示必须按**本次调用参数**生成。此前两个别名都写死 `mode="regex"`，于是
      // `rg {is_regex:false}`（字面量语义）的模型照抄提示就换成了正则语义——`literal` 不解释元字符、
      // `regex` 解释，`a.b` / `\d+` / `(x)` 三种 pattern 的命中集不同，这不是迁移而是**静默换语义**；
      // 而 `searchText.mode` 必填且无默认值，这条提示就是模型唯一的迁移依据。
      // `nameFilter` 只在本次调用**真的**用了名称过滤时才点名 `name_pattern`（没传 `glob` 的调用
      // 劝一个空参数等于让模型多猜一步）。
      const mode = values.mode === "literal" ? "literal" : "regex";
      const filter = values.nameFilter === true ? "、name_pattern（原 glob，只匹配文件名）" : "";
      return `[已弃用 ${values.name}：它是 searchText 的薄别名，请改用 searchText 并传 mode="${mode}"${filter}；${values.name} 将在后续 major 版本移除]`;
    }
    case "treeEntryCap":
      return `[另有 ${values.remaining} 条未列出，条目上限 ${MAX_TREE_ENTRIES} 已达；缩小 path 或传 include_vendor=true 查看更多]`;
    case "treeDepthCap":
      return `[另有 ${values.remaining} 个目录未展开，depth=${values.depth} 已到上限；传 depth=${values.depth + 2} 或 include_vendor=true 查看更多]`;
    case "readBytesCap": {
      // 字节数走 formatSize（#196 R2）：这段文本里不再出现裸字节数。
      // ⚠ 措辞**不得声称内容完整**（#196 追加轮 R4）：触顶时最后一条物理行可能只回了一半、甚至
      //   整行没回来，而这里的 `offset` 语义固定是「下一个未读整行」——被裁那行的剩余部分不在它覆盖
      //   范围内，那是紧随其后的 readLineTruncated 的职责（它带的是那条**自己的** offset）。
      //   两条 marker 的先后顺序就是这里的职责顺序，别合并成一条模糊承诺。
      const total = values.total === undefined ? "" : `，共 ${values.total} 行`;
      return `[本次返回已达 max_bytes=${formatSize(values.maxBytes)} 上限${total}；${NEXT_STEP_CLAUSE}readFile 传 offset=${values.offset} 继续]`;
    }
    case "readTokenCap": {
      // issue #867 里程碑 2：被 `max_estimated_tokens` 裁掉整行时的出口。
      // 三件事必须同时在：① 点名本参数（模型才知道是哪个上限拦的，以及下回调哪个）；
      // ② 自报是**估值**（不许长得像精确计数）；③ 给出可执行的续读 offset（与字节那条同口径）。
      return `[已达 max_estimated_tokens=${values.maxTokens} 上限（引擎启发式估值，非真实 tokenizer）：本次返回到第 ${values.lines} 行；${NEXT_STEP_CLAUSE}readFile 传 offset=${values.offset} 继续]`;
    }
    case "readMoreLines":
      // 行窗口没读满就报总数与续读 offset（#196 R1.1）：两个数都是本次调用的真值
      // （总行数来自扫到 EOF，offset = start + limit），模型照抄即可续读。
      // issue 261013 R3.4：再补**文件真实大小**（`readLineWindow` 开头 statSync 的现成真值，
      // 零额外 IO）——模型要判断「剩下的额度够不够一次读完」，只看行数估不出体积；
      // 走 formatSize，不得在这里出现裸字节数（#196 R2 的「同一结果里不并排两份数」）。
      // `values` 是 Record<string, unknown>：进 formatSize 前显式成数（不吃 --checkJs 的新错）。
      return `[共 ${values.total} 行（文件 ${formatSize(Number(values.size))}），剩余 ${values.total - values.offset} 行；${NEXT_STEP_CLAUSE}readFile 传 offset=${values.offset} 继续]`;
    case "readNotScanned":
      return `[文件 ${formatSize(values.size)} > max_bytes=${formatSize(values.maxBytes)}，行窗口之后的内容未读取；${NEXT_STEP_CLAUSE}readFile 传 offset=${values.offset} 继续]`;
    case "readLineTruncated": {
      // #196 R1.2：此前只说「超长部分已截断」，模型没有任何可执行的取回出口。
      // 这里给的全是本次调用的真值：文件显示路径、被截首条的**行号**与它的 0-based `offset`、
      // 截断行数、文件真实大小（决定 max_bytes 要提多高）。路径只出现一次、且截到 120 字符：
      // 整段结果受 `max_bytes - READ_MARKER_RESERVE` 约束，marker 变长要走 512 字节的预留额度。
      const where = truncateDisplayText(String(values.path ?? ""), 120);
      const extra = values.count > 1 ? `，另有 ${values.count - 1} 行同样被截断` : "";
      return `[单行超过 max_bytes=${formatSize(values.maxBytes)}，已截断 ${values.count} 行：首条第 ${values.line} 行${extra}`
        + `（文件 ${where}，${formatSize(values.size)}）；`
        + `${NEXT_STEP_CLAUSE}readFile 传 offset=${values.offset}, limit=1 并提高 max_bytes]`;
    }
    case "readParamAdjusted": {
      // issue #358 同族（参数被静默改写）：只**报告**不改语义。报的全是本次真值：原值（JSON
      // 字面量 ⇒ 数字串与数字在文案里可分）、实际生效值、怎么重传。不报就等于让模型拿着
      // 「从第 0 行起」的结果去推断文件内容（#219 搜索侧同一个病：假阴性读不出区别）。
      const notes = Array.isArray(values.notes) ? values.notes : [];
      return `[参数校正：${notes.join("；")}；${NEXT_STEP_CLAUSE}重传 readFile 并传整数 ${values.names ?? ""}]`;
    }
    case "readEof":
      // offset 越过末尾：以前返**空串**（零信息，模型分不清「文件是空的」与「我多读了」）。
      // 与 readMoreLines 互斥（那说的是「还有」，这说的是「没了」）。
      return `[已到末尾：offset=${values.offset} 越过文件末尾（共 ${values.total} 行，最后一行 offset=${values.lastOffset}），本次无新内容]`;
    case "editDiffTruncated":
      // edit 的 diff 预算 marker（issue #191）：截断必须可撤销 + 给出取回方式（ADR-010）。
      // 有意**不**引用 #196 的 NEXT_STEP_CLAUSE：那是截断 marker 的措辞源，语义是「被截的那段
      // 还在文件里，照抄参数就能取回」；本 marker 说的是一次已完成的写操作的回显被截，
      // 下一步是「读回全文 自证」，混用会让 #191 与 #196 两条锦点互相失真。
      return `[diff 已截断：另有 ${values.remaining} 处变更未显示，diff 行数上限 ${values.limit} 已达；要看完整内容用 readFile ${truncateDisplayText(values.path, 200)}]`;
    default:
      throw new TypeError(`unknown tool marker kind: ${kind}`);
  }
}

/**
 * 排除账 → marker 文本；全零返回 undefined（输出零变化）。文案本身在 toolMarker 里。
 *
 * `includeVendor` / `includeHidden` 是**本次调用**的开关真值（issue #222）：尾部提示只提尚未
 * 开启的 flag，已经传过的不再劝一遍（劝了等于告诉模型「你的参数没生效」）。
 */
function skipAccountMarker(account, { includeVendor = false, includeHidden = false } = {}) {
  const directories = account.vendorDirectories + account.hiddenDirectories;
  const total = directories + account.largeFiles + account.binaryFiles + account.deniedPaths;
  if (total === 0) return undefined;
  const switches = [];
  if (account.vendorDirectories > 0 && includeVendor !== true) switches.push("include_vendor=true");
  if (account.hiddenDirectories > 0 && includeHidden !== true) switches.push("include_hidden=true");
  return toolMarker("skipped", {
    vendorDirectories: account.vendorDirectories,
    vendorDirectoryNames: account.vendorDirectoryNames,
    hiddenDirectories: account.hiddenDirectories,
    hiddenDirectoryNames: account.hiddenDirectoryNames,
    largeFiles: account.largeFiles,
    binaryFiles: account.binaryFiles,
    deniedPaths: account.deniedPaths,
    suggestSwitches: switches,
  });
}

/** 无命中结果文本（有排除账时同批给出；空串 = 静默，就是本轮要修的谎）。 */
function noMatchResult(note) {
  const text = toolMarker("noMatch");
  return note === undefined ? text : `${text}\n${note}`;
}

/**
 * 从残段文本里取出完整行（与 splitLines 同口径：CRLF/CR 都是行尾，末尾空段不算一行）。
 * 块末尾孤立的 `\r` 可能是 CRLF 的前半，非末块时留在残段里等下一块再判定。
 */
function takeCompleteLines(text, isFinal) {
  const lines = [];
  let cursor = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === "\n") {
      lines.push(text.slice(cursor, index));
      index += 1;
      cursor = index;
      continue;
    }
    if (char === "\r") {
      if (index + 1 === text.length && !isFinal) break; // 等下一块
      lines.push(text.slice(cursor, index));
      index += text[index + 1] === "\n" ? 2 : 1;
      cursor = index;
      continue;
    }
    index += 1;
  }
  return { lines, rest: text.slice(cursor) };
}

/** 截到 budget 字节以内（不切碎代理对）；确实截了就带省略号。 */
function fitByteBudget(text, budget) {
  if (budget <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= budget) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, middle), "utf8") <= budget) low = middle;
    else high = middle - 1;
  }
  return `${text.slice(0, low).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

/** 偏移量在文本里的 0-based 行号（不拆行→不分配数组，只数换行符）。 */
function lineAt(text, offset) {
  const stop = Math.min(Math.max(0, offset), text.length);
  let line = 0;
  for (let index = 0; index < stop; index += 1) {
    if (text[index] === "\n") line += 1;
  }
  return line;
}

/** 数一段文本里的换行符个数（`edit` 的行号递推用；不分配数组）。 */
function countNewlines(text) {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") count += 1;
  }
  return count;
}

/** 形状描述只用于错误文案：让模型知道它传的是什么，不回显大块内容。 */
function describeInputShape(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return `数组（${value.length} 项）`;
  if (typeof value === "object") return "对象";
  if (typeof value === "string") return `字符串 ${JSON.stringify(truncateDisplayText(value, 40))}`;
  return typeof value;
}

// ---------------------------------------------------------------------------
// 参数错误的**唯一出口**（issue #375；本轮只做加法）
// ---------------------------------------------------------------------------
//
// 病根（#375 现场，六格真调用）：同一个工具族里「参数类型不对」有**四条**通道——
//   ① 静默归一/强转：`rg {pattern: 1}` 把 `1` 当 `"1"` 搜（一个字都不报），
//      `readFile {max_bytes: "abc"}` 回默认值（#358 起挂 `[参数校正：…]` 报一句）；
//   ② 文本 + 形状提示：`edit {edits: "x"}` 的 `错误：…（收到 字符串 "x"）`、
//      `readFile {path: <目录>}` 的 `错误：路径是目录：…`；
//   ③ 文本无提示：`searchText {pattern: 1}` 的 `错误：…必须是非空字符串`（不说是谁给的什么）；
//   ④ 裸 `TypeError`：`grep {pattern: 1}` / `writeFile {content: 1}`（落进引擎 catch，模型读不到类型）。
// 模型只能靠措辞猜「该重试还是该换写法」，而 ④ 连「收到的是什么」都不在结果文本里。
//
// 本刀**只做加法**（0.29 线上不改任何分支语义）：
//   * `paramErrorFacts(spec)` 是**关键事实**的唯一产生处（tool / field / expected / received / detail / next）；
//   * `paramError(spec)` 是统一出口，产出 `[参数错误：…]` 文本；
//   * 四条旧通道默认**一个字都不改**（`paramErrorMode: "legacy"`），只有显式
//     `paramErrorMode: "unified"` 才改由新出口出词；
//   * **两种模式的控制流完全一致**：归一的仍然归一（不是拒绝）、抛的仍然抛（`toolStats.failures`
//     / `toolErrorCount` 计数因此不变）。把「抛」改成「文本」属于下一个破坏包，不在本票。
//   * 旧通道的退役口径写在宿主契约（标 deprecated + 指向本出口），删除同样留给下一个 major。

/** 参数值的 JS 类型名。数组单列一档：`typeof [] === "object"` 会让「传了数组」与「传了对象」分不开。 */
function paramValueType(value) {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** 参数值的形状回显（只回显够认出来的部分，不回显大块内容）。 */
function paramValuePreview(value) {
  if (value === undefined) return "未提供";
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(truncateDisplayText(value, 40));
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (Array.isArray(value)) return `数组（${value.length} 项）`;
  if (typeof value === "object") return "对象";
  return typeof value;
}

/**
 * 参数错误的入参形状（`paramError` / `paramErrorFacts` 共用）。
 *
 * `received` / `preview` 是给「不是 JS 类型」的事实留的覆盖口：`readFile {path: <目录>}` 收到的是
 * **目录**（值本身是字符串），`value` 只能说出 `string`，所以那一条显式给 `received: "目录"`。
 *
 * @typedef {object} ParamErrorSpec
 * @property {string} tool 工具名（`readFile` / `grep` / …）
 * @property {string} field 参数名（`pattern` / `max_bytes` / `edits[2].oldText` …）
 * @property {string} expected 期望（人类可读：`非空字符串` / `整数` …）
 * @property {unknown} [value] 收到的原值（`received`/`preview` 没覆盖时由它派生类型与回显）
 * @property {string} [received] 覆盖类型标签（非 JS 类型的事实，如 `目录`）
 * @property {string} [preview] 覆盖回显
 * @property {string} [detail] 为什么会错 / 已怎么处理
 * @property {string} [next] 下一步（出口自己拼 `下一步：` 前缀）
 */

/**
 * 参数错误的**事实集**：一次参数错误的关键信息只在这里产生一次（issue #375）。
 *
 * 旧通道与新出口都从同一份事实取词，所以「同一条错误两边说的是同一件事」是**构造**出来的，
 * 不是靠两处代码写得像。反向证：把某个调用点的 `value:` / `field:` / `next:` 接线断掉，
 * 对应的对账格立刻红（见 `test/tools/param-error-375.test.js` 与变异样本 M10）。
 *
 * @param {ParamErrorSpec} spec
 * @returns {{tool:string, field:string, expected:string, receivedType:string, receivedPreview:string, detail:string|null, next:string|null}}
 */
export function paramErrorFacts({ tool, field, expected, value, received, preview, detail, next }) {
  return {
    tool,
    field,
    expected,
    receivedType: received ?? paramValueType(value),
    receivedPreview: preview ?? paramValuePreview(value),
    detail: detail ?? null,
    next: next ?? null,
  };
}

/** 事实集 → 统一文本（模块内部用；对外只暴露 `paramError`，免得宿主拼出第三种形状）。 */
function renderParamError(facts) {
  return `[参数错误：${facts.tool} 的 ${facts.field} 期望 ${facts.expected}，收到 ${facts.receivedType}（${facts.receivedPreview}）`
    + `${facts.detail === null ? "" : `；${facts.detail}`}`
    + `${facts.next === null ? "" : `；${NEXT_STEP_CLAUSE}${facts.next}`}]`;
}

/**
 * 参数错误的**唯一出口**（issue #375）：`[参数错误：<tool> 的 <field> 期望 <expected>，收到 <type>（<preview>）；<detail>；下一步：<next>]`。
 *
 * 宿主给自己的工具补参数校验时用它，不要自己拼方括号文案：同一个事实在四条旧通道里有四种写法，
 * 再添第五种就是把 #375 要收的口子重新撕开。
 *
 * @param {ParamErrorSpec} spec
 * @returns {string}
 */
export function paramError(spec) {
  return renderParamError(paramErrorFacts(spec));
}

/**
 * 「旧通道 / 新出口」二选一：`unified` 为假时**逐字**返回旧文案（0.29 的字节不变）。
 *
 * @param {boolean} unified
 * @param {ParamErrorSpec} spec
 * @param {string} legacyText
 * @returns {string}
 */
function paramFailure(unified, spec, legacyText) {
  return unified ? paramError(spec) : legacyText;
}

/**
 * `edits` 入参归一（issue #191）：数组 / 单个对象 / 它们的 JSON 字符串三种形状都收。
 *
 * 这不是「猜意图」而是「收形状」：三种形状能无歧义地解出同一张操作列表；解不出来
 * （非法 JSON、非字符串字段）就返回错误结果文案，**不抛**。
 *
 * @param {unknown} raw
 * @param {{unified?: boolean}} [options] `unified` = 由 #375 统一出口出词（默认 false ⇒ 旧文案逐字不变）
 * @returns {Array<{oldText: string, newText: string}> | string} 数组或错误文本
 */
function parseEditOperations(raw, { unified = false } = {}) {
  const expected = "数组（或单条对象 / 它们的 JSON 字符串）";
  const next = "edit 传 edits=[{\"oldText\":\"…\",\"newText\":\"…\"}]（数组本身，不要多包一层引号）";
  let value = raw;
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "") {
      return paramFailure(unified, {
        tool: "edit", field: "edits", expected, value: raw, detail: "传的是空字符串", next,
      }, "错误：edit 的 edits 传的是空字符串：要 [{oldText, newText}]（也可传单条对象或它们的 JSON 字符串）");
    }
    try {
      value = JSON.parse(text);
    } catch {
      return paramFailure(unified, {
        tool: "edit", field: "edits", expected, value: raw, detail: "是字符串但不是合法 JSON", next,
      }, `错误：edit 的 edits 是字符串但不是合法 JSON：${JSON.stringify(truncateDisplayText(text, 60))}；`
        + "传数组本身（不要多包一层引号），或确保它是合法 JSON：[{\"oldText\":\"…\",\"newText\":\"…\"}]");
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) value = [value];
  if (!Array.isArray(value)) {
    return paramFailure(unified, {
      tool: "edit", field: "edits", expected, value: raw, detail: "形状不认识", next,
    }, `错误：edit 的 edits 形状不认识（收到 ${describeInputShape(raw)}）：要 [{oldText, newText}]、`
      + "单个 {oldText, newText} 对象，或它们的 JSON 字符串");
  }
  const operations = [];
  for (const [position, entry] of value.entries()) {
    const ordinal = position + 1;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return paramFailure(unified, {
        tool: "edit", field: `edits[${ordinal}]`, expected: "{oldText, newText} 对象", value: entry,
        detail: `第 ${ordinal} 条不是对象`, next,
      }, `错误：edit 第 ${ordinal} 条不是对象（收到 ${describeInputShape(entry)}）：每条要 {oldText, newText} 两个字符串字段`);
    }
    const { oldText, newText } = entry;
    if (typeof oldText !== "string") {
      return paramFailure(unified, {
        tool: "edit", field: `edits[${ordinal}].oldText`, expected: "字符串", value: oldText,
        detail: `第 ${ordinal} 条的 oldText 是要逐字匹配的原文片段`, next,
      }, `错误：edit 第 ${ordinal} 条的 oldText 不是字符串（收到 ${describeInputShape(oldText)}）：它是要逐字匹配的原文片段`);
    }
    if (typeof newText !== "string") {
      return paramFailure(unified, {
        tool: "edit", field: `edits[${ordinal}].newText`, expected: "字符串", value: newText,
        detail: `第 ${ordinal} 条的 newText 删除文本请显式传空串 ""`, next,
      }, `错误：edit 第 ${ordinal} 条的 newText 不是字符串（收到 ${describeInputShape(newText)}）：删除文本就显式传空串 ""`);
    }
    operations.push({ oldText, newText });
  }
  return operations;
}

/**
 * `edit` 的短 unified diff（issue #191）：**每个编辑区间一个 hunk**，带 3 行上下文，有行预算。
 *
 * 它不是 `diff -u` 的最小化 LCS diff：本工具的语义就是「这一整段被换掉了」，所以两侧
 * 取整行 + 剪公共前缀/后缀，宁可把变更写得比最小 diff **大**，也不写小（小 = 漏报变更）。
 * 目的只有一个：模型不必回读就能自证改对了地方。
 */
function renderEditDiff(source, next, spans, label) {
  const oldLines = splitLines(source);
  const newLines = splitLines(next);
  const context = EDIT_DIFF_CONTEXT_LINES;

  // 1) 区间 → 行区间，并剪公共前缀/后缀（剪完可能空——那条 edit 未改行内容）。
  const blocks = [];
  for (const span of spans) {
    let oldFrom = span.oldStartLine;
    let oldTo = span.oldEndLine;
    let newFrom = span.newStartLine;
    let newTo = span.newEndLine;
    while (oldFrom <= oldTo && newFrom <= newTo && oldLines[oldFrom] === newLines[newFrom]) {
      oldFrom += 1;
      newFrom += 1;
    }
    while (oldFrom <= oldTo && newFrom <= newTo && oldLines[oldTo] === newLines[newTo]) {
      oldTo -= 1;
      newTo -= 1;
    }
    if (oldFrom > oldTo && newFrom > newTo) continue; // 纯插入/纯删除保留；完全无差异则丢弃
    blocks.push({ oldFrom, oldTo, newFrom, newTo });
  }
  if (blocks.length === 0) return [];

  // 2) 相邻区间归并成 hunk（上下文相接就合，避免同一行被两个 hunk 重复回显）。
  const hunks = [];
  for (const block of blocks) {
    const previous = hunks.at(-1);
    if (previous !== undefined && block.oldFrom - previous.oldTo <= context * 2 + 1) {
      previous.oldTo = block.oldTo;
      previous.newTo = block.newTo;
      previous.blocks.push(block);
      continue;
    }
    hunks.push({ oldFrom: block.oldFrom, oldTo: block.oldTo, newFrom: block.newFrom, newTo: block.newTo, blocks: [block] });
  }

  // 3) 渲染（带全局行预算，截断带 marker：去噪可撑销，ADR-010）。
  const lines = [];
  lines.push(`--- a/${truncateDisplayText(label, 200)}`);
  lines.push(`+++ b/${truncateDisplayText(label, 200)}`);
  let emitted = 0;
  for (const [index, hunk] of hunks.entries()) {
    if (hunks.length > EDIT_DIFF_MAX_CHUNKS && index >= EDIT_DIFF_MAX_CHUNKS) {
      lines.push(toolMarker("editDiffTruncated", {
        remaining: hunks.length - index,
        limit: EDIT_DIFF_MAX_CHUNKS,
        path: label,
      }));
      break;
    }
    const delta = hunk.newFrom - hunk.oldFrom;
    const from = Math.max(0, hunk.oldFrom - context);
    const to = Math.min(oldLines.length - 1, hunk.oldTo + context);
    const oldCount = Math.max(0, to - from + 1);
    const removedCount = Math.max(0, hunk.oldTo - hunk.oldFrom + 1);
    const addedCount = Math.max(0, hunk.newTo - hunk.newFrom + 1);
    const newCount = oldCount - removedCount + addedCount;
    const header = `@@ -${from + 1},${oldCount} +${from + 1 + delta},${newCount} @@`;
    const body = [];
    let cursor = from;
    for (const block of hunk.blocks) {
      while (cursor < block.oldFrom && cursor <= to) {
        body.push(` ${oldLines[cursor] ?? ""}`);
        cursor += 1;
      }
      while (cursor <= block.oldTo && cursor <= to) {
        body.push(`-${oldLines[cursor] ?? ""}`);
        cursor += 1;
      }
      for (let line = block.newFrom; line <= block.newTo; line += 1) body.push(`+${newLines[line] ?? ""}`);
    }
    while (cursor <= to) {
      body.push(` ${oldLines[cursor] ?? ""}`);
      cursor += 1;
    }
    if (emitted + body.length + 1 > EDIT_DIFF_MAX_LINES) {
      lines.push(toolMarker("editDiffTruncated", {
        remaining: hunks.length - index,
        limit: EDIT_DIFF_MAX_LINES,
        path: label,
      }));
      break;
    }
    lines.push(header, ...body);
    emitted += body.length + 1;
  }
  return lines;
}

/**
 * 有界行窗口读取：定位读（`openSync` + `readSync(fd, …, position)`）+ 按块扫行 + 早停。
 *
 * 禁止全量 `readFileSync` 再 `split`——几百 MB 的文件会 `RangeError: Invalid string length`
 * 或被 OOM-kill，run 以 transport 错误终态。这里内存上限 = 一个块 + 一个残段。
 *
 * - 文件 ≤ max_bytes：扫到 EOF，行号与 `[共 N 行，offset=… 继续]` marker 与历史逐字节一致。
 * - 文件 > max_bytes：行窗口取满即早停（不再读之后的字节），marker 诚实说明「之后未读取」。
 * - 单个物理行超过 max_bytes：截断成一行并回报，其余内容丢到下一个换行（防单行 OOM）。
 * - 同一条超宽行**没跨块**（整行落在一个读块内）时走的是「整行放不下剩余额度」那条路：它一个字节
 *   都没进结果，后果与半行相同——所以只要单行本身超内容预算（`limit=1` 也救不回来）就同样记进
 *   `truncatedLines`（#196 追加轮 R4）。普通短行被额度截住不记：它靠 `readBytesCap` 的 offset
 *   续读就能拿回，报成「单行超过 max_bytes」是另一条谎。
 */
function readLineWindow(absolutePath, { start, count, maxBytes }) {
  const size = statSync(absolutePath).size;
  const fd = openSync(absolutePath, "r");
  const decoder = new StringDecoder("utf8");
  const block = Buffer.alloc(READ_BLOCK_BYTES);
  const contentBudget = Math.max(0, maxBytes - READ_MARKER_RESERVE);
  const selected = [];
  let contentBytes = 0;
  let position = 0;
  let pending = "";
  let lineIndex = 0;
  let totalLines; // 只有扫到 EOF 才已知
  let contentCapped = false;
  let lineTruncated = false;
  // 被截断的**行号**（1-based，按出现顺序）：#196 R1.2 的可执行出口要带真实行号与 offset，
  // 只留一个布尔值就说不清「是哪一行」。
  const truncatedLines = [];
  let skippingToNewline = false;

  const acceptLine = (line, { mayTruncate = false } = {}) => {
    const index = lineIndex;
    lineIndex += 1;
    if (index < start || index >= start + count || contentCapped) return false;
    const separator = selected.length > 0 ? 1 : 0;
    const header = `${index + 1}: `;
    let formatted = `${header}${line}`;
    let bytes = Buffer.byteLength(formatted, "utf8") + separator;
    if (contentBytes + bytes > contentBudget) {
      if (!mayTruncate) {
        // 整行装不进剩余额度 → 触顶。只有「这一行本身就超内容预算」（换 limit=1 也放不下，
        // 即真正的超宽行）才记行号：readLineWindow 只在跨块截断分支采 truncatedLines，
        // 整行落在单个读块内的超宽行就会从这里漏掉，模型照 readBytesCap 的 offset 续读
        // 永远跳过它（#196 追加轮 R4）。
        if (Buffer.byteLength(formatted, "utf8") > contentBudget) {
          truncatedLines.push(index + 1);
          lineTruncated = true;
        }
        contentCapped = true;
        return false;
      }
      // 超长行：按剩余额度截断（额度不够就诚实地报触顶，不假装返回了全文）
      const room = contentBudget - contentBytes - separator - Buffer.byteLength(header, "utf8") - 8;
      const fitted = fitByteBudget(line, room);
      if (fitted === "") {
        contentCapped = true;
        return false;
      }
      formatted = `${header}${fitted}`;
      bytes = Buffer.byteLength(formatted, "utf8") + separator;
    }
    contentBytes += bytes;
    selected.push(formatted);
    return true;
  };

  try {
    for (;;) {
      const read = readSync(fd, block, 0, block.length, position);
      const atEof = read < block.length;
      position += read;
      pending += read > 0 ? decoder.write(block.subarray(0, read)) : "";
      if (atEof) pending += decoder.end();

      if (skippingToNewline) {
        // 上一轮已把超长行截断回报，这一轮的开头仍是那条物理行的尾巴，直接丢
        const newline = pending.indexOf("\n");
        pending = newline === -1 ? "" : pending.slice(newline + 1);
        if (newline !== -1) skippingToNewline = false;
      }

      // 先拆行再判超长：一个块里通常有成百行，先拿 max_bytes 去比整块会误判「单行超长」
      const { lines, rest } = takeCompleteLines(pending, atEof);
      pending = rest;
      for (const line of lines) acceptLine(line);

      if (atEof) {
        if (pending !== "") acceptLine(pending);
        totalLines = lineIndex;
        break;
      }
      if (!skippingToNewline && pending.length > maxBytes) {
        // 拆完行仍未见到换行且已超字节上限 → 这是一条超长物理行：截断成一行并回报，
        // 余下内容丢到下一个换行（内存上限 = 一个块 + 一个残段，不会随文件大小增长）
        const inWindow = lineIndex >= start && lineIndex < start + count && !contentCapped;
        if (inWindow) {
          // 行号必须在 acceptLine 之前取：它会把 lineIndex 推进掉。
          truncatedLines.push(lineIndex + 1);
          acceptLine(pending, { mayTruncate: true });
          lineTruncated = true;
        } else {
          lineIndex += 1;
        }
        pending = "";
        skippingToNewline = true;
      }
      const windowFilled = (count > 0 && selected.length >= count) || contentCapped;
      if (windowFilled && size > maxBytes) break; // 早停：大文件不再往后读
    }
  } finally {
    closeSync(fd);
  }

  return { selected, totalLines, contentCapped, lineTruncated, truncatedLines, size };
}

/**
 * `normalizeNonNegativeInteger` 的**带报版**（issue #358 同族：参数被静默改写）。
 * 归一化一字不改，多的只是「我改了什么」：`offset="120"` 这类数字串会被归 0，而 0 恰是默认值
 * ⇒ 「被我改了」与「本来就要 0」在结果里逐字不可分。只**报告**不改语义（改语义要动 Stable 面）。
 *
 * @returns {{ value: number, note: string | null, facts: ReturnType<typeof paramErrorFacts> | null }}
 *   `note` 为空表示未改写；`facts` 是同一件事的事实集（issue #375），未改写时为 `null`
 */
function normalizeIntegerWithReport(value, fallback, name) {
  const value2 = normalizeNonNegativeInteger(value, fallback);
  if (value === undefined || value === value2) return { value: value2, note: null, facts: null };
  const note = !Number.isFinite(value)
    ? `${name}=${JSON.stringify(value)} 不是数字，已按 ${fallback} 处理`
    : Number(value) < 0
      ? `${name}=${JSON.stringify(value)} 是负数，已按 0 处理`
      : `${name}=${JSON.stringify(value)} 不是整数，已向下取整为 ${value2}`;
  // issue #375：事实集与新出口的接线就在 `value` 这一个口（`note` 仍旧自算，所以旧文案字节不变；
  // 断掉 `value` ⇒ 只有新出口的 received 格变，对账格当场红）。
  const facts = paramErrorFacts({
    tool: "readFile", field: name, expected: "整数", value, detail: note,
    next: `重传 readFile 并传整数 ${name}`,
  });
  return { value: value2, note, facts };
}

function fileReadMarkers(window, {
  start, count, maxBytes, displayPath, parameterNotes = [], parameterFacts = [], unifiedParamErrors = false,
  tokenCap,
}) {
  const markers = [];
  // 参数被改写时报一句（issue #358 同族）：只说本次真值与重传方式，不改任何语义。
  if (parameterNotes.length > 0) {
    if (unifiedParamErrors) {
      // issue #375：同一条事实改由统一出口出词；**归一行为本身没变**（仍返回正文）。
      markers.push(...parameterFacts.map((facts) => renderParamError(facts)));
    } else {
      const names = [...new Set(parameterNotes.map((note) => String(note).split("=")[0]))].join(", ");
      markers.push(toolMarker("readParamAdjusted", { notes: parameterNotes, names }));
    }
  }
  const nextOffset = start + window.selected.length;
  // issue #867 里程碑 2：token 预算裁掉了整行 ⇒ 那条「还有更多行」的 marker 由它接管
  // （两条都说「还能继续读」会让模型以为被截了两次，且它们的 offset 语义一样）。
  const tokenDropped = tokenCap !== undefined && tokenCap.dropped > 0;
  if (window.contentCapped) {
    markers.push(toolMarker("readBytesCap", { maxBytes, total: window.totalLines, offset: nextOffset }));
  } else if (window.totalLines !== undefined) {
    if (tokenDropped) {
      // 交给下面的 readTokenCap
    } else if (start + count < window.totalLines) {
      markers.push(toolMarker("readMoreLines", {
        total: window.totalLines,
        offset: start + count,
        size: window.size,
      }));
    } else if (window.selected.length === 0 && window.totalLines > 0) {
      // offset 越过末尾：以前这里是**空串**（模型分不清「空文件」与「我多读了」）。
      markers.push(toolMarker("readEof", {
        offset: start,
        total: window.totalLines,
        lastOffset: Math.max(0, window.totalLines - 1),
      }));
    }
  } else {
    markers.push(toolMarker("readNotScanned", {
      size: window.size,
      maxBytes,
      offset: nextOffset,
    }));
  }
  if (tokenDropped) {
    markers.push(toolMarker("readTokenCap", {
      maxTokens: tokenCap.maxTokens,
      lines: window.selected.length,
      offset: nextOffset,
    }));
  }
  if (window.lineTruncated) {
    // 超宽行的出口必须带**本次调用**的真值（路径 + 行号 + 该行 offset），否则模型无从续读（#196 R1.2）。
    const lines = window.truncatedLines ?? [];
    markers.push(toolMarker("readLineTruncated", {
      maxBytes,
      size: window.size,
      path: displayPath,
      count: lines.length > 0 ? lines.length : 1,
      line: lines[0] ?? start + 1,
      offset: lines.length > 0 ? lines[0] - 1 : start,
    }));
  }
  return markers;
}

// ---------------------------------------------------------------------------
// readFile 返回末尾的 token 估值行（issue #867 里程碑 1）
//
// 只做一件事：把「本次返回有多少 token」以**估值**的口径告诉模型。本切片**不动**任何读取语义
// （`FILE_READ_MAX_BYTES_DEFAULT`、`offset` / `limit`、`readLineWindow` 的分块与续读一字未改），
// 也不动估算器本体（`src/tokens.js` 只导入）。
// ---------------------------------------------------------------------------

/** 估值行的外壳：那两句字面就是「这行是估值」的标注，测试拿它做存在性判据（反向证）。 */
const READ_TOKEN_ESTIMATE_PREFIX = "[本次返回约 ";
const READ_TOKEN_ESTIMATE_SUFFIX = " token（引擎启发式估值，非真实 tokenizer）]";

/**
 * 千分位逗号分组（`12400` → `12,400`）。
 *
 * 为什么不用 `Number#toLocaleString()`：它跟 **locale** 走（`en-US` 给 `12,400`、`de-DE` 给
 * `12.400`、`fr-FR` 给 `12 400`），于是同一个返回文本会随 CI 机器的 ICU 默认语言变字面——而
 * 这一行是要被测试**逐字**对账的。这里按 3 位一组硬切，任何环境下输出都同一个字符串。
 *
 * @param {number} value 非负整数（估值本身向上取整，不会是负数或小数；负号只是防御）
 * @returns {string}
 */
function formatGroupedInteger(value) {
  const grouped = String(Math.trunc(Math.abs(value))).replace(/\B(?=(?:\d{3})+(?!\d))/gu, ",");
  return value < 0 ? `-${grouped}` : grouped;
}

/**
 * 组装估值行，口径是**写死的**（改它就改掉了测试断言的东西）：
 *
 * 数的是**除这一行自己以外**的完整返回文本——正文行（含行号与换行）+ 全部 marker，就是
 * `readFile` 里 `parts.join("\n")` 那个串。不把估值行自己算进去的理由是**自指**：加上这一行，
 * 数就变大；数变大又改变这一行的长度（数字多一位 ⇒ 字节多一），再算又要变——没有不动点，
 * 于是「报出的数」永远不等于「返回文本的 token 数」。这和 #628 从描述里删掉「本文件自己的容量」
 * 那个锚点是同一种病。所以口径固定成「不含估值行」，`test/tools/file-tools.test.js` 按这个口径
 * 断言**逐字相等**（`报出的数 === estimateTokens(剥掉估值行的文本)`），不是「差不多」。
 *
 * @param {string} body 不含估值行的完整返回文本
 * @returns {string}
 */
function readTokenEstimateLine(body) {
  return `${READ_TOKEN_ESTIMATE_PREFIX}${formatGroupedInteger(estimateTokens(body))}${READ_TOKEN_ESTIMATE_SUFFIX}`;
}

// ---------------------------------------------------------------------------
// `max_estimated_tokens`（issue #867 里程碑 2）：把已选行按 token 预算**后置**裁一遍。
//
// 为什么是后置裁剪，而不是把记账塞进 `readLineWindow` 的块循环：那个循环里住着 #506 的四条
// 不变量（分片续读零丢失 / 不劈坏多字节字符 / 超宽行有出口 / 不超字节），在它中间插一个
// 「累计 token」的分支就等于把那四条一起改写一遍。这里**只对已经选好的整行做取舍**：
// `readLineWindow` 一行不改 ⇒ 那四条按构造保持；token 预算只是**第二道闸**，与字节上限
// 取更小的那个（字节仍是硬边界）。
//
// 切点落在**行边界**（整行取舍）⇒ 天然不会劈坏多字节字符，不需要另造一套码点切分。
// ---------------------------------------------------------------------------

/** `max_estimated_tokens` 的下限：再小就等于「什么都读不到」，那不该是一个合法请求。 */
const FILE_READ_MAX_TOKENS_MIN = 256;

/**
 * 预算里给 marker 预留的估算量（**保守上界**）。
 *
 * marker 文本本身取决于裁剪结果（裁到哪一行 ⇒ marker 里写哪个 offset ⇒ marker 多长），是个循环
 * 依赖。所以这里不求解，只留一个足够大的上界：宁可少给一行，也不许让「正文 + marker」越过上限。
 * `readTokenCap` 那段文案在本仓估算器下约 60–70 token，200 是它的两倍多。
 */
const READ_TOKEN_MARKER_RESERVE_TOKENS = 200;

/**
 * 把 `selected` 按 token 预算裁成前缀（整行取舍），返回裁后数组与被丢掉的行数。
 *
 * 用**二分**而不是逐行累加：估算器是逐字符启发式（`ceil` 在最后一步），逐行累加会与「整段文本
 * 估一次」有偏差；而每加一行就 `join` 一次是 O(n²)。二分只在**整段前缀**上调用估算器（约
 * log₂n 次），既与「整段估」口径一致，又不重复实现估算公式。
 *
 * 单调性：前缀越长字符越多 ⇒ 估算值不减，所以二分成立。
 *
 * @param {string[]} selected 已格式化的行（含 `行号: ` 前缀）
 * @param {number | undefined} maxTokens 上限；`undefined` = 不设上限（行为与里程碑 1 完全一致）
 * @returns {{ selected: string[], dropped: number }}
 */
function trimSelectedToTokenBudget(selected, maxTokens) {
  if (maxTokens === undefined) return { selected, dropped: 0 };
  const budget = Math.max(0, maxTokens - READ_TOKEN_MARKER_RESERVE_TOKENS);
  const estimateOf = (count) => (count === 0 ? 0 : estimateTokens(selected.slice(0, count).join("\n")));
  if (estimateOf(selected.length) <= budget) return { selected, dropped: 0 };
  let feasible = 0; // 已知可行（0 行恒可行）
  let infeasible = selected.length; // 已知不可行（上面判过）
  while (infeasible - feasible > 1) {
    const middle = Math.floor((feasible + infeasible) / 2);
    if (estimateOf(middle) <= budget) feasible = middle;
    else infeasible = middle;
  }
  return { selected: selected.slice(0, feasible), dropped: selected.length - feasible };
}

// ---------------------------------------------------------------------------
// 工具 schema（工具名与既有字段保持不变，零迁移；新参数一律 snake_case）
// ---------------------------------------------------------------------------

export const FILE_TOOL_DEFINITIONS = [
  {
    name: "readFile",
    // 额度事实只活在这一段文字里：模型看不到实现，只能靠它决定一次要多少（issue 261013 R3）。
    // 只写无状态的静态事实（默认值/单位换算），不引入「首次读某文件才提示」这类跨调用状态。
    // ★ 2026-11-17 issue #628：**这一段去数字化了**——下面那些「本仓实测」的档位数字（fewest /
    //   median / most、两个 CJK 锚点、#267 的三档 token 样本、本仓 `.js` 文件数）**整组删掉**，
    //   不是漏改，也不要因为它们变红就把数字塞回来。裁决原文在 issue #628 的最后一条评论。
    //   病根（#271 的样本选择 + #267 的自指锚点）：这些数是从**本仓源码统计**出来的，于是
    //   「给 `src/loop/budget.js` 加 29 行中文注释」这种与 readFile 毫无关系的改动，会逼着改一句
    //   **模型可见**的文案（#609 实测：样本中位 6,056 → 6,007，描述声称 6,157 越过 ±2% ⇒ 红）；
    //   而 #267 的密实档锚点是**本文件自己** ⇒ 改这段注释会改掉它自己声称的数（自指）。
    //   换样本只是把漂移源挪个地方，所以这里只留**不会漂的机制事实**：`max_bytes` 默认 262144
    //   = 256 KiB、预算按 UTF-8 字节计、换算式（`wc -c` ÷ `wc -l`）、`offset`/`limit` 语义、marker 续读；
    //   token 那一档改成**由 `src/tokens.js` 的 `estimateTokens()` 公式推出**的区间（现算：ASCII
    //   3.0434 B/token ⇒ 256 KiB ≈ 86,134 token；纯汉字 1.7391 B/token ⇒ ≈ 150,733 token），
    //   估算器改了而文案没跟，由 `test/tools/file-tools.test.js` 那两条稳定判据当场咬红：
    //   ① 描述里不许再出现仓内实测数字（数字白名单 + 禁用形状），② token 区间必须等于估算器
    //   现算的区间（双向）。下面第十七刷往上的历史注**保留**（它们是历史，不是现状）。
    // issue #267：token 那三个档是**复测值**，不是估的——口径 `estimateTokens(前 200 行)`，样本写死在
    // `test/tools/file-tools.test.js`：190（`src/text/label.js`，稀疏短行）/ 2,493（`bin/sessions.js`，
    // 工单样本的中位）/ 4,773（**本文件**，密中文注释 = CJK 密度上限，也是全包 83 个 `src/`+`bin/`+`examples/`
    // `.js` 同一测法的最大值）。旧文案只写「~2,500」，正好压在中位数上、把 1.8× 的尾巴藏了。
    // 复测命令与全量清扫结果见 CHANGELOG 的 #267 条目；`test/tools/file-tools.test.js` 会拿上面三个写死的
    // 样本当场复测，并把测得的数**夹在描述声称的档位里**（把档位改小就红），所以这段文字不能随手改小。
    // issue #275：这一段**不再声称本仓有多少个 `.js`**（旧文案写「the 83 `.js` files shipped here」、
    // 「not one of the 83 …」）。理由：①宿主读的是自己的树，本仓文件数对它没有意义；②那个总数一旦写死，
    // 任何人新增一个 `.js` 都会红在 `test/tools/file-tools.test.js` 上（与 readFile 行为无关的税）。
    // 保留的是**换算式 + 三个档位（fewest / median / most）+ 两个 CJK 锚点**：档位仍是本仓口径的实测样本，
    // 由测试里那 5 个角色文件（fewest / densest / median / most / self）当场复测钉住，改坏数字仍然当场红。
    // ⚠ 2026-10-21 复测（工单 261021 那一刀之后）：floor 从 `src/loop/state-view.js` 的 4,387 行换成
    //   `src/loop/resume-manager.js` 的 4,286 行——那一刀净给它加了 62 行中文注释（130 增 / 68 删），
    //   平均行字节 48.6 → 61.1、CJK 字节占比 9% → 24%，于是**它**取代 state-view.js 成为「一次装得最少」那一个。
    //   于是「floor 恰好就是 CJK 最密那一个」这个 2026-10-13 的巧合不再成立，句子拆成**两个各自复测的锚点**；
    //   中位同时从记录值 7,290 换成这次实测的 7,243（main 上实测已是 7,243，只差 0.65% ⇒ 一直没红）。
    // ⚠ 2026-10-23 复测（issue #391 宿主采用那一刀之后）：中位锚点文件 `bin/repl.js` 加了
    //   `--require-deliverable` / `loopOptions.deliverables` / `loopOptions.cwd`（+30 行），容量
    //   7,243 → 7,009；`bin/guard-metrics.js` 加了交付物计数渲染后不再是「一次装得最多」那一个
    //   （9,772 → 5,671），most 档改钉 `src/messages/openai-normalization.js`（9,587）；token 稀疏档
    //   同因改钉 `src/text/label.js`（150 → 190）。三个数都是当场复测值，`test/tools/file-tools.test.js`
    //   的五角色锚点与三档 token 样本逐字钉着它们。
    // ⚠ 2026-10-24 第十刷（issue #425 第二轮评审）：`src/loop/resume-manager.js` 的引擎独占命名空间收成
    //   `:engine:`（删掉裸 `:control:` 这个 token + 注释改写，+247 字节 / +1 行），均行字节
    //   66.1828 → **66.5533**、容量 3,960 → **3,938**、CJK 占比 31.94% → **32.08%**；描述里 floor 与
    //   均行字节随之 `3,960 → 3,938`、`66.2 → 66.6`（同位数 ⇒ 对本文件字节中性），CJK 仍是 32%。
    // ⚠ 2026-10-25 第十一刷（issue #453，**floor 换了文件、也换了口径**）：`bin/provider-timeouts.js`（#441 落地的新文件）
    //   实测容量 **3,903**（11,888 B / 177 行 ⇒ 67.1638 B/line、CJK 45.02%）—— 比描述里的 3,938 **更低**。
    //   缺口不在数字算错，而在**口径**：`fewest` 角色钉的是 #271 那份写死样本的最小值，样本外的 17 个
    //   `src/`+`bin/`+`examples/` 文件（含这个新文件）从来没人量 ⇒ 描述里那句 floor 对全树**不再是真话**。
    //   修法（issue 的三选一，选 ①）：floor 是「没有文件比这更少」的**全称命题**，只能靠枚举全树证明，所以
    //   `fewest` 角色改钉全树真最小值 `bin/provider-timeouts.js`（3,903），描述里写明口径 = `src/`+`bin/`+`examples/`
    //   三棵树的最小值，测试里新增一格把「描述声称的 floor == 全树实测最小值」钉死（新文件把真最小值拉低就红）。
    //   `median` / `most` 仍是写死样本口径（样本中位 6,952 与全树中位 6,517 不同；中位是典型值，随新增文件漂移
    //   会给全仓加税，所以描述里**明写**这两个数来自固定样本）。`densest` 照旧钉样本最密（state-view 37.31%），
    //   全树最密现在也是 floor 那个文件（45.02%）—— 该差异由 `anchorsStillHold.densestIsThePinnedOne: false` 如实报告。
    // ⚠ 2026-10-26 第九刷（issue #537，**这一刷不是数字漂了，是承诺粒度改了**）：上面每一次刷都是「实测最小值挪了 ⇒ 描述跟着挪」，
    //   代价是给最密那个文件（`bin/provider-timeouts.js`，67.1638 B/line）**加 1 个字节**就得再刷一次描述——承诺值被排版细节决定。
    //   现在承诺改成**实测最小值向下取整到 50 行一档**：描述写 `fewest ≥ 3,900 lines (… measured minimum 3,903, rounded down to the nearest 50, …)`，
    //   全称句也跟着改成 `no file in those three trees reads fewer than 3,900`（比实测更宽 ⇒ 依然为真且不夸大）。
    //   效果：实测最小值在 3,900..3,949 这一档里怎么挪都不用改描述；跨档才刷（测试里那条由实测推导的零容差断言管这件事）。
    //   本轮只有**两个数**动（3,903 → 3,900 两处），`self` 角色行同片复测（描述就在本文件里，改句就挪它自己的字节数）。
    // ⚠ 2026-10-27 第十刷（issue #540，**这一刷一个数字都没动，改的是叙事挂在哪个身份上**）：floor 那句原本
    //   兼着「floor 自己就是 CJK 重文件（`bin/provider-timeouts.js`, 45%）」这个断言 ⇒ **谁最少**一漂，面向模型的
    //   文案就跟着变假话。这是 #537 刚拆掉的「复测刷描述」税换了根引线：floor 身份只剩 2 行余量
    //   （`src/loop/option-normalization.js` 3,905 vs `bin/provider-timeouts.js` 3,903），S3 下一片几乎必然换人，
    //   而继任者是英文注释文件（CJK 占比 18%，且还在降）⇒ 那句话当场变谎。
    //   现在 CJK 那句只挂在 `densest` 角色上（`src/loop/state-view.js`, 37%，#271 起一字未动的固定样本锚点），
    //   floor 那句只留换算式 + 档位下界（`fewest ≥ 3,900 … measured minimum 3,903, rounded down …`），
    //   **不再点名文件、不再声称 floor 是 CJK 重文件**。测试里 `floorCjkPercentClaim` 那条换成反向证
    //   （描述里不许再把 CJK 属性绑在 floor 身份上 / 不许点名 floor 那个文件），`densest` 一侧的实测断言原样保留。
    //   身份迁移反向证已实跑：临时给 `src/loop/option-normalization.js` 加一行注释 ⇒ 只红角色表（`fewest.rel` /
    //   `fewest.capacity` 对不上），**描述相关断言全绿**；撤掉后恢复。
    // ⚠ 2026-10-28 第十一刷（issue #543，**这一刷不是数字漂了，是把证据从承诺里摘出去**）：
    //   A20 之后全树最小容量是 `src/loop/option-normalization.js` 3,901，而描述里还写着 `measured minimum 3,903`——
    //   门禁**不红**：#537 的防退化断言是 `|实测 − 承诺| ≤ 50`，2 行的偏差当然过 ⇒ 一个**活在绿色门禁里的假数字**。
    //   根因不是那个数过期了，而是它**本不该在承诺里**：面向模型的承诺只有**档位**（fewest ≥ 3,900，全称句
    //   `no file in those three trees reads fewer than 3,900`），精确实测最小值是**证据**（复测记录、角色表里的
    //   `fewest.capacity` 才是它的家）。写进对外文案的代价是：每次 floor 换人都欠一次文案同步，而换人已经发生过两次
    //   （provider-timeouts.js → option-normalization.js），承诺本身却一次都没变过。
    //   所以这一段只删那半句、保留换算式（`rounded down to the nearest 50`）与档位下界，句子结构不动。
    //   测试侧同步：`|实测 − 承诺| ≤ 50` → **档位紧致性** `tier_floor ≤ 实测 < tier_floor + 50`（更严：
    //   旧形态会放过「承诺 3,950 / 实测 3,901」这种档位虚高），并加一条结构性反向证——描述里不许再出现
    //   `measured minimum N`。本轮描述净删 25 字节 / 增 27 字节（同一个句子），`self` 角色行同片复测。
    // ⚠ 2026-11-07 第十三刷（issue #730，**换人 + 跨档两件事同时发生**）：本单给
    //   `src/loop/pending-tool-result.js` 加了 156 行（中段普查与四条放弃成因的中文注释），它的均行字节
    //   66.7 → **69.9613** ⇒ 它取代 `src/loop/option-normalization.js`（本轮实测 3,854）成为全树真最小值。
    //   实测最小值 3,746 已经**不在** [3,750, 3,800) 这一档里 ⇒ 按 #537 的换算式换档：两个档位数字
    //   `fewest ≥ 3,850` 与 `reads fewer than 3,850` 一起改成 **3,700**，fewest 那一档的均行字节
    //   `68.0` → **70.0**（三处都是同位数替换 ⇒ 对本文件字节中性，`self` 那一行不用重测）。
    //   其余四个角色当场复测过，**一个都没刷**（#543：换人才刷，没跨档就不动）：`densest`
    //   `src/loop/state-view.js` 4,384（记录 4,364，+0.46%）、CJK 36.6%（记录 37.0%）、`median`
    //   `src/store/file.js` 6,212（逐字未动）、`most` `src/loop/abort.js` 9,407（逐字未动）、`self`
    //   本文件 4,676（记录 4,678，-0.04%）。逐字段旧值→新值与机制写在测试侧角色表那一条的历史注里。
    // ⚠ 2026-11-08 第十四刷（issue #769 R2，**只动了 `median` 那一档**）：`median` 钉的那个文件
    //   `src/store/file.js` 又被本单长了——恢复行独立通道（`recoveryRowsPath()` + 它自己那份 dedup 缓存
    //   + `appendRecoveryRow()` / `listRecoveryRows()` 与二者的 `@returns` 类型声明）把它从 25,021 顶到
    //   27,630 字节 / 593 → 636 行，均行字节 42.1939 → **43.4434** ⇒ 容量 6,212 → **6,034**（字节 +10.43%、
    //   容量 −2.87%，都远超 ±2%）。描述那一档 `median 6,212 (42.2)` → `median 6,034 (43.4)`（**同位数
    //   替换 ⇒ 对本文件字节中性**）；本行以上的历史注与其余四档逐字未动，`self` 那一行按新实测刷新。
    // ⚠ 2026-11-09 第十五刷（issue #769 R3，**`median` 那一档换人**）：同一个文件又被本单长了——
    //   `clearRecoveryRows()` + 它的路径助手与类型声明把它从 27,630 顶到 29,368 字节 / 636 → 666 行
    //   （均行字节 43.4434 → **44.0961** ⇒ 容量 6,034 → **5,944**），在 83 个写死样本里按容量排到第 **38/83**，
    //   而样本中位仍是 **6,157**（`src/loop/error-ledger.js`）⇒ 两条 ±2% 断言（「描述声称的中位行数容量」对样本中位、
    //   「median 档 == 那个文件当场实测」）的交集只剩 `[6,034, 6,063]`，再没有一个既是实测值又是档位值。
    //   按 #730 先例把 `median` 角色交给当时真在中位的那一个：`src/loop/error-ledger.js`
    //   6,727 B / 158 行 ⇒ 均行 42.5759 ⇒ 容量 **6,157**、CJK 29.567%。描述那一档
    //   `median 6,034 (43.4)` → `median 6,157 (42.6)`（**同位数替换 ⇒ 对本文件字节中性**，`self` 不用重测）；
    //   `fewest`（`pending-tool-result.js` 3,746）/ `most`（`abort.js` 9,407）/ `densest`（`state-view.js` 4,384，
    //   记录 4,364，+0.46%）/ `self`（本文件 130,123 B / 2,302 行 ⇒ 4,637）当场复测逐字未越界 ⇒ 一列都没刷。
    // ⚠ 2026-11-09 第十六刷（issue #769 R10，**floor 换人 + 跨档**）：本单与主干 `#754` 给
    //   `src/loop/resume-manager.js` 的中文注释抬高了它的均行字节（本树实测 **70.9154**），它取代
    //   `src/loop/pending-tool-result.js`（3,708）成为全树一次装得最少的那一个（**3,696**）⇒ 档位从
    //   `[3,700, 3,750)` 掉到 `[3,650, 3,700)`：下面两个档位数字 `fewest \u2265 3,700` 与 `reads fewer than 3,700`
    //   一起改成 **3,650**，fewest 那一档的均行字节 `70.0` → **70.9**（两处档位数字都是**同位数替换**）。
    //   承诺没写高（`assertTierTight` 零容差一字未动：3,650 ≤ 实测 3,696 < 3,700）、也没补 `measured minimum N`
    //   （#543：实测最小值是证据不是承诺）。⚠ **本注自己给本文件加了字节** ⇒ `self` 那一档按 #537 先例重测：
    //   130,123 → 132,340 B / 2,302 → 2,319 行 ⇒ 均行 56.5261 → 57.0677 ⇒ 容量 **4,637 → 4,577**（下面那句
    //   `own source fits` 同位数跟着刷；刷完再测一次 ⇒ 逐字相同 ⇒ 已收敛）。`densest` / `median` / `most`
    //   本单一行没碰，当场复测未越界 ⇒ 一列没刷（`densest` 4,384 / CJK 36.6%：记录 4,364 / 37.0%，±容差内；
    //   `median` 6,157 与 `most` 9,407 与记录**逐字相同**）。逐字段旧值→新值写在测试侧角色表那一条。承诺没写高（`assertTierTight`：3,650 ≤ 3,696 < 3,700，零容差一字未动）、
    //   也没补 `measured minimum N`（#543：实测最小值是证据不是承诺）。逐字段旧值→新值写在测试侧角色表那一条。
    // ⚠ 2026-11-17 第十七刷（issue #609 顶红的复测，**`median` 那一档换人**；测试侧同一件事记作**第十六刷**——
    //   本文件的刷号自 2026-10-26 起就与测试侧差一格，两条台账各自递增，这里照本文件自己的下一个号写）：
    //   #609 给 `src/loop/budget.js` 的截断预算加了一圈中文注释（22,481 → **23,998** 字节 / 521 → **550** 行
    //   ⇒ 均行字节 43.1497 → **43.6327** ⇒ 容量 6,075 → **6,007**），**被改的这个文件自己就是写死样本的第 42/83 个**
    //   ⇒ **样本中位从 6,056（`src/display/projection.js`）挪到 6,007**，中位元素正是 `src/loop/budget.js`。描述里
    //   那句 `median` 钉的 `src/loop/error-ledger.js` **本轮一字未动**（6,157 与记录逐字相同）——红的是「描述声称的
    //   中位行数容量」对样本中位（6,157 vs 6,007 = **2.50%** 越过 ±2%）。两条 ±2% 断言的交集 `[6,034, 6,127]` 非空，
    //   但里面**没有任何一个实测值**（既不是样本中位也不是被钉文件的实测）⇒ 按 #730 / #769 R3 先例**换人**，
    //   不按 #493 那样在交集里挑一个既不等于实测也不等于档位的中间数。描述那一档
    //   `median 6,157 (42.6)` → `median 6,007 (43.6)`（**同位数替换 ⇒ 对本文件字节中性**，这一处本身不动 `self`）；
    //   其余**三档**当场复测与记录**逐字相同**（`fewest` 3,854 / `densest` 4,384 / `most` 9,407）⇒ 一列没刷；
    //   `self` 在写本注**之前**复测也仍是 4,577（与记录逐字相同）——它本轮要刷只有一个成因，就是下一行。
    //   ⚠ **但本注自己给本文件加了字节** ⇒ `self` 那一档按 #537 先例同片重测：133,104 → **135,358** 字节 /
    //   2,324 → **2,340** 行 ⇒ 均行 57.2737 → **57.8453** ⇒ 容量 **4,577 → 4,531**（下面那句 `own source fits`
    //   同位数跟着刷；**判据一个没动**：±2% / ±1% 常量、`measureReadLineCapacity`、83 条写死样本、
    //   `assertTierTight` 全部一字未动——本刷只是复测 + 同步声称；让中位不随样本成员漂移的结构性修法是 #628）。
    description: "Read a text file by line range. "
      + "`offset` is a **0-based** line index (the line numbers printed in the result are 1-based, so `offset=200` "
      + "continues after line 200); default 0. "
      + "`limit` is a **line count**, default 200. "
      + "One call returns at most `max_bytes` UTF-8 bytes (default 262144 = 256KB) \u2014 the budget is counted in BYTES, "
      + "so how many lines fit is `max_bytes ÷ average bytes per line`: divide the file's byte size by its line count "
      + "(e.g. `wc -c` ÷ `wc -l`) and fold that for the file in hand, instead of assuming a line count. "
      + "No line capacity is quoted here as a number measured from this repo: this codebase is not your tree, and "
      + "any such figure goes stale the moment someone edits an unrelated file. Wide lines cut the count "
      + "proportionally and CJK cuts hardest (3 UTF-8 bytes per character). "
      + "Token budget, derived from the engine's own estimator (~3.5 characters per token for non-CJK, ~1.5 for "
      + "CJK, \u00d71.15 margin) rather than measured from any file here: tokens \u2248 bytes ÷ 3.04 for ASCII source and "
      + "\u2248 bytes ÷ 1.74 for text that is nothing but Chinese characters \u2014 so a call that fills the whole 256KB cap "
      + "costs ~86,000 tokens of ASCII up to ~151,000 tokens of pure Chinese characters, and a call that fills a "
      + "tenth of the cap costs a tenth of that. It is a heuristic estimate, not a real tokenizer. "
      + "Either way the byte cap is far more than a single `limit` will ask for, so it is rarely what stops you. "
      + "Estimate the budget first and ask for it **in one call** \u2014 when unsure take more (e.g. `limit=1000`) "
      + "rather than conservatively paging 200 lines at a time. Whatever is withheld is reported by a marker that "
      + "carries the exact `offset` to continue from. "
      // issue #867：返回末尾多一行**估值** token 数，模型得知道它在那里、以及它是什么口径。
      // 只提机制（位置 + 估值身份 + 不含自己），不提任何仓内实测数字（#628 那一整类刚删掉）。
      + "Every result ends with one final line carrying an **estimated** token count for the text above it \u2014 the "
      + "same engine heuristic, not a real tokenizer, and the figure deliberately excludes that line's own length, "
      + "so read it as what this call roughly cost you, never as a completeness claim. "
      // issue #867 里程碑 2：可选的 token 上限。只说机制（两个闸取更小者、停下给续读 offset），
      // 不写任何仓内实测数字（#628 那一类不许回来）。
      + "Pass `max_estimated_tokens` to cap this call by estimated tokens instead of bytes: both caps stay in force and "
      + "the smaller one wins, and when the token cap is what stopped the read the result names it and gives the `offset` "
      + "to continue from.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: {
          type: "integer",
          description: "0-based index of the first line to return (default 0). Result line numbers are 1-based: to continue after the last line shown as `200:`, pass offset=200.",
        },
        limit: {
          type: "integer",
          description: "Number of lines to return (default 200). Non-finite/negative values are normalized to the default/0.",
        },
        max_bytes: {
          type: "integer",
          description: "Maximum UTF-8 bytes returned per call (default 262144 = 256KB). Values outside 1024-4194304, or non-integers, are NOT clamped to the bounds \u2014 they are ignored and the default is used.",
        },
        max_estimated_tokens: {
          type: "integer",
          description: "Optional cap on the estimated token size of this call's result (no default: omit it and no token cap applies). "
            + "It is the engine's own character-class heuristic, NOT a real tokenizer, so treat it as an order-of-magnitude budget. "
            + "`max_bytes` still applies: both limits are enforced and the smaller one wins. When this cap stops the read, "
            + "the result says so and carries the exact `offset` to continue from, so nothing is lost \u2014 it is only paged. "
            + "Non-integers are ignored; values below 256 are raised to 256.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "searchText",
    description: "Search text files for a pattern with an EXPLICIT match mode: `mode` is required and has no default, "
      + "set mode=\"literal\" for fixed-string matching or mode=\"regex\" for JavaScript regular expressions. "
      + "This tool is a pure-Node walk, not a borrowed CLI binary and it carries no capability from any tool name: "
      + "no -i/-A/-B/-C/--type, .gitignore is NOT read, and name_pattern matches the FILE NAME only — it never crosses `/`, "
      + "so `**/*.ts` style glob patterns do not work. "
      + "node_modules/dist/build/target/vendor and dot-directories are skipped by default and reported at the end of the result. "
      + "Hits are returned as `path:line:matched line`, one per line; a matched line is returned whole up to 500 characters "
      + "and a longer line is cut to 500 plus a trailing `\u2026` \u2014 that width cap is this implementation's own output budget. "
      + "Truncated results carry `offset=\u2026 \u7ee7\u7eed` for continuation; skipped entries and truncation are also reported in the "
      + "structured result metadata (the model reads the marker text, not the fields).",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        mode: {
          type: "string",
          enum: ["literal", "regex"],
          description: "Required, no default: \"literal\" = match the pattern as a fixed string, \"regex\" = JavaScript regular expression. A missing or unknown mode is an error; nothing is guessed.",
        },
        path: { type: "string" },
        name_pattern: {
          type: "string",
          description: "Filter by FILE NAME only (simple `*` wildcard). It never matches a directory part and never crosses `/`: use `*.test.js`, not `**/*.test.js`.",
        },
        max_results: { type: "integer", description: "Default 50, hard cap 200." },
        maxResults: { type: "integer", description: "Alias of max_results." },
        offset: { type: "integer", description: "Skip this many hits before returning (default 0); a truncated result reports the offset to continue from." },
        include_vendor: { type: "boolean", description: "Default false: skip node_modules/dist/build/target/vendor." },
        include_hidden: { type: "boolean", description: "Default false: skip dot-directories such as .git." },
      },
      required: ["pattern", "mode"],
      additionalProperties: false,
    },
  },
  {
    name: "rg",
    description: "Deprecated alias of searchText (issue #195): use searchText instead, passing mode explicitly. "
      + "This alias keeps the borrowed command name and its priors; searchText states its match mode explicitly "
      + "and names its file-name-only filter `name_pattern`. "
      + "Recursively search text files with a regular expression (the ripgrep command's own default). "
      + "Set is_regex=false for literal matching, equivalent to `rg --fixed-strings`. "
      + "Pure-Node subset, not the ripgrep binary: no -i/-A/-B/--type, .gitignore is NOT read; "
      + "node_modules/dist/build/target/vendor and dot-directories are skipped by default and reported at the end of the result. "
      + "A matched line is returned whole up to 500 characters; a longer line is cut to 500 plus a trailing `…` — that width cap is "
      + "this implementation's own output budget (a single minified line can be hundreds of KB); the real `rg` command "
      + "never truncates lines, and the cap is shared verbatim with grep.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        maxResults: { type: "integer" },
        max_results: { type: "integer", description: "Alias of maxResults (default 50, hard cap 200)." },
        is_regex: {
          type: "boolean",
          description: "Default true: the pattern is a regular expression (matches ripgrep and matches this library's grep). Set false for fixed-string literal matching (rg --fixed-strings).",
        },
        include_vendor: { type: "boolean", description: "Default false: skip node_modules/dist/build/target/vendor." },
        include_hidden: { type: "boolean", description: "Default false: skip dot-directories such as .git." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "grep",
    description: "Deprecated alias of searchText (issue #195): use searchText instead, passing mode explicitly. "
      + "This alias keeps the `glob` name for the file-name-only filter, which never crosses `/`. "
      + "Search file contents with a regex or literal pattern, grouped by file. "
      + "is_regex=true (the default) matches as a regular expression, equivalent to `grep -E`; is_regex=false matches the pattern literally, equivalent to `grep -F`. "
      + "Pure-Node subset, not the grep binary: JavaScript regex rather than BRE/ERE, no -i/-A/-B/--include, .gitignore is NOT read; "
      + "node_modules/dist/build/target/vendor and dot-directories are skipped by default and reported at the end of the result. "
      + "A matched line is returned whole up to 500 characters; a longer line is cut to 500 plus a trailing `…` — that width cap is "
      + "this implementation's own output budget (a single minified line can be hundreds of KB); the real `grep` command "
      + "never truncates lines, and the cap is shared verbatim with rg.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: {
          type: "string",
          description: "Matches the FILE NAME only (simple `*` wildcard): it never matches a directory part and never crosses `/`, so use `*.test.js` rather than `**/*.test.js`.",
        },
        is_regex: {
          type: "boolean",
          description: "Default true: regex matching (grep -E). Set false for fixed-string literal matching (grep -F).",
        },
        max_results: { type: "integer" },
        maxResults: { type: "integer", description: "Alias of max_results (default 50, hard cap 200)." },
        include_vendor: { type: "boolean", description: "Default false: skip node_modules/dist/build/target/vendor." },
        include_hidden: { type: "boolean", description: "Default false: skip dot-directories such as .git." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "tree",
    description: "List a directory tree. Skips node_modules/dist/build/target/vendor and dot-directories "
      + "unless include_vendor/include_hidden=true; truncation always carries a marker with the remainder count.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        depth: { type: "integer" },
        include_vendor: { type: "boolean", description: "Default false: skip node_modules/dist/build/target/vendor." },
        include_hidden: { type: "boolean", description: "Default false: skip dot-directories such as .git." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "edit",
    description: "Apply exact-match text replacements to one file (issue #191): edits is a list of {oldText, newText}, "
      + "and a single such object or the whole list as a JSON string is accepted too (models emit all three shapes). "
      + "EXACT matching only — oldText must equal a span of the file byte for byte, whitespace and indentation included: "
      + "there is NO fuzzy fallback (no NFKC folding, no curly-quote folding, no trailing-whitespace tolerance), so one "
      + "wrong character in oldText is an error result rather than a silent near miss. Every oldText is matched against "
      + "the ORIGINAL file content, not against the result of earlier edits, and must match exactly once: 0 matches and "
      + "2+ matches are both error results that name the edit and say what to do next (re-read the file / add context so "
      + "the match is unique). Matched ranges must not overlap. BOM and CRLF are preserved: a uniformly CRLF file is "
      + "matched in LF space and written back as CRLF, a BOM is kept, and mixed line endings are matched verbatim. "
      + "A denied write (allowWrite false) and every other failure are returned as an error result, never thrown. "
      + "The result is a short unified diff with 3 context lines plus the first changed line, so the change can be "
      + "verified without re-reading the file; the diff is capped and says so when it is capped.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              oldText: { type: "string", description: "Exact span of the ORIGINAL file to replace; must occur exactly once." },
              newText: { type: "string", description: "Replacement text; an empty string deletes the matched span." },
            },
            required: ["oldText", "newText"],
            additionalProperties: false,
          },
          description: "Ordered replacement list. Also accepted: a single {oldText, newText} object, or this array as a JSON string.",
        },
      },
      required: ["path", "edits"],
      additionalProperties: false,
    },
  },
  {
    name: "writeFile",
    description: "Write UTF-8 text to any path.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
];

// ---------------------------------------------------------------------------
// 工厂
// ---------------------------------------------------------------------------

function assertPredicate(predicate, label) {
  if (typeof predicate !== "function") {
    throw new TypeError(`${label} must be a function`);
  }
  return predicate;
}

/**
 * 工具 schema 的 JSON Schema 节点。字段就是 `FILE_TOOL_DEFINITIONS` 里实际出现过的那些：
 * `type` / `description` / `properties` / `required` / `additionalProperties` / `items` / `enum`
 * （`edit` 的 `edits` 用到嵌套 `items`，所以本节点递归一层）。
 *
 * @typedef {object} FileToolJsonSchemaNode
 * @property {string} type
 * @property {string} [description]
 * @property {Record<string, FileToolJsonSchemaNode>} [properties]
 * @property {string[]} [required]
 * @property {boolean} [additionalProperties]
 * @property {FileToolJsonSchemaNode} [items]
 * @property {string[]} [enum]
 */

/**
 * `FILE_TOOL_DEFINITIONS` 的元素形状，也是 `createFileTools().definitions` 的元素形状：
 * 每一条**恰好**三个字段 `name` / `description` / `inputSchema`（入参 schema 的键是 `inputSchema`
 * 而不是 `parameters`，与 `src/messages/canonical.js` 的 `ToolSchema` 同口径）。
 * `runToolLoop({ tools })` 把元素声明成 `object[]`，本形状是它的子类型，直接传即可。
 *
 * @typedef {object} FileToolDefinition
 * @property {string} name 工具名：schema 与执行器唯一的对应键
 * @property {string} description 给模型看的工具说明
 * @property {FileToolJsonSchemaNode} inputSchema 入参 JSON Schema
 */

/**
 * `runToolLoop` 交给 `executeTool` 的结构化入参，形状以引擎调用点为准
 * （`src/loop/run-snapshot-executor.js` 里 `executeTool(structuredOptions)` 传的那五个键）。
 * 除 `name`（选执行器）外都写成可选：引擎每次五个全给，但 CLI 与宿主给子集也是合法调用。
 * 必须能被 `{id:string, name:string, input:object, context:object, signal:AbortSignal}`
 * 反向塞进来 —— 那是 `src/loop/orchestrator.js` 里 `executeTool` 参数的声明。
 *
 * @typedef {object} FileToolExecution
 * @property {string} name 工具名
 * @property {string} [id] 本次工具调用的 id（实现并入 `context.toolUseId`）
 * @property {object} [input] 模型给的入参对象，逐工具校验在实现里
 * @property {object} [context] 引擎注入的上下文（含 `round` 等）
 * @property {AbortSignal} [signal] 顶层中止信号（实现并入 `context.signal`，否则遍历拿不到）
 */

/**
 * `executeTool` 的结果，与 `runToolLoop` 的 `executeTool` 返回声明逐字对齐：纯字符串、带
 * `content` 的对象、或 `Error`，引擎侧 `normalizeExecutionResult` 三种都吃。
 *
 * @typedef {string|Error|{content:string, metadata?:object, success?:boolean}} FileToolExecutionResult
 */

/**
 * 执行器层的原始结果 = 上面的契约再加一个 `number`：`writeFile` 交出的是写入字节数，
 * `searchText`/`rg`/`grep` 在 `emit_metadata` 下交出 `{ content, metadata }`。`number` 只在
 * `executors` 这一层如实存在 —— `executeTool` 的结构化签名取 `runToolLoop` 的契约口径
 * （字节数走这条路时由引擎渲染成文本），要拿字节数请读 `executors` 的返回值。
 *
 * @typedef {FileToolExecutionResult|number} FileToolExecutorResult
 */

/**
 * `executeTool` 的对外形状：交叉类型即 TS 重载。**结构化形态在前** —— 它是 `runToolLoop` 的
 * `executeTool` 契约，也是宿主把 `./tools` 与主入口配对的唯一面；位置形态是 CLI 的历史形态
 * （`bin/tools.js`、`bin/cli.js`、`bin/repl.js` 都按 `executeTool(name, input, context)` 调）。
 *
 * @typedef {(options:FileToolExecution) => Promise<FileToolExecutionResult>} FileToolExecuteToolStructured
 * @typedef {(name:string, input?:object, context?:object) => Promise<FileToolExecutorResult>} FileToolExecuteToolPositional
 * @typedef {FileToolExecuteToolStructured & FileToolExecuteToolPositional} FileToolExecuteTool
 */

/**
 * `executors` 的**实际**形状：`createFileTools()` 交出来的不是执行器 map（那份是私有的），
 * 而是一个调用入口 `(name, input, context) => …`；未知工具名抛错。
 *
 * @typedef {(name:string, input?:object, context?:object) => Promise<FileToolExecutorResult>} FileToolExecutors
 */

/**
 * 实现体的形状（两个形态共用同一份代码，所以实现比对外形状宽）：`firstArg` 可以是结构化对象，也可以是工具名。
 *
 * @typedef {(firstArg:FileToolExecution|string, positionalInput?:object, positionalContext?:object) => Promise<FileToolExecutorResult>} FileToolExecuteToolImpl
 */

/**
 * 创建文件工具集（规范实现，root 与 `erix-agent/tools` 双导出）。
 *
 * @param {object} [options]
 * @param {string} [options.cwd] 相对路径的解析根（默认进程 cwd；测试与宿主必须显式注入）
 * @param {(absolutePath: string) => boolean} [options.allowRead]  读边界谓词，默认恒 true；库以**绝对路径**逐条调用
 * @param {(absolutePath: string) => boolean} [options.allowWrite] 写边界谓词，默认恒 true
 * @param {"legacy" | "unified"} [options.paramErrorMode] 参数错误通道（issue #375）：
 *   `"legacy"`（默认）= 四条旧通道逐字不变；`"unified"` = 改由 `paramError` 统一出口出词。
 *   两种模式**只换文案、不换控制流**（归一的仍归一、抛的仍抛），旧通道将在下一个 major 退役。
 * @returns {{ definitions: FileToolDefinition[], executeTool: FileToolExecuteTool, executors: FileToolExecutors }}
 */
export function createFileTools({
  cwd = process.cwd(),
  allowRead = () => true,
  allowWrite = () => true,
  paramErrorMode = "legacy",
} = {}) {
  const root = path.resolve(cwd);
  // 静默回落 = 又一种「参数不对却不报」的通道（#375 的病根），所以构造期 fail-loud。
  if (paramErrorMode !== "legacy" && paramErrorMode !== "unified") {
    throw new TypeError(`createFileTools 的 paramErrorMode 只接受 "legacy"（默认）或 "unified"（issue #375），收到 ${JSON.stringify(paramErrorMode)}`);
  }
  const unifiedParamErrors = paramErrorMode === "unified";
  const canRead = assertPredicate(allowRead, "allowRead");
  const canWrite = assertPredicate(allowWrite, "allowWrite");

  const displayName = (target) => {
    const relative = path.relative(root, target);
    return (relative || path.basename(target)).split(path.sep).join("/");
  };
  const readDenied = (target) => `错误：读取被宿主边界拒绝：${truncateDisplayText(displayName(target), 200)}`;
  const writeDenied = (target) => `错误：写入被宿主边界拒绝：${truncateDisplayText(displayName(target), 200)}`;

  /**
   * 读侧路径的前置 stat（issue #358 + #234 尾巴）：errno 文案换成本模块的中文句式，且只出现
   * `displayName` 的相对路径（此前宿主绝对路径会被注进 transcript）。通道不变——**仍然抛**：
   * 引擎的 catch 才会把它记成 `is_error:true` 与一次失败，改成返回文本会让失败从账本上消失。
   * 未知 errno 原样上抛，不扩本模块自己的口径。
   */
  const normalizedReadStat = (target) => {
    const label = truncateDisplayText(displayName(target), 200);
    try {
      return statSync(target);
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new Error(`错误：路径不存在：${label}（相对路径按工具根目录解析；下一步：tree 传 "." 看根下有什么）`);
      }
      if (error?.code === "EACCES") {
        throw new Error(`错误：读不到 ${label}（权限不足 EACCES）`);
      }
      throw error;
    }
  };

  /**
   * 搜索根的**存在性**判定（issue #219）：`undefined` = 可以搜，字符串 = 错误结果文本。
   *
   * `collectFiles` 的 `visit` 对 `statSync` 失败一律 `return`（悬空 symlink、权限受限的**子**路径
   * 都该跳过——那是遍历现场，不是调用方给的目标）。但**调用方亲自给的 `path`** 不存在时静默落进
   * 「（无命中）」就是假阴性：`metadata.searchFiles=0` 只进 transcript、不上 wire，模型读到的只有
   * 「（无命中）」，会直接接受「代码里没有这个」的结论；抛错反而逼它改路径重试。
   *
   * 所以根不存在走与 jail 越界 / 无效正则**同一条通道**：返回错误结果文本（不抛）。
   * 与「路径存在但没有命中」严格分开：后者仍是「（无命中）」，这里只判存在性。
   */
  const searchRootError = (target) => {
    const label = truncateDisplayText(displayName(target), 200);
    try {
      statSync(target);
      return undefined;
    } catch (error) {
      const code = error?.code ?? error?.name ?? "读取失败";
      // ENOTDIR（把文件当目录用）对调用方来说与「不存在」是同一件事：路径写错了。
      return code === "ENOENT" || code === "ENOTDIR"
        ? `错误：路径不存在：${label}（相对路径按工具根目录解析；先用 tree 确认要搜的目录是否存在）`
        : `错误：读不到 ${label}（${code}）：先用 tree 确认这个路径可读`;
    }
  };

  /** 无 signal 时零让出（非中止路径行为与开销不变）；有 signal 时每 32 个条目让出 + 查中止。 */
  const createCheckpoint = (signal) => {
    if (!signal) return async () => {};
    let processed = 0;
    return async () => {
      processed += 1;
      if (processed % ABORT_CHECKPOINT_EVERY !== 0) return;
      await new Promise((resolve) => setImmediate(resolve));
      throwIfAborted(signal);
    };
  };

  /**
   * rg/grep 共用的文件遍历：vendor/隐藏目录跳过 + 逐条 allowRead + 让出 checkpoint。
   * `onFile` 自行判定命中并回报排除账；`isDone()` 为真即早停。
   */
  const collectFiles = async (startPath, {
    signal,
    includeVendor,
    includeHidden,
    account,
    isDone,
    onFile,
  }) => {
    const checkpoint = createCheckpoint(signal);
    if (signal) throwIfAborted(signal);
    const visitedDirectories = new Set();

    const visit = async (currentPath) => {
      if (isDone()) return;
      let stat;
      try {
        stat = statSync(currentPath);
      } catch {
        return; // 悬空 symlink / 权限受限：跳过
      }
      if (stat.isFile()) {
        await onFile(currentPath, stat);
        return;
      }
      if (!stat.isDirectory() || visitedDirectories.has(currentPath)) return;
      visitedDirectories.add(currentPath);

      let entries;
      try {
        entries = readdirSync(currentPath, { withFileTypes: true })
          .sort((left, right) => left.name.localeCompare(right.name));
      } catch {
        return; // 目录不可读时跳过
      }
      for (const entry of entries) {
        if (isDone()) return;
        if (entry.isSymbolicLink()) continue; // 跳过 symlink，避免跟随到特殊文件/死链
        const entryPath = path.join(currentPath, entry.name);
        const skipped = directorySkipReason(entry, { includeVendor, includeHidden });
        if (skipped !== undefined) {
          recordDirectorySkip(account, skipped, entry.name);
          continue;
        }
        if (!canRead(entryPath)) {
          account.deniedPaths += 1;
          continue;
        }
        await checkpoint();
        await visit(entryPath);
      }
    };

    await visit(startPath);
  };

  const readFile = async (input) => {
    const { path: filePath, offset = 0, limit = 200 } = input ?? {};
    // 参数校正只报告不改语义（issue #358 同族）：offset/limit 被静默归一时模型无从得知。
    const startReport = normalizeIntegerWithReport(offset, 0, "offset");
    const countReport = normalizeIntegerWithReport(limit, 200, "limit");
    const start = startReport.value;
    const count = countReport.value;
    const maxBytesRequested = input?.max_bytes ?? process.env.ERIX_FILE_READ_MAX_BYTES;
    const maxBytes = parseIntEnv(
      maxBytesRequested,
      FILE_READ_MAX_BYTES_DEFAULT,
      { min: FILE_READ_MAX_BYTES_MIN, max: FILE_READ_MAX_BYTES_CEILING },
    );
    // `max_bytes` 越界/非整数时 parseIntEnv 静默回默认值；没撞上字节上限就完全看不见 ⇒ 报一句。
    const maxBytesNote = (() => {
      if (maxBytesRequested === undefined || maxBytesRequested === null || maxBytesRequested === "") return null;
      const requested = Number(maxBytesRequested);
      if (!Number.isFinite(requested) || Math.trunc(requested) !== requested) {
        return `max_bytes=${JSON.stringify(maxBytesRequested)} 不是可用整数，已按 ${maxBytes} 处理`;
      }
      if (requested !== maxBytes) {
        return `max_bytes=${requested} 超出允许区间，已钳到 ${maxBytes}`;
      }
      return null;
    })();
    // issue #375：这条归一事实的接线口（`value:` 断掉 ⇒ 新出口的 received 格与旧通道对不上）。
    const maxBytesFacts = maxBytesNote === null ? null : paramErrorFacts({
      tool: "readFile",
      field: "max_bytes",
      expected: "整数",
      value: maxBytesRequested,
      detail: maxBytesNote,
      next: "重传 readFile 并传整数 max_bytes",
    });
    // issue #867 里程碑 2：可选的 **token** 上限。不传 = 不设上限（行为与里程碑 1 逐字相同）。
    // 静默回落是 #358 / #375 反复咬的那条病根（参数被改了而模型看不见），所以无效值 / 低于下限
    // 都走**现有**的参数校正通道报一句，不新开通道。
    const maxTokensRequested = input?.max_estimated_tokens;
    const maxTokensAbsent = maxTokensRequested === undefined || maxTokensRequested === null || maxTokensRequested === "";
    const maxTokensNumber = maxTokensAbsent ? Number.NaN : Number(maxTokensRequested);
    const maxTokensNote = (() => {
      if (maxTokensAbsent) return null;
      if (!Number.isFinite(maxTokensNumber) || Math.trunc(maxTokensNumber) !== maxTokensNumber) {
        return `max_estimated_tokens=${JSON.stringify(maxTokensRequested)} 不是可用整数，已忽略（不设 token 上限）`;
      }
      if (maxTokensNumber < FILE_READ_MAX_TOKENS_MIN) {
        return `max_estimated_tokens=${maxTokensNumber} 小于下限，已按 ${FILE_READ_MAX_TOKENS_MIN} 处理`;
      }
      return null;
    })();
    const maxTokens = (() => {
      if (maxTokensAbsent) return undefined;
      if (!Number.isFinite(maxTokensNumber) || Math.trunc(maxTokensNumber) !== maxTokensNumber) return undefined;
      return Math.max(FILE_READ_MAX_TOKENS_MIN, maxTokensNumber);
    })();
    const maxTokensFacts = maxTokensNote === null ? null : paramErrorFacts({
      tool: "readFile",
      field: "max_estimated_tokens",
      expected: "整数",
      value: maxTokensRequested,
      detail: maxTokensNote,
      next: "重传 readFile 并传整数 max_estimated_tokens",
    });
    const target = resolveToolPath(root, filePath);
    if (!canRead(target)) return readDenied(target);

    const targetStat = normalizedReadStat(target);
    if (targetStat.isDirectory()) {
      // 目录不是文件：调用方给错了东西，与 `edit` 同类输入同口径 ⇒ 返回文本（不抛）。
      return paramFailure(unifiedParamErrors, {
        tool: "readFile",
        field: "path",
        expected: "文件路径（要看目录用 tree）",
        value: filePath,
        received: "目录",
        preview: truncateDisplayText(displayName(target), 200),
        detail: "readFile 只读文件",
        next: `tree 传 path="${displayName(target)}"`,
      }, `错误：路径是目录：${truncateDisplayText(displayName(target), 200)}（readFile 只读文件；要看目录用 tree）`);
    }

    const window = readLineWindow(target, { start, count, maxBytes });
    // issue #867 里程碑 2：字节路径跑完之后，再按 token 预算后置裁一遍（两道闸取更小者）。
    const trimmed = trimSelectedToTokenBudget(window.selected, maxTokens);
    const view = trimmed.dropped > 0 ? { ...window, selected: trimmed.selected } : window;
    const parts = [...view.selected];
    parts.push(...fileReadMarkers(view, {
      start,
      count,
      maxBytes,
      displayPath: displayName(target),
      parameterNotes: [startReport.note, countReport.note, maxBytesNote, maxTokensNote].filter(Boolean),
      parameterFacts: [startReport.facts, countReport.facts, maxBytesFacts, maxTokensFacts].filter(Boolean),
      unifiedParamErrors,
      tokenCap: maxTokens === undefined ? undefined : { maxTokens, dropped: trimmed.dropped },
    }));
    // issue #867：最后一行挂一个**估值** token 数（口径与自指的理由见 `readTokenEstimateLine`）。
    // 除这一行外输出一字不动：行内容、行号、marker 文本与顺序全部原样（由固定夹具逐字节钉着）。
    // 空正文不插前置空行（「空文件」本来返回空串，别另造一行空白）。
    const body = parts.join("\n");
    const estimate = readTokenEstimateLine(body);
    return body === "" ? estimate : `${body}\n${estimate}`;
  };
  /**
   * 搜索的**唯一**实现体（issue #195 R1）：`searchText` 与它的两个薄别名 `rg`/`grep` 共跑这一份代码。
   *
   * 「别名等价」不是靠两处代码写得很像，而是靠**同一段代码**：命中行的取值、行宽截断、跳过账、
   * 无命中口径、截断 marker 全部在这里产出一次，两种 `format` 只是同一个 `hits` 数组的两种排版。
   *
   * @param {object} options
   * @param {RegExp} options.expression      已编译的模式（字面量还是正则由**调用方**定，这里不猜）
   * @param {string} [options.namePattern]   仅匹配文件名的 `*` 通配（不跨 `/`）
   * @param {"flat"|"grouped"} options.format flat = `文件:行号:正文`（rg 口径）/ grouped = 按文件分组（grep 口径）
   * @param {number} [options.offset]        跳过前 N 条命中（只有 `searchText` 会传；别名固定 0 → 行为逐字不变）
   * @param {boolean} [options.emitMetadata] 真则返回 `{content, metadata}`（引擎支持该形状，
   *   见 src/loop/run-snapshot-executor.js:83-121），假则返回历史形状的纯字符串
   * @param {boolean} [options.alias]  调用方是薄别名（`rg`/`grep`）：它们**不接受** `offset`，
   *   但截断 marker 仍要给本次的真值，只有措辞不同（#196 追加轮 R5）
   */
  const runSearch = async ({
    expression,
    searchPath = ".",
    namePattern,
    resultLimit,
    offset = 0,
    includeVendor,
    includeHidden,
    format,
    emitMetadata,
    alias = false,
  }, context) => {
    const resolvedSearchPath = resolveToolPath(root, searchPath);
    if (!canRead(resolvedSearchPath)) return readDenied(resolvedSearchPath);
    // 根不存在 ≠ 无命中（issue #219）：这条判定必须在遍历之前，且必须在边界判定之后
    // （越界路径不告诉调用方它到底存不存在）。
    const rootError = searchRootError(resolvedSearchPath);
    if (rootError !== undefined) return rootError;
    const nameExpression = compileNamePattern(namePattern);
    const account = createSkipAccount();
    const hits = [];
    const grouped = new Map();
    let matched = 0;

    const searchFile = (filePath, stat) => {
      if (stat.size > MAX_FILE_BYTES) {
        account.largeFiles += 1;
        return;
      }
      if (nameExpression !== undefined && !nameExpression.test(path.basename(filePath))) return;
      let bytes;
      try {
        bytes = readFileSync(filePath);
      } catch {
        return;
      }
      if (bytes.includes(0)) {
        account.binaryFiles += 1;
        return;
      }
      const lines = splitLines(bytes.toString("utf8"));
      for (let index = 0; index < lines.length; index += 1) {
        expression.lastIndex = 0;
        if (!expression.test(lines[index])) continue;
        matched += 1;
        // offset 只跳过**已命中的行**（不是字节、不是行号）；别名恒 0，故行为与历史逐字一致。
        if (matched <= offset) continue;
        // 行宽上限全库只有一个常量：同一个库里几个搜索工具对同一个超长行必须给出同样长的命中行。
        const hit = { file: filePath, line: index + 1, text: truncateDisplayText(lines[index], GREP_LINE_LIMIT) };
        hits.push(hit);
        const bucket = grouped.get(filePath);
        if (bucket === undefined) grouped.set(filePath, [hit]);
        else bucket.push(hit);
        // 触顶立即停遍历（#184 之后 `rg`/`grep` 的既有口径，逐字保持）。
        if (hits.length >= resultLimit) return;
      }
    };

    await collectFiles(resolvedSearchPath, {
      signal: context?.signal,
      includeVendor,
      includeHidden,
      account,
      isDone: () => hits.length >= resultLimit,
      onFile: (filePath, stat) => { searchFile(filePath, stat); },
    });

    const note = skipAccountMarker(account, { includeVendor, includeHidden });
    // 截断判据与历史逐字同口径：命中数 == 上限即报截断（#184 之后 rg 用 `results.length >= limit`、
    // grep 用 `truncated || total >= limit`，两者等价，本轮不改语义）。
    //
    // issue #208（收缩后的内核）：截断相关的**真值只算一次**。marker 文本（模型侧唯一通道）与
    // `metadata`（进 transcript、不上 wire）从前各写了一遍 `offset + hits.length`——两处表达式
    // 各自演化就会静默漂开（文案说 offset=3、账目说 4，模型与宿主各拿一个数）。现在两边都只读这
    // 一份 `truncation`，`test/contract/file-tools.js` 另有一条断言逐字段对账。
    // ⚠ 本切片**不**引入结构化结果模型，也**不**给 `readFile` 补 metadata：`readFile` 仍返回
    // 字符串（改返回类型是 breaking，见 `return parts.join("\n")`）。
    const truncation = {
      truncated: hits.length >= resultLimit,
      hits: hits.length,
      limit: resultLimit,
      nextOffset: offset + hits.length,
    };
    const metadata = {
      // 结构化账目：**进 transcript、不上 wire**（模型侧唯一的通道仍是 marker 文本）。
      searchHits: truncation.hits,
      searchMatchedLines: matched,
      searchFiles: grouped.size,
      searchLimit: truncation.limit,
      searchOffset: offset,
      searchTruncated: truncation.truncated,
      ...(truncation.truncated ? { searchNextOffset: truncation.nextOffset } : {}),
      searchSkipped: {
        vendorDirectories: account.vendorDirectories,
        hiddenDirectories: account.hiddenDirectories,
        largeFiles: account.largeFiles,
        binaryFiles: account.binaryFiles,
        deniedPaths: account.deniedPaths,
      },
    };
    const wrap = (content) => (emitMetadata ? { content, metadata } : content);
    const truncationMarker = toolMarker("searchTruncated", {
      limit: truncation.limit,
      // issue #195（主 agent 验收补漏）：CLI 提示词向模型承诺「截断时给出续读 offset」，那这条承诺
      // 必须落在**模型可见**的 marker 上——`metadata` 进 transcript 但不上 wire，首查被截时模型
      // 看不见 offset 只能猜个数。
      // 追加轮 R5：这个数**三个入口都给**。区别只在措辞：规范入口说「传 offset=N 继续」（它吃这个
      // 参数），别名说「改用 searchText 传 offset=N 继续（本别名不接受 offset）」（#188 的别名口径是
      // 不改**入参形状**与命中行正文，不是把真值藏掉）。
      // issue #208：与 `metadata.searchNextOffset` 同源（都读上面那份 `truncation.nextOffset`）。
      nextOffset: truncation.nextOffset,
      alias,
    });

    if (hits.length === 0) {
      // 无命中统一口径（`rg` 曾返回空串，模型无法区分「没搜到」与「搜了但被静音」）
      return wrap(noMatchResult(note));
    }
    if (format === "grouped") {
      const sections = [];
      for (const [filePath, fileHits] of grouped) {
        sections.push([displayName(filePath), ...fileHits.map((hit) => `${hit.line}: ${hit.text}`)].join("\n"));
      }
      if (truncation.truncated) sections.push(truncationMarker);
      if (note !== undefined) sections.push(note);
      return wrap(sections.join("\n\n"));
    }
    const lines = hits.map((hit) => `${displayName(hit.file)}:${hit.line}:${hit.text}`);
    if (truncation.truncated) lines.push(truncationMarker);
    if (note !== undefined) lines.push(note);
    return wrap(lines.join("\n"));
  };

  /**
   * 别名结果尾部挂一行弃用提示（issue #188：Stable 面本轮只加告警、不删）。
   *
   * `values` 是**本次调用**的迁移事实（`mode` 由入参映射而来，`nameFilter` 表示这次真的用了名称
   * 过滤），文案在 `toolMarker("deprecated")` 里生成——调用方不许自己拼字面量（issue #221）。
   *
   * @param {string|{content:string}} result
   * @param {"rg"|"grep"} name
   * @param {{mode:"literal"|"regex", nameFilter?:boolean}} values
   */
  const withDeprecation = (result, name, values) => appendResultLine(result, toolMarker("deprecated", { name, ...values }));

  /** 结果尾部挂一行（字符串与 `{content, metadata}` 两种形态共用；issue #375 新出口也走它）。 */
  const appendResultLine = (result, line) => (
    typeof result === "string"
      ? `${result}\n${line}`
      : { ...result, content: `${result.content}\n${line}` }
  );

  /**
   * 单一搜索入口（issue #195）：名字**不借**任何 CLI 命令的先验，所以 `mode` 必填且无默认。
   * 返回 `{ content, metadata }`——跳过账/截断/next_offset 同时有结构化字段（进 transcript、
   * **不上 wire**，模型侧读的仍是 marker 文本）。
   */
  const searchText = async (input, context) => {
    const { pattern, mode, path: searchPath = ".", name_pattern: namePattern } = input ?? {};
    // `glob` 不接受、也不默默忽略：静默吞掉一个「看着能用」的参数，就是本轮要修的那个谎本身。
    if (input !== null && typeof input === "object" && Object.hasOwn(input, "glob")) {
      return "错误：searchText 不认识参数 glob：本实现的名称过滤只匹配文件名、不跨 `/`，请改传 name_pattern（且只支持简单 * 通配，不是完整 glob）";
    }
    if (!SEARCH_MODES.has(mode)) return searchModeError(mode);
    if (typeof pattern !== "string" || pattern === "") {
      return paramFailure(unifiedParamErrors, {
        tool: "searchText",
        field: "pattern",
        expected: "非空字符串",
        value: pattern,
        detail: "空正则会匹配每一行，所以空串不当模式",
        next: "searchText 传 pattern=\"…\" 与 mode=\"literal\" 或 \"regex\"",
      }, "错误：searchText 的 pattern 必须是非空字符串");
    }
    const compiled = compileSearchPattern(pattern, { literal: mode === "literal" });
    if (compiled.error !== undefined) return compiled.error;
    return runSearch({
      expression: compiled.expression,
      searchPath,
      namePattern,
      resultLimit: searchResultLimit(input, 50),
      offset: normalizeNonNegativeInteger(input?.offset, 0),
      includeVendor: normalizeFlag(input?.include_vendor),
      includeHidden: normalizeFlag(input?.include_hidden),
      format: "flat",
      emitMetadata: true,
    }, context);
  };

  /** `rg` 薄别名（issue #195 R3）：mode 由 `is_regex` 映射，输出形状逐字不变，尾部挂弃用行。 */
  const rg = async (input, context) => {
    const { pattern, path: searchPath = "." } = input ?? {};
    // 别名默认与真实命令一致：ripgrep 默认就是**正则**（字面量要 `--fixed-strings`），
    // 本库的 grep 默认同样是正则——两个搜索工具默认相反才是反常（issue #184 追加轮 A）。
    // 同一个映射既决定**编译口径**也决定**迁移提示里的 mode**（issue #221：提示照抄就能等价迁移）。
    const mode = aliasSearchMode(input);
    // issue #375 通道①（静默强转）：旧通道把 `pattern: 1` 当 `"1"` 搜、一个字都不报。
    // 本票不改语义（仍然强转），只在 `unified` 模式下把这条事实交给统一出口。
    const patternFacts = typeof pattern === "string" && pattern !== ""
      ? null
      : paramErrorFacts({
        tool: "rg",
        field: "pattern",
        expected: "非空字符串",
        value: pattern,
        detail: `已按 ${JSON.stringify(truncateDisplayText(String(pattern), 40))} 处理`,
        next: "rg 传 pattern=\"…\"",
      });
    const compiled = compileSearchPattern(pattern, { literal: mode === "literal" });
    if (compiled.error !== undefined) return compiled.error;
    const result = await runSearch({
      expression: compiled.expression,
      searchPath,
      resultLimit: searchResultLimit(input, 50),
      includeVendor: normalizeFlag(input?.include_vendor),
      includeHidden: normalizeFlag(input?.include_hidden),
      format: "flat",
      alias: true,
    }, context);
    const reported = unifiedParamErrors && patternFacts !== null
      ? appendResultLine(result, renderParamError(patternFacts))
      : result;
    return withDeprecation(reported, "rg", { mode });
  };

  /** `grep` 薄别名（issue #195 R3）：继续吃 `glob`（语义 = name_pattern），分组形状逐字不变。 */
  const grep = async (input, context) => {
    const {
      pattern,
      path: searchPath = ".",
      glob,
      is_regex = true,
    } = input ?? {};
    if (typeof pattern !== "string" || pattern === "") {
      // issue #375 通道④（裸 TypeError）：抛的**仍然抛**（失败计数不变），只有 `unified` 换文案。
      throw new TypeError(paramFailure(unifiedParamErrors, {
        tool: "grep",
        field: "pattern",
        expected: "非空字符串",
        value: pattern,
        next: "grep 传 pattern=\"…\"（空串不当模式）",
      }, "grep pattern must be a non-empty string"));
    }
    const compiled = compileSearchPattern(pattern, { literal: is_regex === false });
    if (compiled.error !== undefined) return compiled.error;
    const result = await runSearch({
      expression: compiled.expression,
      searchPath,
      namePattern: glob,
      resultLimit: searchResultLimit(input, 50),
      includeVendor: normalizeFlag(input?.include_vendor),
      includeHidden: normalizeFlag(input?.include_hidden),
      format: "grouped",
      alias: true,
    }, context);
    // issue #221：`grep` 的实际语义仍是**默认正则**（`is_regex = true`，与 `grep -E` 一致）、
    // `is_regex=false` 才是字面量（`grep -F`），所以提示里的 mode 跟着这个真值走；`name_pattern`
    // 只在本次真的传了 `glob` 时才点名（没传就没有要迁移的名称过滤）。
    return withDeprecation(result, "grep", {
      mode: is_regex === false ? "literal" : "regex",
      nameFilter: typeof glob === "string" && glob !== "",
    });
  };

  const tree = async (input, context) => {
    const { path: treePath = ".", depth = 3 } = input ?? {};
    const includeVendor = normalizeFlag(input?.include_vendor);
    const includeHidden = normalizeFlag(input?.include_hidden);
    const resolvedTreePath = resolveToolPath(root, treePath);
    if (!canRead(resolvedTreePath)) return readDenied(resolvedTreePath);
    const signal = context?.signal;
    if (signal) throwIfAborted(signal);
    const checkpoint = createCheckpoint(signal);
    const maxDepth = normalizeNonNegativeInteger(depth, 3);
    const rootStat = normalizedReadStat(resolvedTreePath);
    // 根标签只看**解析后的目标是否等于工作目录根**，与入参写法无关（issue #215）：
    // 此前只有字面 `path === "."` 走 `./` 分支，`"./"`、`sub/..`、绝对根路径全部掉进
    // basename，于是模型看到首行 `wd/`、以为根下有个叫 `wd` 的子目录，回放 `tree {path:"wd/"}`
    // 必然 ENOENT（白烧一轮）。`./` 是唯一可回放的根标签。
    // 首行只看**解析后的目标**（#215 + #358）：根 → `.`（唯一可回放的根标签）；非根 → `displayName`
    // 的相对路径。此前非根给 basename：同名不同父目录分不开（`<父>/sub` 与 `other/sub` 都是 `sub/`），
    // 绝对路径入参还直接丢父链——能不能回放全看运气。相对路径才是能直接抄回 `path` 的那一个。
    const rootLabel = resolvedTreePath === root ? "." : displayName(resolvedTreePath);
    const lines = [rootLabel + (rootStat.isDirectory() ? "/" : "")];
    const account = createSkipAccount();
    const visitedDirectories = new Set();
    let listed = 1;
    let notListed = 0;      // 条目上限之后被吞掉的同级条目
    let frontierDirectories = 0; // depth 到顶而未展开的目录
    let capped = false;

    const visit = async (currentPath, currentDepth) => {
      if (currentDepth >= maxDepth) {
        frontierDirectories += 1;
        return;
      }
      let stat;
      try {
        stat = statSync(currentPath);
      } catch {
        return;
      }
      if (!stat.isDirectory()) return;
      if (visitedDirectories.has(currentPath)) return;
      visitedDirectories.add(currentPath);

      let children;
      try {
        children = readdirSync(currentPath, { withFileTypes: true })
          .sort((left, right) => left.name.localeCompare(right.name));
      } catch {
        return;
      }
      for (let index = 0; index < children.length; index += 1) {
        if (listed >= MAX_TREE_ENTRIES) {
          capped = true;
          notListed += children.length - index;
          return;
        }
        const child = children[index];
        const childPath = path.join(currentPath, child.name);
        const skipped = directorySkipReason(child, { includeVendor, includeHidden });
        if (skipped !== undefined) {
          recordDirectorySkip(account, skipped, child.name);
          continue;
        }
        if (!canRead(childPath)) {
          account.deniedPaths += 1;
          continue;
        }
        await checkpoint();
        let childStat;
        try {
          childStat = statSync(childPath);
        } catch {
          continue; // 无法 stat 的条目（悬空 symlink 等）跳过
        }
        lines.push(`${"  ".repeat(currentDepth + 1)}${child.name}${childStat.isDirectory() ? "/" : ""}`);
        listed += 1;
        if (childStat.isDirectory()) await visit(childPath, currentDepth + 1);
      }
    };

    if (rootStat.isDirectory()) await visit(resolvedTreePath, 0);

    const markers = [];
    if (capped) {
      markers.push(toolMarker("treeEntryCap", { remaining: notListed }));
    }
    if (frontierDirectories > 0) {
      markers.push(toolMarker("treeDepthCap", { remaining: frontierDirectories, depth: maxDepth }));
    }
    const note = skipAccountMarker(account, { includeVendor, includeHidden });
    if (note !== undefined) markers.push(note);
    if (markers.length > 0) lines.push(...markers);
    return lines.join("\n");
  };

  /**
   * `edit`：定点编辑（exact-match 多点替换，issue #191）。
   *
   * 存在理由：工具面此前只有 `writeFile{path, content}`，改 3 行也得重打整份文件——
   * `src/loop/orchestrator.js`（3277 行）≈ 33k 输出 token，还容易被自己的输出预算切断
   * （`continuation_exhausted` 是本库一等的终止原因）。本工具把「改一小段」的成本从整文件
   * 降到 diff 量级，并同口径把写边界、错误形状、可中止口径与 `writeFile` 对齐。
   *
   * 口径（写进契约中英两节，不要只信注释）：
   *   * 所有 `oldText` 都对**原始**内容匹配（不是逐条累加后的中间状态）——所以下一条的
   *     匹配位置不受上一条改写影响，“先插后删”这类写法不会隐式靠顺序碰运气；
   *   * 每条必须**命中且仅命中 1 次**（0 次与 >1 次都是错误结果），且各条命中区间**不得重叠**；
   *   * **只做精确匹配**：模糊兜底（NFKC 归一、弯引号折叠、行尾空白容忍）**本轮不做**。
   *     理由：那是 pi 在真实 transcript 里踩坑之后加的补丁，本库现在**没有 transcript 证据**
   *     说明模型会写出 NFKC 不等的 oldText；而模糊兜底本身会把「没命中」这唯一可自证的
   *     信号换成「静默改到了另一个位置」——#184/#195 整轮在修的正是这类猜。错一个字符就
   *     报错、并在错误里告诉模型下一步，比猜一个位置便宜得多（与 #195 R4「没证据就别扩面」同口径）；
   *   * BOM 与行尾保留：匹配前剥 BOM、把 CRLF 归一为 LF；写回时按**原文件的行尾风格**还原。
   *     归一只在写回时统一还原（不做“逐行保留”），所以混合行尾文件会被归一到主导行尾——
   *     这一点写进了契约与工具描述，不当隐藏行为；
   *   * 错误一律是**返回错误结果**（`错误：…` 文本）而不是 throw，跟 `writeFile`/`searchText` 一致；
   *   * 返回短 unified diff + 首个变更行，让模型不必回读就能自证（diff 有行预算，截断带 marker）。
   *
   * @param {{path: string, edits: Array<{oldText: string, newText: string}> | object | string}} input
   */
  const edit = async (input) => {
    const filePath = input?.path;
    if (typeof filePath !== "string" || filePath.trim() === "") {
      return paramFailure(unifiedParamErrors, {
        tool: "edit",
        field: "path",
        expected: "非空字符串（已存在的文件路径，相对路径按工具根目录解析）",
        value: filePath,
        next: "edit 传 path=\"…\"",
      }, `错误：edit 的 path 必须是非空字符串（收到 ${describeInputShape(filePath)}）：给一个已存在的文件路径（相对路径按工具根目录解析）`);
    }
    const target = resolveToolPath(root, filePath);
    // 写边界：与 `writeFile` 逐字一致的谓词与错误结果（越界不报异常，不落盘）。
    if (!canWrite(target)) return writeDenied(target);
    const label = displayName(target);

    const parsed = parseEditOperations(input?.edits, { unified: unifiedParamErrors });
    if (typeof parsed === "string") return parsed;
    if (parsed.length === 0) {
      return "错误：edit 的 edits 是空数组（全部无变化）：至少给一条 {oldText, newText}；先 readFile 确认要改的那段原文"
        + "（整文件重写请改用 writeFile）";
    }
    if (parsed.length > EDIT_MAX_EDITS) {
      return `错误：edit 一次收了 ${parsed.length} 条，超过单次上限 ${EDIT_MAX_EDITS} 条：分几次调用（每次 ≤ ${EDIT_MAX_EDITS} 条），`
        + "或改动这么分散时先确认是不是直接用 writeFile 整写更便宜";
    }

    // 先 stat 再读：不先 stat 就要先把整个文件读进内存才发现它超限（几百 MB 的误用会直接 OOM，
    // 与 readFile 的有界读同一个防 OOM 口径）。
    let size = null;
    try {
      size = statSync(target).size;
    } catch (error) {
      const code = error?.code ?? error?.name ?? "读取失败";
      return `错误：edit 读不到 ${truncateDisplayText(label, 200)}（${code}）：`
        + "edit 只改已存在的文件，新建请用 writeFile；路径不确定时用 tree 或 searchText 先定位";
    }
    if (size > EDIT_MAX_FILE_BYTES) {
      return `错误：${truncateDisplayText(label, 200)} 是 ${size} 字节，超过 edit 的整文件载入上限 ${EDIT_MAX_FILE_BYTES} 字节：`
        + "edit 要对原文做整文件匹配，不适用这种体量；先用 readFile 分段确认内容，再评估是否用 writeFile 整写";
    }
    let raw;
    try {
      raw = readFileSync(target);
    } catch (error) {
      return `错误：edit 读不到 ${truncateDisplayText(label, 200)}（${error?.code ?? error?.name ?? "读取失败"}）：`
        + "edit 只改已存在的常规文件（目录不可编辑）；新建文件请用 writeFile";
    }
    if (raw.includes(0)) {
      return `错误：${truncateDisplayText(label, 200)} 含 NUL 字节（二进制文件）：edit 只做 UTF-8 文本的精确匹配`;
    }

    const decoded = raw.toString("utf8");
    const hadBom = decoded.charCodeAt(0) === 0xfeff;
    const body = hadBom ? decoded.slice(1) : decoded;
    // 行尾归一只为匹配服务；写回时按主导行尾还原（见上方口径注释）。
    const hadCrlf = body.includes("\r\n");
    const source = hadCrlf ? body.replaceAll("\r\n", "\n") : body;

    // 1) 逐条在**原文**上定位并定唯一性（全部验证完才写入，任何一条错都不落盘）。
    const located = [];
    for (const [position, operation] of parsed.entries()) {
      const ordinal = position + 1;
      const needle = hadCrlf ? operation.oldText.replaceAll("\r\n", "\n") : operation.oldText;
      if (needle === "") {
        return `错误：edit 第 ${ordinal} 条的 oldText 是空串：空串无法定位，请给出要替换的具体文本（删除就把它连行一起放进 oldText）`;
      }
      const hits = [];
      // 数完所有命中（不只「有没有第二处」）：错误文案要报出到底几处，模型才能决定是加上下文还是换目标。
      // 上限 EDIT_HIT_COUNT_CAP：到了这个量级肯先不是「差一点」的问题，不必在 4 MiB 里数完几百万次。
      for (let at = source.indexOf(needle); at !== -1; at = source.indexOf(needle, at + needle.length)) {
        hits.push(at);
        if (hits.length >= EDIT_HIT_COUNT_CAP) break;
      }
      if (hits.length === 0) {
        return `错误：edit 第 ${ordinal} 条没命中：${truncateDisplayText(label, 200)} 里没有逐字符相等的这段文本`
          + `（匹配是精确的，空白与缩进也算，且不做 NFKC/弯引号/行尾空白兜底）。`
          + `oldText 开头：${JSON.stringify(truncateDisplayText(operation.oldText, EDIT_OLDTEXT_PREVIEW_CHARS))}。`
          + `下一步：用 readFile 取回这段原文再逐字复制（注意行尾风格${hadCrlf ? "：本文件用 CRLF" : ""}）`;
      }
      if (hits.length > 1) {
        return `错误：edit 第 ${ordinal} 条命中了 ${hits.length}${hits.length >= EDIT_HIT_COUNT_CAP ? "+" : ""} 处（要求恰好 1 处）：`
          + `${truncateDisplayText(label, 200)} 里这段文本不唯一，前两处在第 ${lineAt(source, hits[0]) + 1}、${lineAt(source, hits[1]) + 1} 行。`
          + `oldText 开头：${JSON.stringify(truncateDisplayText(operation.oldText, EDIT_OLDTEXT_PREVIEW_CHARS))}。`
          + `下一步：加上下文（多带前后几行，或带上唯一的变量名/注释）使匹配唯一。`;
      }
      located.push({
        ordinal,
        start: hits[0],
        end: hits[0] + needle.length,
        newText: hadCrlf ? operation.newText.replaceAll("\r\n", "\n") : operation.newText,
      });
    }

    // 2) 重叠判定：按起点排序后相邻区间不得相交（对原文匹配，重叠就是两条在抢同一段文本）。
    const ordered = located.slice().sort((left, right) => left.start - right.start || left.ordinal - right.ordinal);
    for (let position = 1; position < ordered.length; position += 1) {
      const previous = ordered[position - 1];
      if (ordered[position].start < previous.end) {
        return `错误：edit 第 ${previous.ordinal} 条与第 ${ordered[position].ordinal} 条命中的文本重叠`
          + `（第 ${previous.ordinal} 条在第 ${lineAt(source, previous.start) + 1} 行附近，第 ${ordered[position].ordinal} 条从第 `
          + `${lineAt(source, ordered[position].start) + 1} 行开始）：多条 edit 必须各自覆盖不重叠的片段。`
          + `下一步：把这两条合并成一条，或缩窄其中一条的 oldText。`;
      }
    }

    // 3) 应用（按位置从前往后拼，待定位的位置始终是原文坐标），同时逐条记下新旧行区间。
    //    行号用递增计数得出（而不是每条重新 lineAt）：大文件里 lineAt 是 O(n)，每条重扫就是 O(n·条数)。
    let next = "";
    let cursor = 0;
    let oldLine = 0;
    let newLine = 0;
    const spans = [];
    for (const operation of ordered) {
      const before = source.slice(cursor, operation.start);
      const replacement = operation.newText;
      oldLine += countNewlines(before);
      newLine += countNewlines(before);
      const oldSpan = source.slice(operation.start, operation.end);
      const oldStartLine = oldLine;
      const newStartLine = newLine;
      next += before + replacement;
      spans.push({
        oldStartLine,
        oldEndLine: oldStartLine + countNewlines(oldSpan.slice(0, Math.max(0, oldSpan.length - 1))),
        newStartLine,
        // 空 newText（纯删除）占 0 行：用 newStartLine-1 表示「无新行」，让 diff 只出 `-` 行。
        newEndLine: replacement.length === 0 ? newStartLine - 1 : newStartLine + countNewlines(replacement.slice(0, replacement.length - 1)),
      });
      oldLine += countNewlines(oldSpan);
      newLine += countNewlines(replacement);
      cursor = operation.end;
    }
    next += source.slice(cursor);

    const noopCount = ordered.filter((operation) => operation.newText === source.slice(operation.start, operation.end)).length;
    if (next === source) {
      return `错误：未做任何修改：${truncateDisplayText(label, 200)} 未被写回——${noopCount > 0
        ? `${noopCount}/${ordered.length} 条 edit 的 newText 与命中的原文逐字相同`
        : "应用结果与原文件逐字相同"}。`
        + "下一步：若这段内容已是想要的结果，无需重写；否则用 readFile 确认当前内容后重新给 oldText/newText";
    }

    // 4) 写回：还原 BOM 与原文件的行尾风格（不做逐行保留，口径已写进描述与契约）。
    let rendered = next;
    if (hadCrlf) rendered = rendered.replaceAll("\n", "\r\n");
    if (hadBom) rendered = `\uFEFF${rendered}`;
    try {
      writeFileSync(target, rendered, "utf8");
    } catch (error) {
      return `错误：edit 写入 ${truncateDisplayText(label, 200)} 失败（${error?.code ?? error?.name ?? "写入失败"}）：`
        + "文件未被本次调用改动，确认路径可写后重试";
    }

    const firstChangedLine = spans[0].oldStartLine + 1;
    const notes = [
      `已编辑 ${truncateDisplayText(label, 200)}`,
      `替换 ${ordered.length - noopCount} 处`,
      noopCount > 0 ? `无变化 ${noopCount} 处` : null,
      `首个变更行 ${firstChangedLine}`,
      `写入 ${Buffer.byteLength(rendered, "utf8")} 字节`,
      hadBom ? "BOM 已保留" : null,
      hadCrlf ? "CRLF 行尾已保留" : null,
    ].filter(Boolean).join("，");
    return [notes, ...renderEditDiff(source, next, spans, label)].join("\n");
  };

  const writeFile = async (input) => {
    const { path: filePath, content } = input ?? {};
    if (typeof content !== "string") {
      // issue #375 通道④：**不顺手强转**（`String({})` 会把 `"[object Object]"` 静默落盘），
      // 也**仍然抛**（失败计数不变）；`unified` 只换文案。
      throw new TypeError(paramFailure(unifiedParamErrors, {
        tool: "writeFile",
        field: "content",
        expected: "字符串",
        value: content,
        detail: "不做 String() 强转（对象会被静默写成 \"[object Object]\"）",
        next: "writeFile 传 content=\"…\"",
      }, "writeFile content must be a string"));
    }
    const target = resolveToolPath(root, filePath);
    if (!canWrite(target)) return writeDenied(target);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
    return Buffer.byteLength(content, "utf8");
  };

  const executors = { readFile, searchText, rg, grep, tree, edit, writeFile };

  const runExecutor = async (name, input, context) => {
    const executor = executors[name];
    if (typeof executor !== "function") {
      throw new Error(`未知工具：${name}`);
    }
    return executor(normalizeToolInput(input), context);
  };
  // 结构化形态：兼容 runToolLoop / run-snapshot-executor 的
  // executeTool({id, name, input, context, signal})（signal 在顶层，必须并入 context，
  // 否则库里的遍历拿不到中止信号）；同时保留位置形态 executeTool(name, input, context)。
  /** @type {FileToolExecuteToolImpl} */
  const executeTool = async (firstArg, positionalInput, positionalContext) => {
    const structured = firstArg
      && typeof firstArg === "object"
      && !Array.isArray(firstArg)
      && typeof firstArg.name === "string";
    if (!structured) return runExecutor(firstArg, positionalInput, positionalContext);
    const context = {
      ...(firstArg.context ?? {}),
      toolUseId: firstArg.id,
      ...(firstArg.signal === undefined ? {} : { signal: firstArg.signal }),
    };
    return runExecutor(firstArg.name, firstArg.input, context);
  };

  return {
    definitions: FILE_TOOL_DEFINITIONS.map((definition) => structuredClone(definition)),
    // 声明类型取 FileToolExecuteTool（结构化形态 = runToolLoop 的 executeTool 契约）。
    // writeFile 的字节数是 number，它只在 executors 那一层如实声明；这里交给 runToolLoop 的
    // 面按引擎契约口径收窄（引擎 normalizeExecutionResult 同样吃 number），故有一处显式 cast。
    executeTool: /** @type {FileToolExecuteTool} */ (executeTool),
    executors: (name, input, context) => runExecutor(name, input, context),
  };
}

/**
 * issue #220 返回形态判别式；表与语义见宿主契约。返回类型是**按 `kind` 关联的判别联合**，
 * 而不是一支 `kind` 为宽 union 的对象：后者会让 `bytes` 在任何一支都是 `number | undefined`，
 * 宿主在 `kind === "bytes"` 里仍得自己断言。各支的存在性与下方实现逐字对应，纯类型注释。
 * @typedef {"text" | "bytes" | "content-metadata" | "unknown"} FileToolResultKind
 * @typedef {{kind:"text", text:string, bytes:undefined, metadata:undefined}} FileToolTextResult
 * @typedef {{kind:"bytes", text:string, bytes:number, metadata:undefined}} FileToolBytesResult
 * @typedef {{kind:"content-metadata", text:string, bytes:undefined, metadata?:object}} FileToolContentMetadataResult
 * @typedef {{kind:"unknown", text:string, bytes:undefined, metadata:undefined}} FileToolUnknownResult
 * @typedef {FileToolTextResult|FileToolBytesResult|FileToolContentMetadataResult|FileToolUnknownResult} FileToolResult
 * @param {unknown} value
 * @returns {FileToolResult}
 */
export function classifyFileToolResult(value) {
  const none = { bytes: undefined, metadata: undefined };
  if (typeof value === "string") return { kind: "text", text: value, ...none };
  if (typeof value === "number" && Number.isFinite(value)) return { kind: "bytes", text: String(value), bytes: value, metadata: undefined };
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = /** @type {Record<string, unknown>} */ (value);
    if (typeof record.content === "string") {
      const metadata = record.metadata;
      return {
        kind: "content-metadata", text: record.content, ...none,
        ...(metadata !== null && typeof metadata === "object" ? { metadata: /** @type {object} */ (metadata) } : {}),
      };
    }
  }
  return { kind: "unknown", text: value === undefined ? "" : String(value), ...none };
}
