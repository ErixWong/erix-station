// 本次 run 的「位置」注入（决策者 2026-12-14 口头指令：系统提示词里说清在哪个 folder 工作）。
//
// 为什么需要这一段：`SYSTEM_PROMPT` 里写的是**形状**（`~/projects/<project>` 这个占位符，逐字进提示词、
// 从不替换），所以模型**不知道自己的真实目录名**。它要么在任务正文里被顺口告知，要么靠项目里恰好有
// `AGENTS.md`（链式注入的块标题会带真实路径，见 `lib/agents-md.js` 的 `displayPath`），要么自己
// `pwd` / `ls ~/projects` 去探——最后这一条正是「一开新目录就跑到别的目录里去读」的来源：它没有
// 自锚点，只能靠枚举邻居来确认自己在哪。
//
// 四条口径（改这个文件前先读）：
//   ① **只写本 run 的路径事实**，不写行为规则：`~/projects/` 下别的目录是别的项目、别去翻——那条
//      住在平台约定里（`portal/src/materializer.js` 的 `AGENTS_MD_TEMPLATE_BODY` 目录约定节，双语各一条），
//      这里再抄一遍就是第二份会漂的真相（同 #258 的单一真相口径）。本段只回答「你在哪」。
//   ② **渲染必须逐字节确定**：system 是引擎标记的 prompt 缓存稳定前缀（`markStablePrefix` 给 system
//      打 `cacheBoundary`）。同目录下每次渲染逐字节相同；禁时间戳 / run id / 随机量。
//      ⚠ 会话的 cwd 可以被 `postMessage` 改绑（`portal/src/sessions.js` #627 的 `UPDATE chat_sessions
//      SET cwd`）⇒ 「同一会话 cwd 永远不变」不成立：改绑那一次前缀会重算（一次性代价，之后又稳定）。
//      所以本段里也不许出现任何「假设 cwd 恒定」的措辞。
//   ③ **失败一律降级**：入参脏（缺 cwd / 非绝对路径 / 非字符串）⇒ 返回空串，system 逐字节等于没这一段，
//      **绝不抛**（本段在 `runToolLoop` 之前，抛出去 = worker 死 = requeue = attempts exhausted）。
//   ④ **路径进提示词前要过两道**：realpath（与 `lib/shell-tools.js` 的 `realpathSync` 根同口径，
//      免得 symlink 项目目录在提示词里显示成 `~/projects/x`、shell 里却是另一个地方）；
//      反引号安全（项目名可以是任何非控制字符，含反引号 ⇒ 代码跨度会把格式打断、把路径数据与指令
//      边界搅在一起；带反引号时改用双引号包，不改路径本身）。
import fs from 'node:fs';
import path from 'node:path';

/** 段标题（字面量：单测按字面钉住，改名等于换一个注入面）。 */
export const RUN_CONTEXT_TITLE = '## 本次 run 的位置';

/** `target` 是否在 `root` 之内（`root` 自身也算）。用 `sep` 拼接比较，挡 `/a/bc` 冒充 `/a/b`。 */
function isInside(root, target) {
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.startsWith(prefix);
}

/** realpath 失败（不存在 / EACCES）时退回词法形态：展示用，不因为一个 stat 失败就让整段消失。 */
function realpathOr(value) {
  try {
    return fs.realpathSync(value);
  } catch {
    return value;
  }
}

/** 控制字符（C0 + DEL + C1，含换行 / NEL U+0085 / U+2028 / U+2029）：路径里出现它们就能把提示词的行结构打断。 */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** 代码跨度安全：路径里带反引号就改用双引号包（不修改路径本身）。 */
function quote(p) {
  return p.includes('`') ? `"${p}"` : `\`${p}\``;
}

/**
 * 渲染「本次 run 的位置」段。
 *
 * @param {{cwd?:unknown, home?:unknown}} [options]
 *   `cwd` = 本 run 的项目目录（RUN_START.cwd，容器内绝对路径）；`home` = 家目录（用来给 `~/…` 写法）。
 * @returns {string} 前导 `\n\n`（与 `renderAgentsMdSection` 同形，`SYSTEM_PROMPT + section` 直接拼）；
 *   cwd 不可用（缺失 / 非字符串 / 不是绝对路径）⇒ `''`
 */
export function renderRunContextSection(options) {
  const { cwd, home } = options ?? {};
  // 只认绝对路径：相对写法会被 `path.resolve` 悄悄按 **worker 自己的 cwd** 解析，给出一个与本次 run
  // 无关的目录（比不给更坏）。agentd 下发的 RUN_START.cwd 恒为绝对路径，这一支是防线不是常态。
  if (typeof cwd !== 'string' || cwd.trim() === '' || !path.isAbsolute(cwd)) return '';
  // 含控制字符的 cwd 整段降级：换行 / 行分隔符能把路径行拆开、往提示词里注入额外行。
  if (CONTROL_CHARS_RE.test(cwd)) return '';
  const abs = realpathOr(path.resolve(cwd));
  // realpath 的结果同样要过：cwd 本身干净、但它是条指向「名字里带换行的目录」的 symlink。
  if (CONTROL_CHARS_RE.test(abs)) return '';
  const homeReal = typeof home === 'string' && home.trim() !== '' && path.isAbsolute(home)
    && !CONTROL_CHARS_RE.test(home)
    ? realpathOr(home)
    : '';
  const homeAbs = homeReal && !CONTROL_CHARS_RE.test(homeReal) ? homeReal : '';
  // `~` 写法只在**确实在家目录之下**时给：越界时硬拼一个 `~/…` 会把模型指到一个不存在的位置。
  const shown = homeAbs && isInside(homeAbs, abs) ? `~${abs.slice(homeAbs.length)}` : abs;

  const lines = [
    RUN_CONTEXT_TITLE,
    '',
    `- 工作目录 = ${quote(shown)}${shown === abs ? '' : `（绝对路径 ${quote(abs)}）`}：`
      + 'shell 默认就在这里跑，工具的相对路径都按它解析。',
  ];
  return `\n\n${lines.join('\n')}`;
}
