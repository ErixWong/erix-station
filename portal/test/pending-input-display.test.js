// issue #261231-09 评审 cp-2701011020：展示输入组装（pending-input-display.js）直接单测。
// 覆盖：未物化 pending（events）→ 尾部 round=maxRound+1；已物化 host-input（messages 通道）→ 真实 round；
// 两者都落 `<session>:input:<extId>` 命名空间、去 meta；extId 互斥不重复；legacy `:input:` 已在 rounds ⇒ 不重复；
// 零待办/读不动 ⇒ []。这些正是 P1（物化后正文不丢）/ P2（round 不为 null、不误归属）的机制面。
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectPendingInputRows } from '../src/pending-input-display.js';
import { createChannelTables, handleTranscriptChannelSql } from './fake-transcript-channels.js';

const S = 'sess';

/** 只答 messages / events 两条通道 SQL 的最小 client（其余空 ⇒ 读不到 ⇒ 不影响）。 */
function chPool({ events = [], messages = [] } = {}) {
  const tables = createChannelTables({ events, messages });
  return {
    async query(sql, params = []) {
      const h = handleTranscriptChannelSql(tables, sql, params, { readRoundRows: () => [] });
      if (h) return h;
      return { rows: [] };
    },
  };
}

const ts = (n) => `2026-01-0${n}T00:00:00.000Z`;
// 未物化 pending 事件（events 通道）
const pend = (extId, text, appendSeq) => ({
  transcript_key: S, event_key: `input-pending:${extId}`, kind: 'input-pending', round: null,
  payload: { extId, message: { role: 'user', meta: { source: 'host-input', extId }, content: [{ type: 'text', text }] } },
  invocation_id: null, ts: ts(appendSeq), append_seq: appendSeq, extra: {},
});
// 已物化 host-input（messages 通道行：role 顶层、meta 在 message 里、ext_id）
const matHost = (extId, text, round, appendSeq) => ({
  transcript_key: S, ext_id: extId, role: 'user', origin: 'host', round, seq: 0,
  message: { role: 'user', meta: { source: 'host-input', extId }, content: [{ type: 'text', text }] },
  ts: ts(appendSeq), append_seq: appendSeq, extra: {},
});
// 原始 transcript_rounds 行（喂 maxRound / legacy 去重）
const roundRow = (round, dedupKey) => ({ run_id: 'r', round, dedup_key: dedupKey, record: { round, dedupKey, messages: [] }, created_at: ts(1) });

const textOf = (row) => row.record.messages[0].content.find((c) => c.type === 'text')?.text ?? '';

test('未物化 pending：尾部 round=maxRound+1、dedup 输入命名空间、去 meta', async () => {
  const rows = await collectPendingInputRows(chPool({ events: [pend('m1', '刚发的话', 1)] }), {
    sessionId: S, transcriptRows: [roundRow(3, `${S}:engine:round:3`)],
  });
  assert.equal(rows.length, 1);
  const [r] = rows;
  assert.equal(r.round, 4, 'round = maxRound(3)+1，不是 null（P2）');
  assert.equal(r.record.round, 4, 'record.round 同步');
  assert.equal(r.dedup_key, `${S}:input:m1`, 'dedup 走 <session>:input:<extId>（P1）');
  assert.equal(r.record.messages[0].meta, undefined, '去掉 meta（否则投影标 synthetic 跳过）');
  assert.equal(textOf(r), '刚发的话');
});

test('已物化 host-input（messages 通道 + 空 rounds）：用真实 round，正文不丢', async () => {
  const rows = await collectPendingInputRows(chPool({ messages: [matHost('m2', '已物化的话', 7, 2)] }), {
    sessionId: S, transcriptRows: [roundRow(6, `${S}:engine:round:6`)],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].round, 7, '已物化用 messages 行的真实 round');
  assert.equal(rows[0].dedup_key, `${S}:input:m2`);
  assert.equal(rows[0].record.messages[0].meta, undefined, '同样去 meta');
  assert.equal(textOf(rows[0]), '已物化的话', 'P1：物化后正文仍在（messages 通道）');
});

test('extId 互斥：pending 未物化 + 另一条已物化 ⇒ 各一条、不重复', async () => {
  const rows = await collectPendingInputRows(
    chPool({ events: [pend('m1', '第一条未物化', 1)], messages: [matHost('m1', '第一条(误存)', 5, 1), matHost('m2', '第二条已物化', 8, 2)] }),
    { sessionId: S, transcriptRows: [] },
  );
  // m1 已在 messages 通道（已物化）⇒ 不再造 pending 伪行；只用 messages 那条。
  assert.equal(rows.length, 2, 'm1(物化) + m2(物化)，pending 的 m1 不重复');
  assert.deepEqual(rows.map((r) => r.dedup_key).sort(), [`${S}:input:m1`, `${S}:input:m2`]);
  const m1 = rows.find((r) => r.dedup_key.endsWith(':m1'));
  assert.equal(textOf(m1), '第一条(误存)', 'm1 用 messages 通道正文（已物化优先）');
});

test('同一条 extId：pending 事件 + 同 extId 已物化 ⇒ 只出一次（用 messages）', async () => {
  const rows = await collectPendingInputRows(
    chPool({ events: [pend('m1', 'pending正文', 1)], messages: [matHost('m1', '物化正文', 9, 2)] }),
    { sessionId: S, transcriptRows: [] },
  );
  assert.equal(rows.length, 1, '同一 extId 只出现一次');
  assert.equal(rows[0].round, 9, '取已物化的真实 round');
  assert.equal(textOf(rows[0]), '物化正文');
});

test('legacy `:input:<extId>` 已在 transcript_rounds ⇒ 不再从 messages 通道重复', async () => {
  const rows = await collectPendingInputRows(
    chPool({ messages: [matHost('m1', '通道正文', 4, 1)] }),
    { sessionId: S, transcriptRows: [roundRow(4, `${S}:input:m1`)] },
  );
  assert.deepEqual(rows, [], 'legacy 输入行已在 rounds ⇒ 不重复造伪行');
});

test('零待办（无 pending 事件、无 host-input 消息）⇒ []，逐字不变', async () => {
  const rows = await collectPendingInputRows(
    chPool({ messages: [{ transcript_key: S, ext_id: 'x', role: 'assistant', round: 1, seq: 0, message: { role: 'assistant', content: [] }, append_seq: 1 }] }),
    { sessionId: S, transcriptRows: [roundRow(1, `${S}:engine:round:1`)] },
  );
  assert.deepEqual(rows, [], '非 host-input 用户消息/无 pending ⇒ 不产伪行');
});

test('读不动（通道查询抛）⇒ []，不抛给调用方', async () => {
  const boom = { async query() { throw new Error('channel down'); } };
  const rows = await collectPendingInputRows(boom, { sessionId: S, transcriptRows: [roundRow(2, `${S}:engine:round:2`)] });
  assert.deepEqual(rows, []);
});
