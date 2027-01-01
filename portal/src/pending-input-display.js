// issue #261231-09（erix-agent 0.44 方案 C）：显示面「刚发未物化 / 已物化」两态的用户输入投影。
//
// 预写改 `mode:"pending"` 后，用户输入不再写 `transcript_rounds` 的 `:input:<messageId>` 轮行：
//   · 引擎物化前——只躺在 `transcript_events` 的 `input-pending` 行；
//   · 引擎物化后——落 `transcript_messages` 通道行（`ext_id = messageId`、`role='user'`、
//     `meta.source='host-input'`，round = 引擎新开的轮）。两条都**不在** `transcript_rounds`。
// 而对话流 DTO / agent-api 历史 / 取文上下文都只读 `transcript_rounds` ⇒ 这两段时间里
// 用户「看不见自己刚说的话」（未物化窗口）或「历史里正文消失」（已物化、轮记录还没落 `:input:`）。
//
// 本件把这两态都造回 `transcript_rounds` 形状的伪行，喂给**展示投影**
// （`projectSessionMessages` / `projectTranscriptForDisplay`），`dedup_key = <session>:input:<extId>`
// 让它按 messageId 精确映射到那条 user 锚点。
//
// 契约红线（与上游 #761 / 评审 cp-2701011020 一致）：
//   · 伪行**只进投影，不进 facts**（`collectTranscriptFacts` 的原料仍是原始 `transcript_rounds` 行）；
//   · 去 `meta`：host-input 消息带 `meta.source` 会被 `projectTranscriptForDisplay` 标 `synthetic:true`
//     ⇒ `userTurnTexts` 跳过 ⇒ 正文为空；去掉 `meta` 复刻旧 `mode:row` 可见形状；
//   · `round` **不得为 null**（`compareTranscriptRows` 把 `Number(null)=0` 排到最前，会把此前的 session
//     轮误归到这条 run）：未物化用 `maxRound+1` 放尾部（与上游 `projectPendingInputs` 同口径），
//     已物化用 messages 行的真实 round；
//   · 每个 extId **只出现一次**：已物化（messages 通道有同 extId 行）⇒ 不再造 pending 伪行；
//     legacy `:input:<extId>` 已在 `transcript_rounds` 里 ⇒ 不再从 messages 通道重复。
//   · 零待办 / 读不动 ⇒ `[]`（调用方零回归，逐字不变）。
import { selectEventRows, selectMessageRows } from './transcript-channels.js';
import { isInputPendingEvent, collectMaterializedExtIds } from 'erix-agent';

/** 伪行：`<session>:input:<extId>` 命名空间 + 去 meta 的 user 消息 + 数值 round + 非可枚举 append_seq。 */
function makeInputRow(sessionId, extId, message, round, createdAt, appendSeq) {
  const dedupKey = `${sessionId}:input:${extId}`;
  // 只留 role + content：去掉 `meta`（含 `source:'host-input'`），否则投影标 synthetic ⇒ userTurnTexts 跳过。
  const shown = { role: 'user', content: message.content };
  const row = {
    run_id: null,
    round,
    dedup_key: dedupKey,
    record: { round, dedupKey, messages: [shown] },
    created_at: createdAt ?? null,
  };
  // 保留权威追加序（cp-2701011054 P2）：同 round 时让输入行在投影里排在同轮 assistant 轮行之前
  //（输入行 append_seq 天然更低）⇒ currentRunId 先被输入行更新、assistant 正文归对 run。
  // 非可枚举挂上（同上游 materializeMessageChannelRow）⇒ compareTranscriptRows 读得到、deepEqual/DTO 看不见。
  if (appendSeq !== undefined && appendSeq !== null) {
    Object.defineProperty(row, 'append_seq', { value: appendSeq, enumerable: false, writable: true, configurable: true });
  }
  return row;
}

/**
 * 两态用户输入 → `transcript_rounds` 形状伪行（喂展示投影；不喂 facts）。
 * @param {{query:(sql:string,params?:any[])=>Promise<any>}} client pool 或事务 client
 * @param {{sessionId:string, transcriptRows?:any[]}} arg
 *   `transcriptRows` = 原始 `transcript_rounds` 行（用来算 maxRound 与 legacy `:input:` 去重）。
 * @returns {Promise<Array<{run_id:null,round:number,dedup_key:string,record:object,created_at:any}>>}
 *   零待办 / 读不动 ⇒ `[]`（调用方零回归，逐字不变）。
 */
export async function collectPendingInputRows(client, { sessionId, transcriptRows = [] } = {}) {
  if (typeof sessionId !== 'string' || sessionId === '') return [];
  const base = Array.isArray(transcriptRows) ? transcriptRows : [];

  let events = [];
  try {
    const r = await selectEventRows(client, { key: sessionId });
    if (Array.isArray(r)) events = r;
  } catch { /* 读不动 ⇒ 空 ⇒ 逐字不变 */ }
  let messages = [];
  try {
    const r = await selectMessageRows(client, { key: sessionId });
    if (Array.isArray(r)) messages = r;
  } catch { /* 读不动 ⇒ 只剩未物化 pending（若有） */ }

  const hasPending = events.some((e) => isInputPendingEvent(e));
  if (!hasPending && messages.length === 0) return [];

  // 已物化的 extId（messages 通道里有行）⇒ pending 不再造伪行（避免与物化真行重复显示）。
  const materialized = new Set(Array.from(collectMaterializedExtIds(messages)));
  // 原始 rounds 里已存在的 `:input:<extId>`（legacy mode:row 预写）⇒ messages 通道不再重复造伪行。
  const coveredInRounds = new Set();
  let maxRound = 0;
  for (const row of base) {
    const r = row?.round;
    if (Number.isSafeInteger(r) && r > maxRound) maxRound = r;
    const key = typeof row?.dedup_key === 'string' ? row.dedup_key
      : (typeof row?.record?.dedupKey === 'string' ? row.record.dedupKey : '');
    const m = key.match(/:input:([^:]+)$/);
    if (m) coveredInRounds.add(m[1]);
  }

  const rows = [];

  // ① 未物化 pending（events 通道）：放尾部 round = maxRound+1（与上游 projectPendingInputs 同口径）。
  for (const ev of events) {
    if (!isInputPendingEvent(ev)) continue;
    const extId = ev?.payload?.extId;
    if (extId === undefined || extId === null) continue;
    const key = String(extId);
    if (materialized.has(key) || coveredInRounds.has(key)) continue;
    const message = ev?.payload?.message;
    if (!message || !Array.isArray(message.content)) continue;
    rows.push(makeInputRow(sessionId, key, message, maxRound + 1, ev.ts ?? null, ev.append_seq));
  }

  // ② 已物化 host-input（messages 通道行）：用真实 round，保留插值顺序；legacy `:input:` 已在 rounds ⇒ 跳过。
  for (const mr of messages) {
    if (mr?.role !== 'user') continue;
    const message = mr.message;
    if (!message || message.meta?.source !== 'host-input') continue;
    const extId = mr.extId ?? message.meta?.extId;
    if (extId === undefined || extId === null) continue;
    const key = String(extId);
    if (coveredInRounds.has(key)) continue;
    if (!Array.isArray(message.content)) continue;
    const round = Number.isSafeInteger(mr.round) ? mr.round : maxRound + 1;
    rows.push(makeInputRow(sessionId, key, message, round, mr.ts ?? null, mr.append_seq));
  }

  return rows;
}
