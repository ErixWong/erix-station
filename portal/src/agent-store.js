// portal 侧直连 DB 的 TranscriptStore 适配器（agent-api §5.5，issue #1354 切片 0）。
//
// 把 portal 既有的**直连 DB 读/写实现**组合成与 runner `runner/lib/store.js` **同契约**（minus IPC）
// 的 portal TranscriptStore：外部 Agent 执行体（portal executor）与引擎共用同一套 store 面，只是
// 少了「经 IPC 转给 portal」这一跳——portal 进程本身就在 DB 边上，直接打 SQL。
//
// 组合口径（全部复用既有实现，不重造轮子、不复制 SQL 判据）：
//   · 轮账本 + messages/events 两通道 + folds 通道 + dedup 点读 + max round —— `createSessionTranscriptStore(client)`
//     （portal/src/transcript-store.js，与 runner 同一套引擎契约、同一份读法投影）。
//   · 恢复行三件套 —— `createRecoveryRowStore(client)`（portal/src/recovery-rows.js，引擎同款幂等 upsert）。
//   · recall —— 见下方 `recall`（直连 DB 简单版）。
//
// 方法面 = erix-agent 0.44 契约面（见 `runner/test/store-contract-surface.js`）：
//   必需 appendRound / load / appendEvent / loadEvents / appendMessage / loadMessages；
//   可选 rawRows 组 loadRawRows、fastPathProbes 组 loadByDedupKey / loadMaxRound、
//   可选 folds 组 appendFold / loadFolds、recovery 三件套；外加 recall。
//   **不含已退役的快照四方法**（markRunState / saveRunState / loadRunState / loadRunStateStatus，
//   #1347 切片 D 起引擎不再调用、契约退役）。
import { createSessionTranscriptStore, createRecoveryRowStore } from './transcript-store.js';

// recall 的读法口径：与 runner `recall(r, fromRound, toRound, pattern)` 同形状。
// portal 的端点级 recall（`portal/src/recall.js` 的 `recallTranscript`）是**重型的**——要 container /
// user / claimToken 上下文并起一个回忆子代理，签名 `(r, fromRound, toRound, pattern)` 对不上，也不该
// 在直连 store 里拉起子进程。这里按 runner 的语义实现**简单直连版**：读折叠前的原始轮账本
// （复用 `loadRawRows` 的读法，同一份 SQL、不新造判据），按轮区间 `[fromRound, toRound]` 过滤、
// 按 `pattern`（子串）过滤每行 JSON，返回**文本正文**（runner 侧返回的也是 `res.text` 字符串）。
function toIntOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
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
    appendRound: (key, record) => transcript.appendRound(key, record),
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
        .map((record) => JSON.stringify(record))
        .filter((text) => needle === null || needle === '' || text.includes(needle))
        .join('\n');
    },
  };
}
