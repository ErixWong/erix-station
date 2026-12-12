// issue #1081 共享桩件：会话 `model` 的**派生**列（`fde_llm_bindings.main_model_name` 标量子查询）。
//
// 为什么单独一份：会话读侧五处（fetchSession / listSessions / 三处 RETURNING）+ claim ticket 的
// run SELECT 现在都内嵌同一段子查询，于是**任何**同时拦截 `FROM fde_llm_bindings` 与 chat_sessions
// 的桩池都会看见它。各文件手写判据会漂移（实测三处既有桩池把它误认成真绑定查询 ⇒ 假红），
// 所以口径集中在这里。
//
// fake 纪律（docs/testing.md §2.1）：**按 SQL 说的做**——
//   * 产品 SQL 里没写派生列 ⇒ 这一格给 `undefined`（不是「不带键」，否则种子行里的旧 `model` 值
//     会被 `...row` 展开兼平成假绿）；
//   * 产品 SQL 写了派生列但**少了任一条谓词** ⇒ 当场抛错：谓词必须与
//     `llm.js#getFdeLlmHeartbeatModels` 逐字同源，悄悄放宽（例如丢掉 `state = 'active'`）
//     正是本单要防的漂移，不许在桩里静默放过。
import { SESSION_BOUND_MODEL_COLUMN, fdeActiveBindingModelNameSql } from '../src/llm.js';

/** 这条 SQL 里是否内嵌了会话派生模型列（以片段常量的 `AS <列名>` 为唯一指纹）。 */
export function hasSessionBoundModelColumn(sql) {
  return String(sql).includes(`AS ${SESSION_BOUND_MODEL_COLUMN}`);
}

/** 这条 SQL 是否**真的**在读 fde_llm_bindings 整行（心跳/budget/轮换…），而非只挂了派生子查询。 */
export function isStandaloneFdeBindingQuery(sql) {
  return /FROM\s+fde_llm_bindings\b/i.test(String(sql)) && !hasSessionBoundModelColumn(sql);
}

/** 派生片段必须逐字带上的十一条谓词（与心跳同源；缺一条 = 真相源漂移）。 */
const REQUIRED_PREDICATES = [
  /b\.fde_id\s*=/,
  /b\.state\s*=\s*'active'/,
  /b\.gateway\s*=\s*'litellm'/,
  /b\.api_key\s+IS\s+NOT\s+NULL/,
  /b\.api_key\s*<>\s*''/,
  /b\.main_model_id\s+IS\s+NOT\s+NULL/,
  /b\.main_model_id\s*<>\s*''/,
  /b\.main_model_name\s+IS\s+NOT\s+NULL/,
  /b\.main_model_name\s*<>\s*''/,
  // #1081 评审：对应心跳的 embedding/vision 抛错分支（副槽有 id 但 name 缺/空串 ⇒ 心跳整次抛、
  // runner 退回占位 config；派生侧最诚实的对应是不显示 = 子查询落空 null）。
  /NOT\s*\(\s*COALESCE\(b\.embedding_model_id,\s*''\)\s*<>\s*''\s+AND\s+COALESCE\(b\.embedding_model_name,\s*''\)\s*=\s*''\s*\)/,
  /NOT\s*\(\s*COALESCE\(b\.vision_model_id,\s*''\)\s*<>\s*''\s+AND\s+COALESCE\(b\.vision_model_name,\s*''\)\s*=\s*''\s*\)/,
];

/**
 * 按 SQL 算出派生列的值（模拟 PG 的标量子查询）。
 * @param {string} sql 产品发来的语句
 * @param {{ownerUserId?: string, bindings?: Array<object>}} ctx 会话属主 + fde_llm_bindings 桩行
 * @returns {{[SESSION_BOUND_MODEL_COLUMN]: string | undefined}} **总是带这个键**（无值 = undefined）
 */
export function deriveSessionBoundModelColumn(sql, { ownerUserId, bindings = [] } = {}) {
  const column = SESSION_BOUND_MODEL_COLUMN;
  if (!hasSessionBoundModelColumn(sql)) return { [column]: undefined };
  const alias = /\(\s*SELECT\s+b\.main_model_name\s+FROM\s+fde_llm_bindings\s+b\s+WHERE([\s\S]*?)\)\s*AS\s+\w+/i.exec(sql);
  if (!alias) {
    throw new Error(`fake: SQL 里点了 ${column} 却不是 llm.js 那段派生片段（片段常量被手抄改写了？）`);
  }
  const where = alias[1];
  for (const re of REQUIRED_PREDICATES) {
    if (!re.test(where)) {
      throw new Error(`fake: 派生片段少了谓词 ${re} —— 必须与 getFdeLlmHeartbeatModels 逐字同源`);
    }
  }
  const binding = bindings.find((b) => b.fde_id === ownerUserId);
  if (!binding) return { [column]: undefined };
  // 十一条谓词上面已硬校验存在 ⇒ 这里就照它们筛桩行（不做「桩行无条件放行」的假绿）。
  if (binding.state !== 'active') return { [column]: undefined };
  if (binding.gateway !== 'litellm') return { [column]: undefined };
  if (binding.api_key == null || binding.api_key === '') return { [column]: undefined };
  if (binding.main_model_id == null || binding.main_model_id === '') return { [column]: undefined };
  if (binding.main_model_name == null || binding.main_model_name === '') return { [column]: undefined };
  // #1081 评审：与心跳抛错分支等价——副槽有 id 但 name 空/NULL（JS falsy：'' 也算缺）⇒ 派生不显示。
  if ((binding.embedding_model_id != null && binding.embedding_model_id !== '')
      && (binding.embedding_model_name == null || binding.embedding_model_name === '')) {
    return { [column]: undefined };
  }
  if ((binding.vision_model_id != null && binding.vision_model_id !== '')
      && (binding.vision_model_name == null || binding.vision_model_name === '')) {
    return { [column]: undefined };
  }
  return { [column]: binding.main_model_name };
}

/** 断言用的正查：llm.js 片段与心跳 SQL 的公共谓词文本（两侧任一处改动都会红）。 */
export function sharedHeartbeatPredicateLiterals() {
  return ["state = 'active'", "gateway = 'litellm'", 'api_key IS NOT NULL', "api_key <> ''"];
}

/** 供用例直接引用片段文本（避免用例里手抄 SQL）。 */
export const DERIVED_MODEL_SQL_SAMPLE = fdeActiveBindingModelNameSql('s.user_id');
