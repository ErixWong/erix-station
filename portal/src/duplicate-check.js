// portal/src/duplicate-check.js —— §8.3 平台内应用查重的 **agent 语义评估**（#1244 切片 5 的接线，gap 3）。
//
// 为什么需要这个文件：`application-transitions.js` 只留了可注入的 `duplicateCheck` 钩子（§8.3 边界：
// 「v1 平台内查重是 agent 语义评估，本模块不做 agent 调用，也不许用关键词/字符串匹配冒充」），
// 但 `http.js` 从不注入 ⇒ `evaluateDuplicate` 恒 `unavailable` ⇒ 批准侧的硬拦形同虚设。
// 本文件就是那个缺失的**生产者**：造一个符合钩子契约的查重函数，`http.js` 注入一次（每 server 一份）。
//
// 判定必须是**平台侧 LLM 的语义结论**（设计 §8.3 明文 + §3.5「platform agent = reviewer 服务账号 +
// 平台提供的 LLM 绑定」）：把候选应用的元数据（名称/摘要/overview 文档节选）与既有 `idea|project`
// 应用的同形状清单一起交给模型，要求返回结构化 JSON。**没有**任何 includes/正则/关键词分支参与结论
// （本文件对「像不像」的唯一判据是模型返回的 `duplicate` 字段）。
// provider 取 **reviewer 服务账号**的活绑定（平台的，不是某个 FDE 的）：`users.account_type='service'`
// + `roles.name='reviewer'`（§3.5，`admin.js#ensureReviewerRole` / `application-releases.js#loadReviewerSeat`
// 同一套认线），再过 `title-llm.js#resolveTitleLlmProvider`（portal 侧解析「某账号的活绑定」的唯一实现点）。
//
// 与钩子契约的映射（`application-transitions.js#evaluateDuplicate` 校验 status ∈ ok|duplicate|unavailable）：
//   · 模型明确判重（confidence 非 low）⇒ `{status:'duplicate', matches, reason, confidence}`
//     ——批准侧硬拦 + IT override 的行使在 `decideTransition`，本文件不做拦截决策；
//   · 模型明确不重 ⇒ `{status:'ok', matches:[], reason, confidence}`（近似命中放 `near_matches` 供审批人看）；
//   · 调用失败 / 超时 / provider 拿不到 / 输出不成形 ⇒ `{status:'unavailable', reason, pending_evaluation:true}`
//     ——宁标「待评估」，不拿脏值放行、也不拿脏值硬拦（钩子边界口径一致）。
// ⚠ **低置信度判重的取舍**（设计 §8.3「uncertain results are surfaced to the approver rather than
//   silently ignored」）：低置信的 duplicate **不**硬拦（硬拦必须是明确结论），也**不**降格成 ok
//   （那会把「疑似重复」静默吃掉）——落 `unavailable + pending_evaluation:true`，并把 `confidence` /
//   `matches` / `reason` 原样带出去：审批界面据 `pending_evaluation` 标「待评估」，疑似线索不丢。
//   低置信的「不重」则照常回 `ok`（不重结论置信不足不会造成误拦，最坏是审批人看到 confidence=low）。
//
// 成本与延迟上界：候选清单封顶 `DUPLICATE_MAX_EXISTING` 条、字段逐个截断（别把整仓代码塞进 prompt）；
// LLM 调用走 `llm-chat.js`（portal 侧直连对话唯一出口），`timeoutMs` 到点**必然**明确报错不悬挂；
// 失败/超时记 warn 日志（文本已由 `llm-chat.js` 脱敏）。钩子函数**永不抛错**——抛错会把申请/批准
// 请求炸成 500，而「查重评估失败」不该有资格否决一次跃迁申请本身。
// key 纪律：api_key 只经 `llm-chat.js` 进 Authorization 头，本文件的返回值/日志不含它。

import { chatCompletion, LLM_CHAT_DEFAULT_MAX_TOKENS, LLM_CHAT_DEFAULT_TIMEOUT_MS } from './llm-chat.js';
import { resolveTitleLlmProvider } from './title-llm.js';

/** 输出预算：JSON 结论 + 若干条 match 理由，512 的缺省值偏紧，这里显式给 1024（必发口径由 llm-chat.js 保证）。 */
export const DUPLICATE_CHECK_MAX_TOKENS = 1_024;
/** 超时上界：沿用 `llm-chat.js` 缺省（15s，#114 口径），到点必报错，审批请求不被挂死。 */
export const DUPLICATE_CHECK_TIMEOUT_MS = LLM_CHAT_DEFAULT_TIMEOUT_MS;
/** 既有应用清单封顶（进 prompt 的条数上界；超出部分不评估 ⇒ 宁可漏报也不无界烧 token）。 */
export const DUPLICATE_MAX_EXISTING = 50;

/** 进 prompt 的逐字段截断上限（字符）。文档只要 overview 的开头节选，**整仓代码不进 prompt**。 */
const FIELD_MAX = Object.freeze({ name: 120, summary: 400, doc: 500 });

/** reviewer 服务账号（平台查重员的 LLM 绑定属主，§3.5）。⚠ 用普通 JOIN（不带 LEFT），测试分派器靠这个与审批人取行区分。 */
const REVIEWER_SQL = `SELECT u.id
    FROM users u
    JOIN roles r ON r.id = u.role_id
   WHERE u.account_type = 'service' AND r.name = 'reviewer'
     AND u.status IN ('active', 'awaiting_credential')
   ORDER BY u.id
   LIMIT 1`;

/** 候选应用本体（名称/摘要；kind 只作上下文）。ctx 里的行缺 display_name/summary 也能补齐（decide 侧的窄投影）。 */
const CANDIDATE_SQL = `SELECT a.id, a.display_name, a.kind, a.summary
    FROM applications a WHERE a.id = $1`;

/** 既有 `idea|project` 清单（元数据 + overview 文档节选；排除自己，排除 archived；封顶条数）。 */
const EXISTING_SQL = `SELECT a.id, a.display_name, a.kind, a.summary,
            left(coalesce(d.content_md, ''), ${FIELD_MAX.doc}) AS doc_excerpt
       FROM applications a
       LEFT JOIN LATERAL (
         SELECT content_md FROM application_docs
          WHERE application_id = a.id AND doc_type = 'overview'
          LIMIT 1
       ) d ON true
      WHERE a.kind IN ('idea', 'project') AND a.status <> 'archived' AND a.id <> $1
      ORDER BY a.kind, a.id
      LIMIT ${DUPLICATE_MAX_EXISTING}`;

/**
 * 查重系统提示（纯常量，供单测锚定语义）。措辞强调「语义相同 ≠ 字面相同」——这正是 §8.3 禁止
 * 关键词匹配的原因：名字不同但解决同一问题的应用必须被判重，名字相近但场景不同的不许误拦。
 */
export const DUPLICATE_SYSTEM_PROMPT =
  '你是应用平台的查重评估器。判断「候选应用」与「既有应用清单」里有没有解决同一个问题'
  + '（同一模块/场景/要解决的问题），这是**语义**判断，不是名称字面匹配：'
  + '名称不同但解决同一问题 ⇒ 算重复；名称相近但场景/用户不同 ⇒ 不算。'
  + '只依据给出的元数据与文档节选判断，不要臆测未给出的内容。'
  + '只输出一个 JSON 对象，不要代码围栏、不要解释，形状固定为：'
  + '{"duplicate": true|false, "matches": [{"application_id": "...", "reason": "..."}], '
  + '"confidence": "high"|"medium"|"low", "reason": "总体结论一句话"}。'
  + 'duplicate=false 时 matches 放「近似但不算重复」的条目（可为空）。';

// ── 纯函数件（供单测锚定）──────────────────────────────────────────────────

/** 折叠空白 + 截断（防脏值/超长正文进 prompt）。 */
function snippet(text, maxLen) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function appLine(app) {
  const parts = [
    `id=${app.id}`,
    `kind=${app.kind ?? '?'}`,
    `名称=${snippet(app.display_name, FIELD_MAX.name) || '(无)'}`,
    `摘要=${snippet(app.summary, FIELD_MAX.summary) || '(无)'}`,
  ];
  const doc = snippet(app.doc_excerpt, FIELD_MAX.doc);
  if (doc !== '') parts.push(`overview 节选=${doc}`);
  return parts.join(' | ');
}

/** user 提示（纯函数）：候选 + 既有清单。没有既有应用时调用点直接短路成 ok，不必走到这里。 */
export function buildDuplicatePrompt(candidate, existing) {
  const list = (Array.isArray(existing) ? existing : []).map(appLine);
  return [
    `候选应用：\n${appLine(candidate)}`,
    `既有应用清单：\n${list.length > 0 ? list.map((l) => `- ${l}`).join('\n') : '(空)'}`,
    '请按要求只输出 JSON 对象。',
  ].join('\n\n');
}

/** 置信度归一：大小写宽容；数字给阈值；缺省/脏值 ⇒ low（宁保守，不乱给硬拦资格）。 */
export function normalizeConfidence(value) {
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'high' || v === 'medium' || v === 'low') return v;
    return 'low';
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 0.75) return 'high';
    if (value >= 0.4) return 'medium';
    return 'low';
  }
  return 'low';
}

/** 从模型文本里抠出 JSON 对象（宽容代码围栏/前后缀；抠不出 ⇒ null）。 */
export function extractJsonObject(text) {
  const s = String(text ?? '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(s.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 模型结论 → 钩子契约（纯函数，`knownIds` = 本次交给模型的既有应用 id 集）。
 * · `duplicate` 必须是布尔，`matches` 必须是数组——否则算「输出不成形」⇒ null（调用点落 unavailable，
 *   脏值既不放行也不硬拦）；`confidence`/`reason` 缺省宽容（置信缺失 ⇒ low，见 `normalizeConfidence`）。
 * · `application_id` 不在本次清单里的 match 一律丢弃（模型幻觉出来的 id 不许进审计/界面）。
 * @returns {{status:'ok'|'duplicate'|'unavailable', matches:Array, near_matches:Array, reason:string, confidence:string}|null}
 */
export function verdictToContract(parsed, knownIds) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (typeof parsed.duplicate !== 'boolean') return null;
  if (!Array.isArray(parsed.matches)) return null;
  const known = knownIds instanceof Set ? knownIds : new Set(knownIds ?? []);
  const matches = [];
  for (const m of parsed.matches) {
    if (!m || typeof m !== 'object') continue;
    const id = typeof m.application_id === 'string' ? m.application_id.trim() : '';
    if (id === '' || !known.has(id)) continue;
    matches.push({ application_id: id, reason: snippet(m.reason, FIELD_MAX.summary) });
  }
  const confidence = normalizeConfidence(parsed.confidence);
  const reason = snippet(parsed.reason, FIELD_MAX.summary) || '（模型未给出理由）';
  if (parsed.duplicate && confidence !== 'low') {
    return { status: 'duplicate', matches, near_matches: [], reason, confidence };
  }
  if (parsed.duplicate) {
    // 低置信判重：不硬拦也不静默放行（取舍见文件头）——标「待评估」，把线索原样带出去。
    return { status: 'unavailable', pending_evaluation: true, matches, near_matches: matches, reason, confidence };
  }
  return { status: 'ok', matches: [], near_matches: matches, reason, confidence };
}

function unavailable(reason) {
  return { status: 'unavailable', pending_evaluation: true, reason };
}

// ── 生产者 ──────────────────────────────────────────────────────────────────

/**
 * 造 `duplicateCheck` 钩子（`requestTransition` / `decideTransition` 的注入点）。
 *
 * 每 server 构造一次（`http.js` 的 ctx 上挂一份），钩子内每次调用只做：
 * 取 reviewer 绑定 → 读候选/既有清单 → 一次 `chatCompletion` → 契约映射。
 * **永不抛错**：任何失败都收敛成 `{status:'unavailable', ...}` 并记 warn。
 *
 * @param {object} deps
 * @param {{query:Function}} deps.pool
 * @param {object} [deps.config] 读 `llmGatewayAdminUrl` / `llmGatewayUrl`（portal 容器里能到数据面的那个）
 * @param {object} [deps.log=console] 只用 warn（文本已由 llm-chat.js 脱敏）
 * @param {Function} [deps.fetchImpl=fetch] 测试注入点
 * @param {string} [deps.gatewayUrl] 覆盖数据面 base URL（缺省同 coach：`llmGatewayAdminUrl ?? llmGatewayUrl`）
 * @param {number} [deps.timeoutMs] 覆盖超时（单测用短超时钉「不悬挂」）
 * @param {() => Promise<object|null>} [deps.resolveProvider] 覆盖 provider 解析（单测免造全套绑定行）
 */
export function createDuplicateCheck({
  pool, config = {}, log = console, fetchImpl = fetch,
  gatewayUrl, timeoutMs = DUPLICATE_CHECK_TIMEOUT_MS, maxTokens = DUPLICATE_CHECK_MAX_TOKENS,
  resolveProvider = null,
} = {}) {
  const resolve = typeof resolveProvider === 'function'
    ? resolveProvider
    : async () => {
      const r = await pool.query(REVIEWER_SQL);
      const reviewerId = r.rows?.[0]?.id;
      if (!reviewerId) return null;
      return await resolveTitleLlmProvider(pool, reviewerId, {
        gatewayUrl: gatewayUrl ?? config.llmGatewayAdminUrl ?? config.llmGatewayUrl ?? 'http://127.0.0.1:4100',
      });
    };

  return async function duplicateCheck(ctx = {}) {
    const application = ctx.application ?? {};
    const appPool = ctx.pool ?? pool;
    const tag = `app=${application.id ?? '?'}`;
    try {
      const candRes = await appPool.query(CANDIDATE_SQL, [application.id ?? null]);
      const candidate = candRes.rows?.[0] ?? null;
      if (!candidate) return unavailable('候选应用在库里已查不到，无法评估');

      const listRes = await appPool.query(EXISTING_SQL, [application.id ?? null]);
      const existing = listRes.rows ?? [];
      // 没有可比对的既有应用 ⇒ 确定性「不重复」（不是关键词结论——是清单为空）。
      if (existing.length === 0) {
        return { status: 'ok', matches: [], near_matches: [], reason: '平台上没有可比对的既有 idea/project 应用', confidence: 'high' };
      }

      const provider = await resolve();
      if (!provider) {
        log?.warn?.(`[duplicate-check] 平台评审 LLM 绑定不可用（reviewer 服务账号缺活绑定），本次标待评估（${tag}）`);
        return unavailable('平台评审 LLM 未配置（reviewer 服务账号无活绑定）');
      }

      const { text } = await chatCompletion({
        provider,
        messages: [
          { role: 'system', content: DUPLICATE_SYSTEM_PROMPT },
          { role: 'user', content: buildDuplicatePrompt(candidate, existing) },
        ],
        temperature: 0.2,
        maxTokens,
        timeoutMs,
        fetchImpl,
        log,
        logTag: 'duplicate-check',
        logContext: tag,
      });

      const contract = verdictToContract(extractJsonObject(text), new Set(existing.map((a) => a.id)));
      if (!contract) {
        log?.warn?.(`[duplicate-check] 模型输出不成形，按待评估处理（${tag}）`);
        return unavailable('查重模型输出不成形，按待评估处理');
      }
      return contract;
    } catch (err) {
      // llm-chat.js 的错误文本已脱敏；其余（DB 读失败等）也只带 message。本钩子永不抛错。
      log?.warn?.(`[duplicate-check] 评估失败，按待评估处理（${tag}）：${String(err?.message ?? err)}`);
      return unavailable(`查重评估失败（${String(err?.code ?? err?.name ?? 'error')}），按待评估处理`);
    }
  };
}
