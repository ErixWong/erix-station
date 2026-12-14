// 本次 run 的「位置」注入（决策者 2026-12-14 口头指令：系统提示词里说清在哪个 folder 工作、
// 不去翻别的 folder）。
//
// 为什么需要这一段：`SYSTEM_PROMPT` 里写的是**形状**（`~/projects/<project>` 这个占位符，逐字进提示词、
// 从不替换），所以模型**不知道自己的真实目录名**。它要么在任务正文里被顺口告知，要么靠项目里恰好有
// `AGENTS.md`（链式注入的块标题会带真实路径，见 `lib/agents-md.js` 的 `displayPath`），要么自己
// `pwd` / `ls ~/projects` 去探——最后这一条正是「一开新目录就跑到别的目录里去读」的来源：它没有
// 自锚点，只能靠枚举邻居来确认自己在哪。
//
// 三条口径（改这个文件前先读）：
//   ① **只写本 run 的事实**（cwd 与它的 `~` 写法），不写平台规则——目录约定住 `~/AGENTS.md` 平台节
//      （`portal/src/materializer.js`），这里抄一遍就是第二份会过期的真相（同 #258 的单一真相口径）。
//      唯一例外是那句范围约束：它必须与「工作目录是哪个」同句出现才有意义（拆到两个包里的两份文案
//      会各自漂），且它是**约定不是闸**（写边界仍由 jail 的 `writable: [cwd]` 兜着）。
//   ② **渲染必须逐字节确定**：system 是引擎标记的 prompt 缓存稳定前缀（`markStablePrefix` 给 system
//      打 `cacheBoundary`）。cwd 在一个会话内不变 ⇒ 同一项目每次渲染逐字节相同；禁时间戳 / run id /
//      随机量（它们会让每条 run 的前缀缓存都失效）。
//   ③ **失败一律降级**：入参脏（缺 cwd / 非字符串）⇒ 返回空串，system 逐字节等于没这一段，**绝不抛**
//      （本段在 `runToolLoop` 之前，抛出去 = worker 死 = requeue = attempts exhausted）。
import path from 'node:path';

/** 段标题（单测按字面钉住：它是模型找这一段的锚，改名等于换一个注入面）。 */
export const RUN_CONTEXT_TITLE = '## 本次 run 的位置';

/** `target` 是否在 `root` 之内（`root` 自身也算）。用 `sep` 拼接比较，挡 `/a/bc` 冒充 `/a/b`。 */
function isInside(root, target) {
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.startsWith(prefix);
}

/**
 * 渲染「本次 run 的位置」段。
 *
 * @param {{cwd?:unknown, home?:unknown}} [options]
 *   `cwd` = 本 run 的项目目录（RUN_START.cwd，容器内绝对路径）；`home` = 家目录（用来给 `~/…` 写法）。
 * @returns {string} 前导 `\n\n`（与 `renderAgentsMdSection` 同形，`SYSTEM_PROMPT + section` 直接拼）；
 *   cwd 不可用 ⇒ `''`
 */
export function renderRunContextSection(options) {
  const { cwd, home } = options ?? {};
  if (typeof cwd !== 'string' || cwd.trim() === '') return '';
  const abs = path.resolve(cwd);
  const homeAbs = typeof home === 'string' && home.trim() !== '' ? path.resolve(home) : '';
  // `~` 写法只在**确实在家目录之下**时给：越界时硬拼一个 `~/…` 会把模型指到一个不存在的位置。
  const shown = homeAbs && isInside(homeAbs, abs) ? `~${abs.slice(homeAbs.length)}` : abs;

  const lines = [
    RUN_CONTEXT_TITLE,
    '',
    `- 工作目录 = \`${shown}\`${shown === abs ? '' : `（绝对路径 \`${abs}\`）`}：`
      + 'shell 默认就在这里跑，工具的相对路径都按它解析。',
    '- **除非用户在本次任务里明确要求，否则不要去读其他 folder**：'
      + '`~/projects/` 下别的目录是别的项目，不属于这次任务。'
      + '确实需要参考时，先说清要读哪一处、为什么，再读；也不要在里面留下改动。',
  ];
  return `\n\n${lines.join('\n')}`;
}
