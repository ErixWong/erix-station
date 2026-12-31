/**
 * caller 工具结果截断 helper（issue #1359 切片 2，agent-api §6.4 / §6.6）。
 *
 * 口径（对齐设计 §6.4「像 MCP 工具结果一样裁剪」+ §决策项「结果上限 20 KiB：头 12 KiB + 尾 8 KiB」）：
 *   - 总量 20 KiB = 头 12 KiB（12288 B）+ 尾 8 KiB（8192 B），UTF-8 **字节边界安全**（半个字符不留）；
 *   - 超限才裁剪，未超限原样返回；裁剪时头尾之间插入一行省略标记（标记本身是元数据，
 *     不计入「保留的内容字节数」——保留内容严格 ≤ 头 12 KiB + 尾 8 KiB）。
 *
 * 为什么单独成模块（`portal/shared/`，而非塞进 `agent-api.js`）：
 *   - 「共享 helper」——工具结果正文进入模型上下文前必须裁剪，这是**安全边界**（untrusted 输入），
 *     独立成模块便于单测钉死字节边界语义，也便于后续执行器切片复用同一把尺子；
 *   - `agent-api.js` 不依赖 http.js，本模块也不依赖任何 src/，纯函数，无副作用。
 */

// 设计 §决策项：头 12 KiB + 尾 8 KiB = 总量 20 KiB（按 1024 计）。
export const TOOL_RESULT_HEAD_BYTES = 12 * 1024;   // 12288
export const TOOL_RESULT_TAIL_BYTES = 8 * 1024;    // 8192
export const TOOL_RESULT_MAX_BYTES = TOOL_RESULT_HEAD_BYTES + TOOL_RESULT_TAIL_BYTES; // 20480

/**
 * 字节边界安全的 UTF-8 头尾裁剪。
 *
 * @param {string} value 待裁剪文本（非字符串会被 `String()` 兜底，`null`/`undefined` → 空串）。
 * @param {{headBytes?:number, tailBytes?:number}} [opts] 覆盖默认头尾预算（测试用）。
 * @returns {{text:string, truncated:boolean, originalBytes:number, keptBytes:number}}
 *   `text` 为裁剪后的文本；`truncated` 是否发生裁剪；`originalBytes` 原文 UTF-8 字节数；
 *   `keptBytes` 为保留下来的**内容**字节数（不含省略标记）。
 */
export function truncateToolResultText(value, opts = {}) {
  const headBudget = Number.isInteger(opts.headBytes) && opts.headBytes >= 0
    ? opts.headBytes : TOOL_RESULT_HEAD_BYTES;
  const tailBudget = Number.isInteger(opts.tailBytes) && opts.tailBytes >= 0
    ? opts.tailBytes : TOOL_RESULT_TAIL_BYTES;
  const buf = Buffer.from(String(value ?? ''), 'utf8');
  if (buf.byteLength <= headBudget + tailBudget) {
    return { text: buf.toString('utf8'), truncated: false, originalBytes: buf.byteLength, keptBytes: buf.byteLength };
  }

  // 头：取前 headBudget 字节，若切点落在 UTF-8 续字节（10xxxxxx = 0x80..0xBF）上则**向前回退**到字符首字节。
  let hEnd = headBudget;
  while (hEnd > 0 && (buf[hEnd] & 0xC0) === 0x80) hEnd -= 1;
  // 尾：起点落在字节 len - tailBudget；若落在续字节上则**向后前进**到下一个字符首字节（避免头半个字符）。
  let tStart = buf.byteLength - tailBudget;
  while (tStart < buf.byteLength && (buf[tStart] & 0xC0) === 0x80) tStart += 1;

  const head = buf.subarray(0, hEnd);
  const tail = buf.subarray(tStart);
  const dropped = buf.byteLength - head.byteLength - tail.byteLength;
  const keptBytes = head.byteLength + tail.byteLength;
  // 省略标记是元数据（告诉模型「中间被裁掉了 dropped 字节」），不计入 20 KiB 内容预算。
  const text = `${head.toString('utf8')}\n\n…[truncated: ${dropped} bytes elided]…\n\n${tail.toString('utf8')}`;
  return { text, truncated: true, originalBytes: buf.byteLength, keptBytes };
}

/**
 * 规范化 + 裁剪一个工具结果载荷为可入库的 jsonb 值。
 *
 * - `ok === true`：结果落在 `content`。字符串直接裁剪；对象/数组先 `JSON.stringify` 再裁剪，
 *   裁后仍是字符串（超限即降级为文本，保住安全边界优先于保结构）。未超限的对象原样保留结构。
 * - `ok === false`：错误落在 `error`（字符串或对象同样处理）。
 *
 * @param {boolean} ok
 * @param {unknown} value content（ok 时）或 error（非 ok 时）
 * @returns {{value:unknown, truncated:boolean}}
 */
export function clipToolResultPayload(ok, value) {
  if (value == null) return { value: value ?? null, truncated: false };
  if (typeof value === 'string') {
    const r = truncateToolResultText(value);
    return { value: r.text, truncated: r.truncated };
  }
  // 对象/数组：未超限保留原结构（jsonb 友好），超限则序列化后按文本裁剪。
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, 'utf8') <= TOOL_RESULT_MAX_BYTES) {
    return { value, truncated: false };
  }
  const r = truncateToolResultText(serialized);
  return { value: r.text, truncated: r.truncated };
}
