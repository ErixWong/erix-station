/**
 * 「槽位 → 允许的模型类型」这张表的**单一真源**（issue #1091）。
 *
 * 为什么在 `portal/shared/` 而不是 `portal/frontend/src/lib/`：后端（`portal/src/llm.js`）
 * 不能 import 前端，而前端（开户下拉、改配下拉）与 e2e 也要用同一条判据——
 * 口径此前在仓库里有 **4 份独立字面量副本 / 7 个判定点**（后端开户路径与改配路径、
 * `UserLlmPane.vue`、`AdminUsersView.vue`、`login-case-e2e.mjs`），改一次要同步四处，
 * #1048 那一单就漏过 e2e 那份。
 *
 * 口径来自 issue #1048 / PR #1040：主模型槽接受「对话类」= `type ∈ {text, vision}`
 * （`vision` 是能看图的对话模型，后端 `typeToMode('vision')` 落 `mode=chat`），
 * 且必须支持 tool_calling；`embedding` / `vision` 两个专用槽各自只认自己那一类。
 *
 * 契约红线：**只有一个真源，不许各处各维护一份**——防漂移测试见
 * `portal/test/llm-slots-single-source.test.js`（钉字面取值、钉 `text` + `vision` 那个数组字面量
 * 全仓只出现在本文件一次、钉四个消费点文件各自 import 了本文件）。
 *
 * 纪律：纯 ESM、零依赖、`Object.freeze`；**不许 import 任何 Node 内置模块或 npm 包**
 * （前端 vite 会原样打进浏览器包）。
 *
 * ⚠ 本文件只放「槽位 → 允许类型」这张表：模型**类型推断**（`modelType()` / `typeToMode()` /
 * `LLM_MODEL_TYPES`）仍住在 `portal/src/llm.js`，两侧各自抽取已归一化的 `type` 字符串再进来判。
 */

/** 槽位 → 该槽接受的模型类型白名单（判据的唯一出处）。 */
export const SLOT_MODEL_TYPES = Object.freeze({
  /** 主模型槽：对话类（`vision` 可看图，仍是 chat 模型）。 */
  main: Object.freeze(['text', 'vision']),
  /** 向量化槽：只认 embedding。 */
  embedding: Object.freeze(['embedding']),
  /** 视觉专用槽：只认 vision。 */
  vision: Object.freeze(['vision']),
});

/** 某槽位是否接受该模型类型（调用方需先自行把类型归一化成上表的取值域）。 */
export const slotAcceptsType = (slot, type) => SLOT_MODEL_TYPES[slot].includes(type);

/** 该槽位是否要求模型支持 tool_calling（只有主模型槽要——它要驱动工具调用循环）。 */
export const slotRequiresToolCalling = (slot) => slot === 'main';
