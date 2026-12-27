// T12：子 run 快照宿主行在展示面不可见（不渲染成用户气泡、不抢锚点、不污染取文）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { projectTranscriptForDisplay } from '../src/display-projection.js';
import { projectSessionMessages, userTurnTexts } from '../src/session-view.js';
import { fetchInputTextByMessageId } from '../src/session-text.js';
import { subagentSnapshotDedupKey } from '../src/subagent-snapshot.js';

const SESSION_ID = 'sess-t12';
const RUN_ID = 'run-t12';
const USER_TEXT = '把按钮改成品牌色';
const SNAPSHOT_TEXT = '（运行中子 run 快照）本次运行启动时，本会话有 2 个在跑的子 run：\n- 子 run cr1：已运行 5m 0s\n- 子 run cr2：已运行 40s';

const inputRow = {
  run_id: null,
  transcript_key: SESSION_ID,
  dedup_key: `${SESSION_ID}:input:m1`,
  round: 0,
  created_at: '2026-01-01T00:00:00.000Z',
  record: {
    round: 0,
    dedupKey: `${SESSION_ID}:input:m1`,
    roundKey: `${SESSION_ID}:input:m1`,
    ts: '2026-01-01T00:00:00.000Z',
    messages: [{ role: 'user', content: [{ type: 'text', text: USER_TEXT }] }],
  },
};

const snapshotRow = {
  run_id: null,
  transcript_key: SESSION_ID,
  dedup_key: subagentSnapshotDedupKey(SESSION_ID, RUN_ID),
  round: 0,
  created_at: '2026-01-01T00:00:00.000Z',
  record: {
    round: 0,
    dedupKey: subagentSnapshotDedupKey(SESSION_ID, RUN_ID),
    roundKey: subagentSnapshotDedupKey(SESSION_ID, RUN_ID),
    ts: '2026-01-01T00:00:00.000Z',
    messages: [{ role: 'user', meta: { source: 'subagent-snapshot' }, content: [{ type: 'text', text: SNAPSHOT_TEXT }] }],
  },
};

test('projectTranscriptForDisplay：快照 turn 被打 synthetic + source', () => {
  const turns = projectTranscriptForDisplay([snapshotRow.record]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].meta.synthetic, true, 'meta.source 令投影判 synthetic');
  assert.equal(turns[0].meta.source, 'subagent-snapshot');
});

test('userTurnTexts：快照不是用户原话（空）', () => {
  const turns = projectTranscriptForDisplay([snapshotRow.record]);
  assert.deepEqual(userTurnTexts(turns), [], '快照不得成为标题素材 / 锚点候选');
});

test('projectSessionMessages：快照不渲染成用户气泡、不抢锚点（DTO 恰 1 条 = 用户原文）', () => {
  const projection = projectSessionMessages({
    sessionId: SESSION_ID,
    anchors: [
      { id: 'm1', seq: 1, role: 'user', content: USER_TEXT, run_id: RUN_ID, synthetic: false },
    ],
    userAnchors: [{ id: 'm1', run_id: RUN_ID, seq: 1, anchor_text: USER_TEXT, synthetic: false }],
    transcriptRows: [inputRow, snapshotRow],
  });
  const userMsgs = projection.filter((m) => m.role === 'user');
  assert.equal(userMsgs.length, 1, '快照没有被渲染成第二条用户气泡');
  assert.equal(userMsgs[0].id, 'm1');
  assert.equal(userMsgs[0].content, USER_TEXT, '锚点正文是用户原文，不是快照文本');
  const body = projection.map((m) => m.content ?? '').join('\n');
  assert.ok(!/运行中子 run 快照|delegate list/.test(body), '快照文本没漏进对话正文');
});

test('fetchInputTextByMessageId：有快照行在场时仍取回用户输入原文', async () => {
  const executor = {
    async query(sql, params = []) {
      const dedupKey = params[1];
      const row = [inputRow, snapshotRow].find((x) => x.dedup_key === dedupKey);
      return { rows: row ? [{ round: row.round, dedup_key: row.dedup_key, record: row.record, folded: false, created_at: row.created_at }] : [] };
    },
  };
  const text = await fetchInputTextByMessageId(executor, { sessionId: SESSION_ID, messageId: 'm1' });
  assert.equal(text, USER_TEXT, ':input: 行按 dedupKey 精确命中，与快照行互不干扰');
});
