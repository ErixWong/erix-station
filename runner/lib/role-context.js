// runner/lib/role-context.js —— 当前用户角色的 system prompt 段（切片 3，docs/design/mcp-platform.md §4）。
//
// 数据来源：claim ticket 带 `role_name` / `role_description`（portal `assembleTicket`）→ agentd 透传进
// RUN_START → worker 渲染成一段确定性文本。**只来自输入**：这里不读 DB、不读文件、不注入时间戳。
// 空输入 ⇒ `''`（system prompt 逐字节不变，prompt 缓存前缀不许漂）。
/** 描述最大字符数（§4：截断到 300 字）。 */
export const ROLE_DESC_CLIP_CHARS = 300;

/** 控制字符（C0/C1 + DEL）剥成空格——它们会打断提示词的版面。 */
function stripControl(text) {
  // eslint-disable-next-line no-control-regex
  return String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
}

/** 压成一行并截断。 */
function oneLine(text, maxChars = ROLE_DESC_CLIP_CHARS) {
  const flat = stripControl(text).replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars)}…`;
}

/**
 * 渲染「## 当前用户角色」段。
 * 形状固定：
 *   `\n\n## 当前用户角色`
 *   `- <roleName>：<roleDescription>`（描述为空时只写 `- <roleName>`）
 * @param {{roleName?: string|null, roleDescription?: string|null}} [input]
 * @returns {string} 前导 `\n\n`；roleName 为空/脏 ⇒ `''`
 */
export function renderRoleSection({ roleName, roleDescription } = {}) {
  const name = oneLine(roleName, 120);
  if (name === '') return '';
  const desc = oneLine(roleDescription, ROLE_DESC_CLIP_CHARS);
  const line = desc === '' ? `- ${name}` : `- ${name}：${desc}`;
  return `\n\n## 当前用户角色\n${line}`;
}
