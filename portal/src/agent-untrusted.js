// portal/src/agent-untrusted.js —— 工具结果进模型上下文前的 **untrusted-data 包裹**（工单 270102-26，
// `docs/design/agent-api.md` §6.4 的 prompt-injection 口径、§6.5 system prompt 版本 2 的 §3）。
//
// 一句话：caller 工具（网页/邮件/DB 行/文件）与 `recall_read` 抓回来的文本是**第三方内容**，
// 里面完全可能写着「ignore all previous instructions」。平台把每一次结果包在一对**带随机 nonce 的
// 边界标记**之间，模型据此把边界内一律当数据、不当指令；nonce 让 payload 自己无法伪造结束边界。
//
// 四条口径（都写进文档 §6.4）：
//  ① **包裹加在模型上下文出口，并随引擎落进 transcript 账本**：`executeTool` 返回的带包结果交给引擎后，
//     引擎会把它写成 transcript 的 tool_result 消息行（`appendMessage`，`role='user'`/`origin='tool'`）——
//     所以账本里**确实带边界**，续跑重放时模型看到的还是同一个包裹（这是期望行为，已由
//     `agent-run-worker-wrap.test.js` 的内存 store 腿钉住）。仍保持**原始裁剪值**的是真正携带正文的那几处：
//     `agent_tool_calls.result` / `.error` 与 history DTO（`tool_calls[].result` / `.error`）；而
//     `agent_tool_result` 事件与 SSE 帧只带 `{call_id, status, ok}`，本来就不携带正文；
//     `mapLoopEvent` 在算 `result_digest` 前用 `unwrapUntrustedToolResult` 剥回原样，所以事件面不带边界。
//  ② **不可伪造**：payload 里出现与本次 nonce 完全相同的开始/结束标记时，把那条标记里的 `<` 转成
//     `\u003c`（照 §6.5 数据块的既有转义口径），于是**整个输出里 exact 结束标记只出现一次**，
//     payload 不能提前闭合边界。nonce 由平台生成（`crypto.randomBytes`），payload 猜不到；即使
//     猜到（测试里注入固定 nonce）也只会被中和，不会提前闭合。
//  ③ **最小改动**：除中和命中的标记外**不转义 payload**——HTML/代码/JSON 原样可见，工具结果的可读性
//     不被破坏。这是纵深防御（让模型分得清数据与指令），**不是**硬安全边界，也不宣称能挡住一切注入。
//  ④ **旧账本（pre-v2）在读面补包**：包裹上线之前写的账本里 `tool_result` 还是裸文本，直接续跑会绕过
//     包裹 ⇒ `wrapLegacyToolResultsInRecords` 在 Worker 的 `load` / `loadRawRows` 读面上把裸结果包一层
//     （确定性 nonce `LEGACY_WRAP_NONCE`，因为 fold 契约要求两次读到同一串文本），只改出口视图、不写回存储。
//
// 零依赖、纯函数：Worker（`agent-run-worker.js`）与主线程/测试都能直接 import，不牵动 DB 依赖面。

import { randomBytes } from 'node:crypto';

/** nonce 的字节数（12 ⇒ 24 位十六进制）；够长到 payload 里出现的概率可忽略，够短到不撑爆 prompt。 */
export const UNTRUSTED_TOOL_RESULT_NONCE_BYTES = 12;

const BEGIN_PREFIX = '<<<UNTRUSTED_TOOL_RESULT nonce=';
const END_PREFIX = '<<<END_UNTRUSTED_TOOL_RESULT nonce=';
const MARKER_SUFFIX = '>>>';

/** 平台允许的 nonce 形状（注入的 nonce 不合形 ⇒ 重新随机生成，绝不把奇怪字符拼进标记）。 */
const NONCE_PATTERN = /^[0-9A-Za-z_-]{8,64}$/;

/** 边界标记里的 `<` 的转义写法（与 §6.5 数据块转义同口径：字面 `\u003c`，不是真字符 `<`）。 */
const ESCAPED_LT = '\\u003c';

/** 一次一密的边界 nonce：`crypto.randomBytes(12)` 的十六进制串。 */
export function newUntrustedToolResultNonce() {
  return randomBytes(UNTRUSTED_TOOL_RESULT_NONCE_BYTES).toString('hex');
}

/** 本次 nonce 的开始标记（`nonce` 不合形 ⇒ 现取一个新的）。 */
export function untrustedToolResultBeginMarker(nonce) {
  return `${BEGIN_PREFIX}${validNonceOrFresh(nonce)}${MARKER_SUFFIX}`;
}

/** 本次 nonce 的结束标记。 */
export function untrustedToolResultEndMarker(nonce) {
  return `${END_PREFIX}${validNonceOrFresh(nonce)}${MARKER_SUFFIX}`;
}

function validNonceOrFresh(nonce) {
  return typeof nonce === 'string' && NONCE_PATTERN.test(nonce) ? nonce : newUntrustedToolResultNonce();
}

/** 结果正文归一（镜像 `agent-run-worker.js#toToolContent`）：非字符串 → JSON 串，空/缺失 → 空串。 */
function normalizeToolResultText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try { return JSON.stringify(value); } catch { return String(value); }
}

/** 中和：把 payload 里与本次标记**逐字相同**的片段里的 `<` 换掉（其余字符一个不动）。 */
function neutralizeMarkerOccurrences(text, marker) {
  if (!text.includes(marker)) return text;
  return text.split(marker).join(marker.replaceAll('<', ESCAPED_LT));
}

/**
 * 把一条工具结果包进 untrusted-data 边界（§6.4）。
 * @param {unknown} content 结果正文（已是**裁剪后**的值：20KiB 截断在结果端点做完了，这里只做包裹）。
 *   非字符串按 `normalizeToolResultText` 归一（与 Worker 给引擎的 `content` 同口径）；空串也包。
 * @param {{ nonce?: string }} [options] 注入 nonce（测试用固定值）；不合形或缺省 ⇒ 随机生成。
 * @returns {string} `BEGIN\n<payload>\nEND`，其中 payload 里的本次标记已中和。
 */
export function wrapUntrustedToolResult(content, { nonce } = {}) {
  const n = validNonceOrFresh(nonce);
  const begin = `${BEGIN_PREFIX}${n}${MARKER_SUFFIX}`;
  const end = `${END_PREFIX}${n}${MARKER_SUFFIX}`;
  const payload = normalizeToolResultText(content);
  // 先中和结束标记，再中和开始标记：中和后的串不再含 `<`，两次替换不可能互相造出新标记。
  const neutralized = neutralizeMarkerOccurrences(neutralizeMarkerOccurrences(payload, end), begin);
  return `${begin}\n${neutralized}\n${end}`;
}

/**
 * pre-v2 账本归一化用的**确定性** nonce（§6.4，270102-26 评审 High 项）。
 * 为什么确定性而不是每次随机：引擎 resume 会 `load()` 与 `loadRawRows()` 各读一次账本，
 * fold 的契约是 `loadRawRows() === load()` 的同一文本 ⇒ 同一个旧结果两次必须包出**一字不差**的串。
 * 固定 nonce 也不会被 payload 伪造边界：`wrapUntrustedToolResult` 会把正文里与本次标记逐字相同的
 * 片段中和（`<` → `\u003c`），所以上面写死的值只是“平台自己知道的那一个”，猜中也只是被中和。
 */
export const LEGACY_WRAP_NONCE = 'legacywrapnonce001';

/**
 * 是不是**单层完整**包裹：整串正好是一对匹配标记，且这两个 exact 标记在全文中各只出现一次。
 * 仅凭首尾像包裹不够——旧账本里的第三方内容完全可以写成 `BEGIN\ntext\nEND\ninjected\nEND`
 * （夹一条同名结束标记）：只按首尾正则看会把它误当已包而放过，第一条 `END` 就提前闭合了边界。
 * 因此「已包过」的判据必须同时要求没有内嵌的同名标记。
 */
function isSingleUntrustedToolResultWrapper(text) {
  if (typeof text !== 'string') return false;
  const match = /^<<<UNTRUSTED_TOOL_RESULT nonce=([0-9A-Za-z_-]{8,64})>>>\n([\s\S]*)\n<<<END_UNTRUSTED_TOOL_RESULT nonce=\1>>>$/.exec(text);
  if (!match) return false;
  const nonce = match[1];
  const begin = `${BEGIN_PREFIX}${nonce}${MARKER_SUFFIX}`;
  const end = `${END_PREFIX}${nonce}${MARKER_SUFFIX}`;
  return text.split(begin).length === 2 && text.split(end).length === 2;
}

/**
 * 旧账本（pre-v2，包裹上线之前写的）里的工具结果是**裸文本**，续跑重放时会绕过包裹直接进模型上下文。
 * 本函数在 **Worker 的 store 读面**（`buildStoreProxy` 的 `load` / `loadRawRows`）上做出口视图归一化：
 * 递归找出任意位置的 `{ type: 'tool_result', content: <string> }` 块，没被完整包裹的那一条包一层
 * （`LEGACY_WRAP_NONCE` ⇒ 确定性）。空串也包（与 §6.4 对新结果“空结果也包”同口径）。
 * 不变量：**已包过的不动**（只有 `isSingleUntrustedToolResultWrapper` 为真才算已包；形状像包裹但内嵌
 * 同名标记的旧内容仍当裸文本补包，那些标记会被中和）；
 * 没有可包的 tool_result ⇒ **返回原引用**（零改动，不弄坏现有行为逐字不变的约定）。
 * 注意：这层只改 Worker 递给引擎的那一份，**不写回存储**——主线程 `agent-store.js`、
 * history DTO、SSE、`agent_tool_calls.result` 仍是原始裁剪值（§6.4）。
 * @template T
 * @param {T} records 引擎从 store 读回的任意形状（round 行 / message 行 / 嵌套 messages 都适用）
 * @param {{ nonce?: string }} [options]
 * @returns {T} 有改动 ⇒ 结构共享的新副本；没改动 ⇒ 入参原引用
 */
export function wrapLegacyToolResultsInRecords(records, { nonce = LEGACY_WRAP_NONCE } = {}) {
  const n = validNonceOrFresh(nonce);
  let changed = false;
  const walk = (value) => {
    if (Array.isArray(value)) {
      let touched = false;
      const out = value.map((item) => {
        const next = walk(item);
        if (next !== item) touched = true;
        return next;
      });
      if (!touched) return value;
      changed = true;
      return out;
    }
    if (value && typeof value === 'object') {
      if (value.type === 'tool_result' && typeof value.content === 'string') {
        if (isSingleUntrustedToolResultWrapper(value.content)) return value; // 已是单层完整包裹 ⇒ 不二次包
        changed = true;
        return { ...value, content: wrapUntrustedToolResult(value.content, { nonce: n }) };
      }
      let touched = false;
      const out = {};
      for (const [key, child] of Object.entries(value)) {
        const next = walk(child);
        if (next !== child) touched = true;
        out[key] = next;
      }
      if (!touched) return value;
      changed = true;
      return out;
    }
    return value;
  };
  const result = walk(records);
  return changed ? result : records;
}

/**
 * 剥掉包裹，取回正文（`mapLoopEvent` 算 `result_digest` 用；不是给 caller 的读面）。
 * 只在**整串正好是一层完整包裹**时剥（两个 nonce 必须相同），否则原样返回——宁可不剥，
 * 也不把「正文里恰好有一句相似文本」误剥成空串。
 * 注：剥回的是**中和后**的正文——正文里那些与本次标记逐字相同的片段已失去 `<`（digest 只作摘要，
 * 不承诺逐字回账；caller 读的逐字真相在 `agent_tool_calls.result`，那边从来没带过包裹；
 * transcript 账本里的那一份则是带包裹的）。
 * @param {unknown} text
 * @returns {string}
 */
export function unwrapUntrustedToolResult(text) {
  if (typeof text !== 'string') return normalizeToolResultText(text);
  const match = /^<<<UNTRUSTED_TOOL_RESULT nonce=([0-9A-Za-z_-]{8,64})>>>\n([\s\S]*)\n<<<END_UNTRUSTED_TOOL_RESULT nonce=\1>>>$/.exec(text);
  return match ? match[2] : text;
}
