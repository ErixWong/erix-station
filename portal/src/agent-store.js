// portal 侧直连 DB 的 TranscriptStore 适配器（agent-api §5.5，issue #1354 切片 0）。
//
// 把 portal 既有的**直连 DB 读/写实现**组合成与 runner `runner/lib/store.js` **同契约**（minus IPC）
// 的 portal TranscriptStore：外部 Agent 执行体（portal executor）与引擎共用同一套 store 面，只是
// 少了「经 IPC 转给 portal」这一跳——portal 进程本身就在 DB 边上，直接打 SQL。
//
// 组合口径（全部复用既有实现，不重造轮子、不复制 SQL 判据）：
//   · 轮账本 + messages/events 两通道 + folds 通道 + dedup 点读 + max round —— `createSessionTranscriptStore(client)`
//     （portal/src/transcript-store.js，与 runner 同一套引擎契约、同一份读法投影）。
//   · 恢复行三件套 —— `createRecoveryRowStore(client)`（portal/src/transcript-store.js 导出，引擎同款幂等 upsert）。
//   · recall —— 见下方 `recall`（直连 DB 简单版）。
//
// 方法面 = erix-agent 0.44 契约面（见 `runner/test/store-contract-surface.js`）：
//   必需 appendRound / load / appendEvent / loadEvents / appendMessage / loadMessages；
//   可选 rawRows 组 loadRawRows、fastPathProbes 组 loadByDedupKey / loadMaxRound、
//   可选 folds 组 appendFold / loadFolds、recovery 三件套；外加 recall。
//   **不含已退役的快照四方法**（markRunState / saveRunState / loadRunState / loadRunStateStatus，
//   #1347 切片 B 起引擎不再调用、契约退役）。
import { createSessionTranscriptStore, createRecoveryRowStore } from './transcript-store.js';

// recall 的读法口径：与 runner `recall(r, fromRound, toRound, pattern)` 同形状（返回文本字符串）。
// portal 的端点级 recall（`portal/src/internal.js#recallTranscript`）是**重型的**——要 container /
// user / claimToken 上下文并查 run 作用域行，签名 `(r, fromRound, toRound, pattern)` 对不上，也不该
// 在直连 store 里拉起子进程。这里按 runner 的语义实现**简单直连版**：读折叠前的原始轮账本
// （复用 `loadRawRows` 的读法，同一份 SQL、不新造判据），按轮区间 `[fromRound, toRound]` 过滤、
// 按 `pattern`（子串）过滤每行的正文文本，返回命中文本拼接串（与 runner 侧 `res.text` 同型）。
function toIntOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 从一条轮记录里抽正文文本：message.content 可以是字符串或 block 数组（只取 text 块）。 */
function roundRecordText(record) {
  const parts = [];
  const pushContent = (content) => {
    if (typeof content === 'string') {
      if (content !== '') parts.push(content);
      return;
    }
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
  };
  const messages = Array.isArray(record?.messages) ? record.messages : [];
  for (const message of messages) pushContent(message?.content);
  // 折叠原文（与 portal recall 的 collectRoundText 同口径）：foldedPayload 的 Message[] 也纳入检索面。
  const folded = Array.isArray(record?.foldedPayload) ? record.foldedPayload : [];
  for (const message of folded) pushContent(message?.content);
  return parts.join('\n');
}

/**
 * 建一个 portal 直连 DB 的 portal TranscriptStore。
 * @param {{query: Function}} client pg 池 / 客户端（与 createSessionTranscriptStore 同一注入面）
 */
export function createAgentStore(client) {
  const transcript = createSessionTranscriptStore(client);
  const recovery = createRecoveryRowStore(client);

  return {
    // ── 轮账本 + 两通道 + folds（直连 transcript-store，引擎同款契约）────────────────
    /**
     * 追加一轮。与 runner 路径的 `normalizeRoundRecord`（runner/lib/ipc.js）同口径推导幂等键：
     * 引擎契约记录可无 `dedupKey`/`roundKey`（ROUND_1 等），而 portal `appendRound` 以 dedupKey 为幂等键
     * ⇒ 这里按 `dedupKey ?? roundKey ?? <key>:round:<round>` 算出键，经 `options.dedupKey` 落列；
     * record 本体原样保真（契约往返逐字一致）。
     */
    appendRound(key, record) {
      const dedupKey = typeof record?.dedupKey === 'string' && record.dedupKey !== ''
        ? record.dedupKey
        : (typeof record?.roundKey === 'string' && record.roundKey !== ''
          ? record.roundKey
          : `${String(key)}:round:${String(Number.isInteger(record?.round) ? record.round : 0)}`);
      // 幂等键交给 appendRound 的 options 落 dedup_key 列，record 原样落盘（不污染记录形状）。
      return transcript.appendRound(key, record, { dedupKey });
    },
    load: (key) => transcript.load(key),
    loadRawRows: (key) => transcript.loadRawRows(key),
    appendEvent: (key, event) => transcript.appendEvent(key, event),
    loadEvents: (key) => transcript.loadEvents(key),
    appendMessage: (key, record) => transcript.appendMessage(key, record),
    loadMessages: (key) => transcript.loadMessages(key),
    appendFold: (key, fold) => transcript.appendFold(key, fold),
    loadFolds: (key) => transcript.loadFolds(key),
    loadByDedupKey: (key, dedupKey) => transcript.loadByDedupKey(key, dedupKey),
    loadMaxRound: (key) => transcript.loadMaxRound(key),

    // ── 恢复行三件套（直连 recovery-rows，引擎同款幂等）─────────────────────────────
    appendRecoveryRow: (key, row) => recovery.appendRecoveryRow(key, row),
    listRecoveryRows: (key) => recovery.listRecoveryRows(key),
    clearRecoveryRows: (key) => recovery.clearRecoveryRows(key),

    // ── recall（直连简单版，见文件头说明）────────────────────────────────────────────
    async recall(key, fromRound = 0, toRound = null, pattern = null) {
      const from = toIntOrNull(fromRound) ?? 0;
      const to = toIntOrNull(toRound);
      const rows = await transcript.loadRawRows(key);
      const needle = pattern === null || pattern === undefined ? null : String(pattern);
      return rows
        .filter((record) => {
          const round = Number(record.round);
          if (!Number.isFinite(round)) return false;
          if (round < from) return false;
          if (to !== null && round > to) return false;
          return true;
        })
        .map((record) => roundRecordText(record))
        .filter((text) => text !== '')
        .filter((text) => needle === null || needle === '' || text.includes(needle))
        .join('\n');
    },
  };
}
