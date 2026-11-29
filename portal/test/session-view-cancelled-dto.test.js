// issue #346 第③步：对话流 DTO 必须把「删除标记」带到那条 user 消息上（`cancelled: true`），
// 但**绝不在界面侧过滤掉它**——引擎侧的不可见由 `transcript-store.js#readRoundRows` 负责，
// 人仍然要看得见自己说过什么（前端画删除线 + 一行「已取消（未执行）」）。
// 隔离约定（docs/testing.md §2.1）：纯投影函数，不碰 DB（锚点行按 `sessions.js` 那条查询的列形状手搓）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { projectSessionMessages } from '../src/session-view.js';

const SID = 'sess-346';
const anchor = (over = {}) => ({
  id: 'm1', run_id: 'run-1', seq: 3, role: 'user', content: '', synthetic: false,
  attachments: [], cancelled_at: null, created_at: new Date('2026-11-29T00:00:00Z'), ...over,
});
const project = (anchors) => projectSessionMessages({
  sessionId: SID, anchors, userAnchors: [], transcriptRows: [],
});

test('#346 DTO：被标记的 user 锚点 ⇒ `cancelled: true`，且这一条**仍在 messages 数组里**（界面侧不过滤）', () => {
  const out = project([anchor({ cancelled_at: new Date('2026-11-29T00:05:00Z') })]);
  assert.equal(out.length, 1, '被取消的那句必须仍然出现在对话流里（删了 = 吃掉用户资产）');
  assert.equal(out[0].cancelled, true, 'DTO 必须把标记带给前端');
  assert.equal(out[0].role, 'user', '仍是 user 消息（不是助手气泡、不是系统提示条）');
});

test('#346 DTO：未标记 ⇒ 不写 `cancelled` 键（缺席 ≠ false，同 textualized_tool_call 的规矩）', () => {
  const out = project([anchor({ cancelled_at: null })]);
  assert.ok(!('cancelled' in out[0]), `不得写 cancelled 占位，实得键：${Object.keys(out[0]).join(', ')}`);
  // 脏值也不写：只有真被标记（非空）才算被取消。
  const fake = project([anchor({ cancelled_at: undefined })]);
  assert.ok(!('cancelled' in fake[0]), 'cancelled_at=undefined 不得被当成被取消');
});

test('#346 DTO：只给 user 行写标记；同一 run 的 assistant 锚点不许被牵连', () => {
  const out = project([
    anchor({ id: 'm1', role: 'user', seq: 3, cancelled_at: new Date('2026-11-29T00:05:00Z') }),
    anchor({ id: 'm2', role: 'assistant', seq: 4, cancelled_at: null }),
    // 防御面：假如同一个 run 真混进一条带标记的 assistant 行（本路径产生不出），也不许被标成「未执行」。
    anchor({ id: 'm3', role: 'assistant', seq: 5, cancelled_at: new Date('2026-11-29T00:05:00Z') }),
  ]);
  assert.deepEqual(out.map((m) => [m.id, m.cancelled]), [['m1', true], ['m2', undefined], ['m3', undefined]]);
});
