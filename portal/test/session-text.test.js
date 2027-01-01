// 单测：portal/src/session-text.js —— transcript 投影取文本的共享读取层（P3 PR②b B1）。
// 隔离约定（docs/testing.md §2.1）：内存 fake pool，不碰真实 DB。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  fetchInputTextByMessageId,
  fetchUserTextTurns,
  fetchRunAssistantText,
} from '../src/session-text.js';
import { createSessionTextHandler, inputTranscriptRow, engineTranscriptRow } from './fake-session-text.js';

const SESSION_ID = '40000000-0000-4000-8000-000000000001';
const RUN_1 = '50000000-0000-4000-8000-000000000001';
const RUN_2 = '50000000-0000-4000-8000-000000000002';

function textPool({ messages = [], transcriptRows = [] } = {}) {
  const handle = createSessionTextHandler({ messages, transcriptRows, sessionId: SESSION_ID });
  const sqls = [];
  return {
    sqls,
    async query(sql, params = []) {
      sqls.push(sql.replace(/\s+/g, ' ').trim());
      const hit = handle(sql, params);
      if (hit) return hit;
      return { rows: [] };
    },
  };
}

const userAnchor = (id, seq, content, runId = RUN_1) => ({
  id, session_id: SESSION_ID, run_id: runId, seq, role: 'user', content, synthetic: false, attachments: [],
});
const assistantAnchor = (id, seq, content, runId = RUN_1) => ({
  id, session_id: SESSION_ID, run_id: runId, seq, role: 'assistant', content, synthetic: false, attachments: [],
});

test('fetchInputTextByMessageId：命中 :input:<messageId> 行取投影正文；未命中返回 null', async () => {
  const pool = textPool({
    messages: [userAnchor('m1', 1, '锚点正文')],
    transcriptRows: [inputTranscriptRow({ sessionId: SESSION_ID, messageId: 'm1', text: 'transcript 正文' })],
  });
  assert.equal(await fetchInputTextByMessageId(pool, { sessionId: SESSION_ID, messageId: 'm1' }), 'transcript 正文');
  assert.equal(await fetchInputTextByMessageId(pool, { sessionId: SESSION_ID, messageId: 'missing' }), null);
  assert.equal(await fetchInputTextByMessageId(pool, { sessionId: SESSION_ID, messageId: '' }), null, '缺 messageId 不发查询');
  assert.ok(pool.sqls.some((s) => s.includes('dedup_key = $2')), '按 dedupKey 单行精确命中（不整会话读）');
});

test('fetchUserTextTurns：升序 / limit / desc 取最新 N 条，正文来源可判定', async () => {
  const messages = [userAnchor('m1', 1, '锚点1'), userAnchor('m2', 2, '锚点2'), userAnchor('m3', 3, '锚点3')];
  const transcriptRows = [
    inputTranscriptRow({ sessionId: SESSION_ID, messageId: 'm1', text: '正文一', round: 1 }),
    inputTranscriptRow({ sessionId: SESSION_ID, messageId: 'm2', text: '正文二', round: 2 }),
    // m3 无 transcript 行 → legacy 兜底
  ];
  const pool = textPool({ messages, transcriptRows });

  const all = await fetchUserTextTurns(pool, { sessionId: SESSION_ID });
  assert.deepEqual(all.map((t) => [t.seq, t.text, t.source]), [
    [1, '正文一', 'transcript'],
    [2, '正文二', 'transcript'],
    [3, '锚点3', 'legacy'],
  ], '投影有证据取 transcript，无证据才 legacy 回退锚点正文');

  const first2 = await fetchUserTextTurns(pool, { sessionId: SESSION_ID, limit: 2 });
  assert.deepEqual(first2.map((t) => t.text), ['正文一', '正文二'], 'limit 取最早 N 条');

  const last2 = await fetchUserTextTurns(pool, { sessionId: SESSION_ID, limit: 2, desc: true });
  assert.deepEqual(last2.map((t) => t.text), ['正文二', '锚点3'], 'desc 取最新 N 条，返回仍按 seq 升序');
});

test('fetchRunAssistantText：按 run 取 assistant 终态正文；无锚点行返回 null', async () => {
  const pool = textPool({
    messages: [assistantAnchor('a1', 2, '锚点答复', RUN_1), assistantAnchor('a2', 4, '别的 run', RUN_2)],
    transcriptRows: [engineTranscriptRow({ sessionId: SESSION_ID, runId: RUN_1, round: 3, assistantText: 'transcript 答复' })],
  });
  const hit = await fetchRunAssistantText(pool, { sessionId: SESSION_ID, runId: RUN_1 });
  assert.equal(hit.text, 'transcript 答复');
  assert.equal(hit.source, 'transcript');

  const legacy = await fetchRunAssistantText(pool, { sessionId: SESSION_ID, runId: RUN_2 });
  assert.deepEqual([legacy.text, legacy.source], ['别的 run', 'legacy'], '该 run 无 transcript 证据 → legacy 兜底');

  assert.equal(await fetchRunAssistantText(pool, { sessionId: SESSION_ID, runId: 'nope' }), null);
});

// ---------------------------------------------------------------------------
// P3 PR②b B2：`messages.content` 降级为锚点行（停写正文）后的读侧语义
// ---------------------------------------------------------------------------

test('P3 PR②b B2：新行 content=\'\' → 读侧仍取 transcript；老行（content 有值）走 legacy 兜底', async () => {
  const pool = textPool({
    messages: [
      userAnchor('new-user', 1, ''),            // B2 之后的新行：锚点无正文
      userAnchor('legacy-user', 3, '老行正文'),  // 迁移 0015/B2 之前入档：锚点仍带正文
    ],
    transcriptRows: [inputTranscriptRow({ sessionId: SESSION_ID, messageId: 'new-user', text: '新行正文', round: 1 })],
  });
  const turns = await fetchUserTextTurns(pool, { sessionId: SESSION_ID });
  assert.deepEqual(turns.map((t) => [t.seq, t.text, t.source]), [
    [1, '新行正文', 'transcript'],
    [3, '老行正文', 'legacy'],
  ], '新行不写正文也不掉文本；兜底只对老数据生效');
});

test('P3 PR②b B2：content=\'\' 且投影无证据 → 空串（新行不报错、不回填假正文）', async () => {
  const pool = textPool({ messages: [userAnchor('m-new', 1, '')], transcriptRows: [] });
  const turns = await fetchUserTextTurns(pool, { sessionId: SESSION_ID });
  assert.deepEqual(turns.map((t) => [t.text, t.source]), [['', 'empty']]);
});

test('P3 PR②b B2 前瞻规则：synthetic=true 的注入行必须仍写正文，run task 取文路径取到锚点正文', async () => {
  // 新口径（coach S2b，docs/design/coach.md §7.2）：`fetchUserTextTurns`（AI 改名上文 / 自动标题
  // 降级链的取数面）按锚点 `synthetic` 过滤——教练督促这类平台替用户说的话**不许**进标题素材、
  // 不算用户原话。但合成行的「写侧必须写正文」约束不能丢：§7.2 两个「不许动」之一是 run task
  // 取文路径 `fetchInputTextByMessageId`（不许过滤）⇒ 改由它继续钉住：写侧若误写空串，这里先给出可诊断的空正文。
  const injected = {
    id: 'judge-1', session_id: SESSION_ID, run_id: RUN_1, seq: 2, role: 'user',
    content: 'judge 方向提示正文', synthetic: true, attachments: [],
  };
  const pool = textPool({
    messages: [injected],
    // 合成行同样有 `:input:<messageId>` 预写轮（postMessage 的 appendUserInputTurn 写），run task 取的就是它。
    transcriptRows: [inputTranscriptRow({ sessionId: SESSION_ID, messageId: 'judge-1', text: 'judge 方向提示正文', round: 2 })],
  });

  const text = await fetchInputTextByMessageId(pool, { sessionId: SESSION_ID, messageId: 'judge-1' });
  assert.equal(text, 'judge 方向提示正文', '合成行正文仍从 run task 取文路径取回（§7.2：该路径不过滤 synthetic）');

  // 反面：`fetchUserTextTurns` 现在按 §7.2 过滤 synthetic ⇒ 同一条合成锚点不再从这条读取面出现。
  const turns = await fetchUserTextTurns(pool, { sessionId: SESSION_ID });
  assert.deepEqual(turns, [], '合成锚点被 fetchUserTextTurns 排除（§7.2：督促文本不进标题素材）');

  // 注：本用例原本还断言「历史上行也保留合成行正文」（fetchConversationTurns）；
  // 该读取点已随 P3 PR③ 文本注入退役而删除，合成行正文约束改由上面的 run task 取文路径继续钉住。
});

// ── issue #346（评审 #948 必修①）：**被取消的 user 锚点不许进文本读取面** ──
// 为什么钉这里：`session-text` 是宏审查（`macro-review` 取「原任务」）与标题生成的取数面。
// 它们不看 run 上下文，但会把 user 轮次**再交给模型**；漏掉这条过滤，一条「起跑前就被取消」
// 的输入会作为「用户的原任务」回灌给 reviewer。
test('#346 session-text：user 锚点查询排除 cancelled_at 非空的行', async () => {
  const seen = [];
  const executor = {
    async query(sql, params) {
      seen.push({ sql: String(sql), params });
      return { rows: [] };
    },
  };
  const { loadTextContext } = await import('../src/session-text.js');
  await loadTextContext(executor, { sessionId: 's1' });
  const userSql = seen.map((q) => q.sql).find((sql) => /role = 'user'/.test(sql));
  assert.ok(userSql, '前提：确实有一条 user 锚点查询');
  assert.match(userSql, /cancelled_at IS NULL/,
    '被取消的 user 锚点必须被排除（否则会作为「用户的原任务」回灌给 reviewer）');
  const transcriptSql = seen.map((q) => q.sql).find((sql) => /transcript_rounds/.test(sql));
  assert.ok(transcriptSql, '前提：账本面也读到了（本格只管锚点面）');
});

// issue #261231-09 评审 cp-2701011020 item3：loadTextContext 走展示行组装 ⇒ 取文面（AI 改名上文 /
// 自动标题 / 宏审查原任务）在 pending 与已物化两态都能取到用户正文（transcript_rounds 为空）。
test('loadTextContext/fetchUserTextTurns：pending 与已物化两态都取到用户正文（#261231-09）', async () => {
  const { createChannelTables, handleTranscriptChannelSql } = await import('./fake-transcript-channels.js');
  const at = () => new Date('2026-01-01T00:00:00.000Z');
  const anchor = { id: 'u1', session_id: SESSION_ID, run_id: RUN_1, seq: 1, role: 'user', synthetic: false, content: '', legacy_content: '', attachments: [], created_at: at(), cancelled_at: null };
  const mkPool = ({ events = [], messages = [] }) => {
    const tables = createChannelTables({ events, messages });
    return {
      async query(sql, params = []) {
        const s = String(sql).replace(/\s+/g, ' ').trim();
        if (s.includes('FROM transcript_events') || s.includes('FROM transcript_messages')) {
          const h = handleTranscriptChannelSql(tables, sql, params, { readRoundRows: () => [] });
          if (h) return h;
        }
        if (s.includes('FROM transcript_rounds')) return { rows: [] };
        if (s.includes('FROM messages')) return { rows: [anchor] };
        return { rows: [] };
      },
    };
  };
  const pendEv = { transcript_key: SESSION_ID, event_key: 'input-pending:u1', kind: 'input-pending', round: null, payload: { extId: 'u1', message: { role: 'user', meta: { source: 'host-input', extId: 'u1' }, content: [{ type: 'text', text: '待办正文' }] } }, ts: '2026-01-01T00:00:00.000Z', append_seq: 1, extra: {} };
  const matRow = { transcript_key: SESSION_ID, ext_id: 'u1', role: 'user', origin: 'host', round: 1, seq: 0, message: { role: 'user', meta: { source: 'host-input', extId: 'u1' }, content: [{ type: 'text', text: '物化正文' }] }, ts: '2026-01-01T00:00:00.000Z', append_seq: 1, extra: {} };
  const pendingTurns = await fetchUserTextTurns(mkPool({ events: [pendEv] }), { sessionId: SESSION_ID });
  assert.ok(pendingTurns.some((t) => /待办正文/.test(t.text)), 'pending 态取到用户正文');
  const matTurns = await fetchUserTextTurns(mkPool({ messages: [matRow] }), { sessionId: SESSION_ID });
  assert.ok(matTurns.some((t) => /物化正文/.test(t.text)), '已物化态取到用户正文');
});
