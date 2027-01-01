// issue #261231-09（erix-agent 0.44 方案 C）：显示面「刚发未物化」窗口的 pending 输入投影。
//
// 预写改 `mode:"pending"` 后，用户输入不再写 `transcript_rounds` 的 `:input:<messageId>` 轮行；
// 引擎物化前它只躺在 `transcript_events` 的 `input-pending` 行。对话流 DTO 只读 `transcript_rounds`
// ⇒ 用户刚发、引擎尚未开轮的这段时间会「看不见自己刚说的话」。本件把这些未物化 pending 造回
// `transcript_rounds` 形状的伪行（`dedup_key = <session>:input:<extId>`），喂给**展示投影**
// （`projectSessionMessages` / `projectTranscriptForDisplay`），让它精确映射到那条 user 锚点。
//
// 契约红线（与上游 #761 一致）：伪行**只进投影，不进 facts**（`collectTranscriptFacts` 的原料仍是
// 原始 `transcript_rounds` 行）——引擎事件行不得污染折叠/压缩事实。已物化（messages 通道有同 extId
// 行）⇒ 不造伪行（避免与引擎写下的真行重复显示）。
import { selectEventRows, selectMessageRows } from './transcript-channels.js';
import { isInputPendingEvent, collectMaterializedExtIds } from 'erix-agent';

/**
 * 未物化的 pending 输入 → `transcript_rounds` 形状伪行（喂展示投影；不喂 facts）。
 * @param {{query:(sql:string,params?:any[])=>Promise<any>}} client pool 或事务 client
 * @param {{sessionId:string}} arg
 * @returns {Promise<Array<{run_id:null,round:number|null,dedup_key:string,record:object,created_at:any}>>}
 *   零待办 / 读不动 ⇒ `[]`（调用方零回归，逐字不变）。
 */
export async function collectPendingInputRows(client, { sessionId } = {}) {
  if (typeof sessionId !== 'string' || sessionId === '') return [];
  let eventRows;
  try {
    eventRows = await selectEventRows(client, { key: sessionId });
  } catch {
    return [];
  }
  if (!Array.isArray(eventRows) || !eventRows.some((e) => isInputPendingEvent(e))) return [];
  let messageRows = [];
  try {
    messageRows = await selectMessageRows(client, { key: sessionId });
  } catch {
    messageRows = [];
  }
  const materialized = new Set(Array.from(collectMaterializedExtIds(Array.isArray(messageRows) ? messageRows : [])));
  const rows = [];
  for (const ev of eventRows) {
    if (!isInputPendingEvent(ev)) continue;
    const extId = ev?.payload?.extId;
    if (extId === undefined || extId === null) continue;
    if (materialized.has(String(extId))) continue;
    const message = ev?.payload?.message;
    if (!message || !Array.isArray(message.content)) continue;
    // 去掉 `meta`：pending 事件消息带 `meta.source:'host-input'`，会让 `projectTranscriptForDisplay`
    // 把这一 turn 标成 `synthetic:true` ⇒ `userTurnTexts` 跳过它（宿主输入不算合成）⇒ 正文为空。
    // 旧 mode:row 预写走 `appendUserTurn` 的行腿，消息不带 meta.source ⇒ 投影 `synthetic:false` ⇒ 可见。
    // 伪行只需复刻那个形状：只留 role + content。
    const shown = { role: 'user', content: message.content };
    rows.push({
      run_id: null,
      round: null,
      // `<session>:input:<extId>`：与旧 mode:row 预写的 dedupKey 同形 ⇒ 投影按 messageId 精确映射到那条 user 锚点。
      dedup_key: `${sessionId}:input:${extId}`,
      record: { round: null, dedupKey: `${sessionId}:input:${extId}`, messages: [shown], pending: true },
      created_at: ev.ts ?? null,
    });
  }
  return rows;
}
