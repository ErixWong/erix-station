// portal/src/coach-judge.js —— 进度教练的「判官」层（issue #974，设计稿 docs/design/coach.md §5）。
//
// 职责边界（S2a，硬约束）：
//   * 只做三件事：拼**证据包**、拼**判官提示词**、发**一次** chat 调用并机械解析。
//     循环 / 闸门 / 投递 / 状态机在 `coach-loop.js`，**不在这里**。
//   * 解析复用 S1 的 `coach.js:parseCoachVerdict`（末行 + 三档），**不许重写、不许改签名**。
//   * 判官调用走 portal 侧唯一出口 `llm-chat.js:chatCompletion`，不在本文件手搓 `fetch`。
//   * **失败不抛**：抛错 / 非 2xx / 超时一律收敛成 `{ verdict:null, advice:'', raw:'', error:'…' }`
//     （设计稿 §5.5：不降级、不静默、由循环层记 `fail_count` / `last_error`）。
//
// 桩（测试 / 真机验收用，不许靠"让模型恰好判 CONTINUE"）：`resolveJudgeStub` 需**两把门同开**才生效：
//   合法的 `COACH_JUDGE_STUB` 值 **且** 显式 `ERIX_COACH_ALLOW_STUB=1`。命中即**不调模型**直接返回固定判定。
// ⚠ 门用显式 allow 旗标而**不是 `NODE_ENV`**（主 agent 裁决，覆盖工单 §3）：容器里 `NODE_ENV=production` 恒真，
//   拿它当门等于「真机验收永远用不了桩」；显式 allow 旗标让生产默认仍拒绝桩、验收时手动开。

import { chatCompletion } from './llm-chat.js';
import { parseCoachVerdict } from './coach.js';

/** 证据包总长上限（8 KB，照 `macro-review.js:43` 的 `MAX_BRIEF_BYTES` 先例）。 */
export const COACH_MAX_BRIEF_BYTES = 8 * 1024;

// 判官的 system 提示词可由管理台覆写（readCoachJudgePrompt，`''` = 跟随下面这份内置默认）；
// 但末行输出契约（OUTPUT_CONTRACT / parseCoachVerdict）固定在本文件，不随这段可配文字变（设计稿 §5.2）。
// ⚠ 下面四句是单测钉子串（工单 §3.1，逐字）：改动这四句的任何一字都会让 coach-loop.test.js 变红。
export const JUDGE_SYSTEM_PROMPT = [
  '你是判定器，不干活，只判定。',
  '你看到的是平台采集的**事实**（会话标题、最近用户轮、最后一条助手正文、最后 run 的终态、git 状态、教练历史）。',
  '默认判 DONE：找不出具体的未完成项就判 DONE。「可以更好」「建议补测试」「还能优化」一律不算活。',
  '判 CONTINUE 必须能说出证据：哪个文件 / 哪条命令 / 哪一项。说不出就判 DONE。',
  '用户明确要求停手或等待确认 ⇒ 判 BLOCKED（交给人，不要替用户决定继续，也不要催）。',
  '不许自己跑工具、不许猜测证据之外的事；只看给到的事实。',
  '输出格式是硬契约，一字不差，且没有任何前后缀、没有 Markdown 代码围栏：',
  '第一行是建议正文（可空，≤120 字，只写"下一步做什么"这一件事）；',
  '第二行是空行；',
  '最后一行是判决行。',
  '最后一行必须是 COACH_VERDICT: 加空格加 DONE|CONTINUE|BLOCKED 之一，且紧邻前一行必须是空行；这一行之后不许再写东西。',
].join('\n');

/** UTF-8 安全截断：退到不切断多字节序列的字节边界，输出字节数必 ≤ maxBytes（半个字符不留，也不补 U+FFFD）。 */
function clipUtf8(s, maxBytes) {
  const buf = Buffer.from(String(s ?? ''), 'utf8');
  if (buf.byteLength <= maxBytes) return { text: buf.toString('utf8'), truncated: false };
  let cut = Math.max(0, maxBytes);
  // UTF-8 续字节是 10xxxxxx（0x80..0xBF）：从 maxBytes 往回退到落在字符首字节边界。
  while (cut > 0 && (buf[cut] & 0xC0) === 0x80) cut -= 1;
  return { text: buf.subarray(0, cut).toString('utf8'), truncated: true };
}

/** 按**字符**截断（证据项各自的上限：用户轮 500、正文 4000，按字面计数，不是字节）。 */
function clipChars(s, n) {
  const str = String(s ?? '');
  return str.length > n ? `${str.slice(0, n)}…` : str;
}

// git 证据 → 可读段落。两种形状都要能表达：
//   `{ light, repos:[{name,dirty,untracked}], partial }`（含 no_repo / covered_by_outer_repo / grey / partial）
//   以及 `null` ⇒ 写「无 git 证据」。⚠ **不许把「没查到」当成「干净」**。
// issue #1276：现在真的会拿到**服务端 DTO**（`gitlight.js#projectGitLightFacts` 的 `repos[]` 列名是
// `repo`/`tracked_count`/`untracked_count`），而旧测试钉的是 `{name,dirty,untracked}`——两套列名都收
// （先试 DTO 名，再退旧名），否则判官看到的永远是 `仓库 ?: dirty=?`。
function renderGit(gitLight) {
  if (gitLight == null || typeof gitLight !== 'object') return '无 git 证据';
  const lines = [`git: light=${gitLight.light ?? '未知'}`];
  if (gitLight.reason) lines.push(`  原因: ${gitLight.reason}`);
  if (gitLight.partial) lines.push('  partial=true（扫描预算耗尽，清单可能不全）');
  const repos = Array.isArray(gitLight.repos) ? gitLight.repos : [];
  if (repos.length === 0) {
    lines.push('  仓库: 无（无仓库 / 被外层仓库覆盖 / 目录不在 / 无 git 可执行 ⇒ 不是「干净」）');
  } else {
    for (const r of repos) {
      const name = r?.repo ?? r?.name ?? '?';
      const dirty = r?.tracked_count ?? r?.dirty ?? '?';
      const untracked = r?.untracked_count ?? r?.untracked ?? '?';
      const bits = [`  仓库 ${name}: dirty=${dirty} untracked=${untracked}`];
      if (r?.light) bits.push(`light=${r.light}`);
      if (r?.reason) bits.push(`reason=${r.reason}`);
      lines.push(bits.join(' '));
    }
  }
  return lines.join('\n');
}

/**
 * 拼证据包（设计稿 §5.1）。返回一段给判官看的纯文本，总长 ≤ {@link COACH_MAX_BRIEF_BYTES}；
 * 超出按字节截断并在尾部标注 `…（已截断）`。
 *
 * @param {object} p
 * @param {string} [p.title] 会话标题
 * @param {string|null} [p.cwd] 工作目录（null ⇒ 直接记「无 git 证据」，由调用方保证 gitLight 也为 null）
 * @param {Array<string|{content:string}>} [p.userTurns] 最近 ≤3 条**用户**轮（各截 500 字，已排除合成轮）
 * @param {string|null} [p.assistantText] 最后一条助手正文（截 4000 字）
 * @param {{termination?:{reason?:string}|null, ended_at?:any}|null} [p.lastRun] 最后 run 的终态与结束时刻
 * @param {object|null} [p.gitLight] getGitLight 的结果或 null
 * @param {object} [p.coach] session_coach 行（读 nudged_day / nudged_day_count / last_verdict / last_advice）
 * @returns {string}
 */
export function buildEvidencePack({ title, cwd, userTurns, assistantText, lastRun, gitLight, coach } = {}) {
  const c = coach || {};
  const parts = [];

  parts.push(`【会话】${title ?? '（无标题）'}`);
  parts.push(`【cwd】${cwd ?? '（无）'}`);

  const turns = (Array.isArray(userTurns) ? userTurns : []).slice(-3);
  if (turns.length === 0) {
    parts.push('【最近用户轮】无');
  } else {
    const turnLines = turns.map((t, i) => {
      // 真实返回形状是 `{messageId, seq, text, source}`（`session-text.js:fetchUserTextTurns`），
      // 不是 `{content}`。两种都收（评审 #1：只认 `content` ⇒ 用户轮全空，判官等于瞎判）。
      const text = typeof t === 'string' ? t : (t?.text ?? t?.content ?? '');
      return `  [${i + 1}] ${clipChars(text, 500)}`;
    });
    parts.push(`【最近 ${turns.length} 条用户轮】\n${turnLines.join('\n')}`);
  }

  const assistantStr = typeof assistantText === 'string'
    ? assistantText
    : (assistantText?.text ?? '');
  parts.push(`【最后助手正文】\n${assistantStr ? clipChars(assistantStr, 4000) : '（无）'}`);

  if (lastRun) {
    const reason = lastRun.termination?.reason ?? lastRun.termination ?? '未知';
    parts.push(`【最后 run】termination.reason=${reason} ended_at=${lastRun.ended_at ?? '未知'}`);
  } else {
    parts.push('【最后 run】无终态 run');
  }

  parts.push(`【git】\n${renderGit(gitLight)}`);

  const todayCount = `${c.nudged_day ?? '（无）'} 已投 ${Number(c.nudged_day_count) || 0} 次`;
  const lastJudge = `上次判定=${c.last_verdict ?? '（无）'} 上次建议=${c.last_advice ? clipChars(c.last_advice, 120) : '（无）'}`;
  parts.push(`【教练历史】今日次数：${todayCount}；${lastJudge}`);

  const joined = parts.join('\n\n');
  const marker = '\n…（已截断）';
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  const { text, truncated } = clipUtf8(joined, COACH_MAX_BRIEF_BYTES - markerBytes);
  return truncated ? `${text}${marker}` : text;
}

// 输出契约（与 JUDGE_SYSTEM_PROMPT 同口径，拼进 user 消息尾，强化末行协议）。
const OUTPUT_CONTRACT = [
  '',
  '请严格按契约输出（建议正文 / 空行 / 判决行），最后一行之后不许再写东西：',
  '<建议正文，可空，≤120 字>',
  '',
  'COACH_VERDICT: DONE|CONTINUE|BLOCKED',
].join('\n');

/** 把证据包与输出契约拼成发给判官的 user 消息。 */
export function buildJudgePrompt(evidence) {
  return `${String(evidence ?? '')}\n${OUTPUT_CONTRACT}`;
}

const STUB_VALUES = new Set(['done', 'continue', 'blocked', 'garbage']);

/**
 * 判定桩：**两把门同开**才返回桩值，否则 `null`（不桩）：
 *   ① `env.COACH_JUDGE_STUB` 是 `done|continue|blocked|garbage` 之一；
 *   ② `env.ERIX_COACH_ALLOW_STUB === '1'`（显式开关，缺省关）。
 * 理由见文件头：**不用 `NODE_ENV` 当门**（容器恒 production 会让真机验收用不了桩）。
 */
export function resolveJudgeStub(env = process.env) {
  const e = env || {};
  if (String(e.ERIX_COACH_ALLOW_STUB ?? '') !== '1') return null; // ② 显式 allow 旗标，缺省关
  const v = String(e.COACH_JUDGE_STUB ?? '').trim().toLowerCase();
  return STUB_VALUES.has(v) ? v : null; // ① 四值合法，其它 ⇒ null
}

/** 桩命中时的返回值（不调模型）：`garbage` ⇒ verdict null。 */
function stubResult(stub) {
  return {
    verdict: stub === 'garbage' ? null : stub,
    advice: `（stub）${stub === 'garbage' ? '未按协议作答' : stub}`,
    raw: 'stub',
    error: null,
  };
}

/**
 * 发**一次**判官 chat 调用并机械解析。
 *
 * @param {object} p
 * @param {object|null} [p.provider] 调用方解析好的 provider（无绑定可为 null：非桩时由 llm-chat 报 `llm_not_configured`）
 * @param {string} p.evidence buildEvidencePack 的证据包
 * @param {Function} [p.fetchImpl=fetch] 注入点（测试假 fetch）
 * @param {number} [p.timeoutMs=20000]
 * @param {object} [p.log=console]
 * @param {object} [p.env=process.env] 桩来源（测试注入）
 * @returns {Promise<{verdict:string|null, advice:string, raw:string, error:string|null}>}
 */
export async function judgeOnce({ provider, evidence, fetchImpl = fetch, timeoutMs = 20_000, log = console, env = process.env, systemPrompt = JUDGE_SYSTEM_PROMPT } = {}) {
  const stub = resolveJudgeStub(env);
  if (stub) return stubResult(stub);

  // `systemPrompt` 可由调用方（管理台覆写）注入，缺省用内置默认；无论传什么，末行输出契约
  // 由 `parseCoachVerdict` + `OUTPUT_CONTRACT` 固定，不受这段文字影响。
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: buildJudgePrompt(evidence) },
  ];
  try {
    const res = await chatCompletion({
      provider, messages, maxTokens: 400, temperature: 0, timeoutMs, fetchImpl, log, logTag: 'coach-judge',
    });
    const raw = res?.text ?? '';
    const { verdict, advice } = parseCoachVerdict(raw);
    return { verdict, advice, raw, error: null };
  } catch (err) {
    // 不抛：只记**错误码 / 一句话**（上游原文可能含密钥回显，llm-chat 已脱敏，这里再截）。
    const error = String(err?.code || err?.message || err || 'judge_failed').slice(0, 200);
    return { verdict: null, advice: '', raw: '', error };
  }
}
