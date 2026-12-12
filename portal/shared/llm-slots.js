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
 * 全仓只出现在本文件一次、钉四个消费点文件各自 import 并且**把谓词用在判据里**、钉
 * `DEDICATED_SLOT_KEYS` 是从本表派生的、钉未知槽位名一律显式抛错）。
 *
 * 派生纪律：连「哪些是专用槽」这种看起来不像判据的东西也不另写一份字面量（见
 * `DEDICATED_SLOT_KEYS`）——前端下拉过去写着 `['embedding', 'vision']`，本质是「槽名 == 类型名」
 * 的隐含假设，而主模型槽就不成立，同一份知识因此在仓库里有第三种写法。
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

/**
 * 取该槽位的允许类型；**未知或漏传槽位一律显式抛错**。
 *
 * 为什么不是 `SLOT_MODEL_TYPES[slot].includes(...)` 让它自己炸：槽位名是各处手打的字符串，
 * 打错会得到裸的 `TypeError: Cannot read properties of undefined (reading 'includes')`——
 * 在 HTTP 路径上会冒成 500，且完全看不出是哪个槽位写错了。这里换成点名槽位的显式报错，
 * 让「新增一个槽位却忘了在某处登记」这类漂移在第一次调用时就暴露。
 * （`TypeError` 是全局构造器，不是依赖，不违反本文件零 import 的纪律。）
 */
const requireSlot = (slot) => {
  const types = SLOT_MODEL_TYPES[slot];
  // 用 Array.isArray 而不是 `!types`：本表是普通对象，`SLOT_MODEL_TYPES['constructor']` 这类
  // **继承来的属性**同样 truthy，只判 falsy 会让它绕过下面这条显式报错（评审二轮的非阻塞项）。
  if (!Array.isArray(types)) {
    throw new TypeError(`unknown llm slot: ${String(slot)}（只能是 ${Object.keys(SLOT_MODEL_TYPES).join('/')}）`);
  }
  return types;
};

/**
 * 专用槽（非主模型槽）的槽位键：由本表自身派生（不是再抄一份 `embedding`/`vision` 字面量），
 * 所以将来加第三个专用槽时，遍历专用槽的消费点会自动跟上，不必再改一遍。
 */
export const DEDICATED_SLOT_KEYS = Object.freeze(
  Object.keys(SLOT_MODEL_TYPES).filter((slot) => slot !== 'main'),
);

/** 某槽位是否接受该模型类型（调用方需先自行把类型归一化成上表的取值域）。 */
export const slotAcceptsType = (slot, type) => requireSlot(slot).includes(type);

/** 该槽位是否要求模型支持 tool_calling（只有主模型槽要——它要驱动工具调用循环）。 */
export const slotRequiresToolCalling = (slot) => {
  requireSlot(slot); // 先校验槽位名：未知槽位不许静默当成「不需要 tool_calling」
  return slot === 'main';
};
