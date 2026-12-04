// issue #337 切片 A+B：`portal/src/transcript-fold.js` 与**上游真件**逐字段对拍（+ 折叠口径的行为钉）。
//
// 为什么对拍：本站那份折叠是「与上游同源的单一条尺」（先例 `portal/test/transcript-payload.test.js`）。
// 上游实现 `foldMessageRows` 在 `erix-agent/src/store/message-rows.js`，**不在包的 exports 面**里
// （只有 `.` / `./tools` / `./contract-tests`）⇒ 只能按**文件路径** import 发布物里的实体文件。
// 这条 import 本身就是 tripwire：上游挪走/改名那个文件 ⇒ 本文件报错，提示重新核对口径；
// 上游改了折叠口径（比如载体正则、`partOf` 合并规则、无载体时丢分片）⇒ 下面的对拍表红，
// 而不是两把尺各自漂移。
//
// ⚠ **对拍必须显式传 `keyOf`**：站内 record 带 `dedupKey`，而本站 `foldLedgerRecords` 的 `keyOf`
// 有缺省值——一旦缺省口径漂了（比如退化成 `round:<n>`），两边都认不出载体、整表对拍会变成
// 「两份原样返回」的假绿。这里每条 fixture 都传显式 `keyOf`，缺省值另有单独用例钉住。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

import { foldLedgerRecords, foldTranscriptRows, isFoldableMessageRow, MESSAGE_ROW_KIND } from '../src/transcript-fold.js';

const UPSTREAM_PATH = new URL('../../node_modules/erix-agent/src/store/message-rows.js', import.meta.url);
let upstream;
try {
  upstream = await import(UPSTREAM_PATH);
} catch (err) {
  assert.fail(`拿不到上游折叠件 ${UPSTREAM_PATH.pathname}（${err.message}）`
    + ' —— 上游可能挪动/改名了 src/store/message-rows.js，请重新核对本站自实现是否还该存在');
}
const { foldMessageRows } = upstream;

const KEY = 'sess-1';
const keyOf = (record) => record?.dedupKey ?? record?.roundKey ?? '';
const clone = (value) => structuredClone(value);

/**
 * 剥掉消息上的**档案信封**（`ts` 与 0.35.0 的行主键三键 `round_no` / `msg_seq` / `row_key`），
 * 与上游 `withoutJournalTs` 同口径。0.35.0 起折叠会给每条正文盖三键 ⇒ 「正文形状」的逐字段断言
 * 得先剥信封（那些键不是正文身份）；**三键本身另有专门用例钉住**（见下面 `#261127-15` 那一组），
 * 不是这里不assert就没人管。
 */
const withoutEnvelope = (message) => {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return message;
  const rest = { ...message };
  delete rest.ts;
  delete rest.round_no;
  delete rest.msg_seq;
  delete rest.row_key;
  return rest;
};

/** 消息行（引擎写侧形状）：`<key>:msg:<round>:<seq>`。 */
const msg = (round, seq, messages, extra = {}) => ({
  dedupKey: `${KEY}:msg:${round}:${seq}`,
  round,
  kind: MESSAGE_ROW_KIND,
  seq,
  messages,
  ...extra,
});
/** 轮行（载体）：`<key>:engine:round:<n>`；0.23 起**不带** `messages`。 */
const carrier = (round, extra = {}) => ({
  dedupKey: `${KEY}:engine:round:${round}`,
  round,
  response: { stopReason: 'end_turn' },
  ...extra,
});
const userText = (value) => ({ role: 'user', content: [{ type: 'text', text: value }] });
const asstText = (value) => ({ role: 'assistant', content: [{ type: 'text', text: value }] });
const toolUse = (id, name) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] });
const toolResult = (id, content, isError = false) => ({
  role: 'user',
  content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }],
});

/**
 * 对拍表。每条的 `expect` 说明这一条在测什么（`foldable` = 参与折叠的消息行数，
 * `kept` = 折叠后数组长度）。**`foldable > 0` 的条目必须真的减少行数**，否则对拍是空转。
 *
 * ⚠ **链式 `partOf` 的夹具故意不在本表里**（见下面 #341 那一组）：本表是「与上游逐字段一致」的对拍，
 * 而上游 `foldMessageRows` 到今天**仍未解链**（erix-agent #415）⇒ 把链式夹具塞进来会让对拍变成
 * 「要么把本站改回错的那一份、要么放宽对拍」。链式口径由 `#341 链式 partOf…` 那组用例独立钉住，
 * 对拍表**保持上游可比的子集**。
 */
const FIXTURES = [
  {
    name: '单工具轮：一条 assistant 正文 + 一条 tool_result，折回轮行',
    foldable: 2,
    kept: 1,
    records: [
      carrier(1),
      msg(1, 0, [toolUse('c1', 'readFile')]),
      msg(1, 1, [toolResult('c1', 'file body')]),
    ],
  },
  {
    name: '一轮多工具：两个 tool_use 在同一 assistant 消息，两个结果各一条消息',
    foldable: 3,
    kept: 1,
    records: [
      carrier(1),
      msg(1, 0, [{ role: 'assistant', content: [
        { type: 'tool_use', id: 'a', name: 'readFile', input: {} },
        { type: 'tool_use', id: 'b', name: 'readFile', input: {} },
      ] }]),
      msg(1, 1, [toolResult('a', 'A')]),
      msg(1, 2, [toolResult('b', 'B')]),
    ],
  },
  {
    name: '一结果多片：第二条结果用 partOf 指认第一条，拼回**同一条**消息',
    foldable: 3,
    kept: 1,
    records: [
      carrier(1),
      msg(1, 0, [{ role: 'assistant', content: [
        { type: 'tool_use', id: 'a', name: 'readFile', input: {} },
        { type: 'tool_use', id: 'b', name: 'readFile', input: {} },
      ] }]),
      msg(1, 1, [toolResult('a', 'A')]),
      msg(1, 2, [toolResult('b', 'B')], { partOf: `${KEY}:msg:1:1` }),
    ],
  },
  {
    // 主 agent 自己跑变异（拆掉 `row.messages.length === 1` 守卫）时发现 19 条全绿 ⇒ 真覆盖缺口：
    // **没有任何 fixture 走过这条判别支**（上游 `message-rows.js:137` 有同一个守卫）。
    // 分片行带**两条**消息 ⇒ 不满足单消息条件，**不算分片**，正文照排。补上后同一变异恰 1 条红。
    name: '`partOf` 指认了，但分片行带两条消息：不满足单消息条件 ⇒ 不当分片（上游同一支路）',
    foldable: 3,
    kept: 1,
    records: [
      carrier(1),
      msg(1, 0, [asstText('先读')]),
      msg(1, 1, [toolResult('a', 'A')]),
      msg(1, 2, [toolResult('b', 'B'), toolResult('c', 'C')], { partOf: `${KEY}:msg:1:1` }),
    ],
  },
  {
    name: '控制行（`:control:<slot>`）与 seed 行都在场：控制行不是载体、seed 不是载体',
    foldable: 2,
    kept: 3,
    records: [
      { dedupKey: `${KEY}:engine:round:0:seed`, round: 0, messages: [userText('干活')] },
      carrier(1),
      msg(1, 0, [asstText('想一想')]),
      msg(1, 1, [toolResult('x', 'ok')]),
      { dedupKey: `${KEY}:engine:round:1:control:judge-nudge`, round: 1, messages: [userText('（评审）继续')] },
    ],
  },
  {
    name: '`:resume` 载体：`<key>:engine:round:<n>:resume` 也算载体',
    foldable: 1,
    kept: 1,
    records: [
      { dedupKey: `${KEY}:engine:round:2:resume`, round: 2, response: { stopReason: 'end_turn' } },
      msg(2, 0, [asstText('续写')]),
    ],
  },
  {
    name: '宿主默认键载体：`<key>:round:<n>` 也是载体',
    foldable: 1,
    kept: 1,
    records: [
      { dedupKey: `${KEY}:round:3`, round: 3 },
      msg(3, 0, [asstText('宿主键轮')]),
    ],
  },
  {
    name: '无消息行旧账本（0.22 形状）：原样透传，连数组引用都不换',
    foldable: 0,
    kept: 3,
    records: [
      { dedupKey: `${KEY}:engine:round:0:seed`, round: 0, messages: [userText('干活')] },
      { dedupKey: `${KEY}:engine:round:1`, round: 1, messages: [asstText('好的'), toolResult('x', 'ok')] },
      { dedupKey: `${KEY}:input:m-1`, round: 0, roundKey: `${KEY}:input:m-1`, messages: [userText('追问')] },
    ],
  },
  {
    name: '只有分片无载体（分页切在轮中间）：分片原样留着，key 与 round 都不动、内容一字不丢',
    foldable: 2,
    kept: 2,
    records: [
      msg(4, 0, [toolResult('a', 'A')]),
      msg(4, 1, [toolResult('b', 'B')], { partOf: `${KEY}:msg:4:0` }),
    ],
  },
  {
    name: 'seq 缺号乱序：按 seq 升序拼，不按落盘序',
    foldable: 3,
    kept: 1,
    records: [
      carrier(1),
      msg(1, 2, [asstText('第三')]),
      msg(1, 0, [asstText('第一')]),
      msg(1, 1, [asstText('第二')]),
    ],
  },
  {
    name: '非整数 seq：`1.5` / 字符串 `"2"` 都不是可折叠行（谓词要求安全整数）',
    foldable: 1,
    kept: 3,
    records: [
      carrier(1),
      msg(1, 0, [asstText('真消息')]),
      msg(1, 1.5, [asstText('小数 seq')]),
      msg(1, '2', [asstText('字符串 seq')]),
    ],
  },
  {
    name: '空 messages：`messages: []` 不是可折叠行（谓词要求非空）',
    foldable: 1,
    kept: 2,
    records: [
      carrier(1),
      msg(1, 0, [asstText('真消息')]),
      msg(1, 1, []),
    ],
  },
  {
    name: '非消息行但带 seq 与 messages（宿主自有行）：`kind` 不是 message ⇒ 不折',
    foldable: 1,
    kept: 2,
    records: [
      carrier(1),
      msg(1, 0, [asstText('真消息')]),
      { dedupKey: `${KEY}:host:note:1`, round: 1, seq: 1, messages: [userText('宿主备注')] },
    ],
  },
  {
    name: '重复 dedupKey：两行同 key 同 seq 都参与折叠（不静默丢一条）',
    foldable: 2,
    kept: 1,
    records: [
      carrier(1),
      msg(1, 0, [asstText('甲')]),
      msg(1, 0, [asstText('乙')]),
    ],
  },
  {
    name: '跨轮多组：两轮各自折回自己的载体',
    foldable: 3,
    kept: 2,
    records: [
      carrier(1),
      msg(1, 0, [asstText('第一轮')]),
      msg(1, 1, [toolResult('a', 'A')]),
      carrier(2),
      msg(2, 0, [asstText('第二轮')]),
    ],
  },
  {
    name: '无 round 的消息行（无法分组）：不折，原样留着',
    foldable: 2,
    kept: 2,
    records: [
      carrier(1),
      msg(1, 0, [asstText('有轮号')]),
      { dedupKey: `${KEY}:msg:?`, kind: MESSAGE_ROW_KIND, seq: 9, messages: [asstText('无轮号')] },
    ],
  },
];

for (const fixture of FIXTURES) {
  test(`#337 折叠与上游逐字段一致：${fixture.name}`, () => {
    const ours = foldLedgerRecords(clone(fixture.records), { keyOf });
    const theirs = foldMessageRows(clone(fixture.records));
    assert.deepEqual(ours, theirs, '本站折叠输出必须与上游 foldMessageRows 逐字段相同');

    // 非空操作自证：这一条真的折了（或真的原样透传），且行数符合预期。
    const foldable = fixture.records.filter((record) => isFoldableMessageRow(record)).length;
    assert.equal(foldable, fixture.foldable, `${fixture.name}：可折叠行计数`);
    assert.equal(ours.length, fixture.kept, `${fixture.name}：折叠后行数`);
  });
}

test('#337 无可折叠行 ⇒ 返回输入本身（同一个数组引用，不是内容相等的副本）', () => {
  const legacy = clone(FIXTURES.find((fixture) => fixture.foldable === 0).records);
  const snapshot = clone(legacy);
  const folded = foldLedgerRecords(legacy, { keyOf });
  assert.equal(folded, legacy, '0.22 账本必须原样透传（`===` 同一引用）：旧账本逐字节不变是硬要求');
  assert.deepEqual(legacy, snapshot, '原样透传不得改写入参');
});

test('#337 非数组入参原样返回（不抛错，不造新数组）', () => {
  for (const value of [undefined, null, 'x', 42]) {
    assert.equal(foldLedgerRecords(value, { keyOf }), value);
  }
});

test('#337 折叠是纯函数：不改写入参行、也不改入参消息对象', () => {
  const records = clone(FIXTURES.find((fixture) => fixture.name.startsWith('一结果多片')).records);
  const snapshot = clone(records);
  const folded = foldLedgerRecords(records, { keyOf });
  assert.deepEqual(records, snapshot, '入参行必须一个字节都不变');
  // 折出来的载体是**新对象**，原载体行没被就地改写。
  assert.notEqual(folded[0], records[0]);
  assert.equal(records[0].messages, undefined, '原载体行仍不带 messages（未被就地写入）');
});

test('#337 `keyOf` 缺省口径 = `dedupKey ?? roundKey`（与上游 rowKey 同式）', () => {
  const records = clone(FIXTURES.find((fixture) => fixture.name.startsWith('单工具轮')).records);
  const byDefault = foldLedgerRecords(clone(records));
  const explicit = foldLedgerRecords(clone(records), { keyOf });
  assert.deepEqual(byDefault, explicit, '缺省 keyOf 必须与显式 keyOf 同结果（否则对拍是假绿）');

  // roundKey-only 的载体（宿主自有行）也必须认得出来。
  const roundKeyOnly = [
    { roundKey: `${KEY}:round:7`, round: 7 },
    { dedupKey: `${KEY}:msg:7:0`, round: 7, kind: MESSAGE_ROW_KIND, seq: 0, messages: [asstText('宿主键')] },
  ];
  const folded = foldLedgerRecords(clone(roundKeyOnly), { keyOf });
  assert.equal(folded.length, 1);
  assert.deepEqual(folded[0].messages.map(withoutEnvelope), [asstText('宿主键')]);
});

// ============================================================================
// #341（上游 erix-agent #415）：`partOf` 是**链**不是一跳 —— 分片行自己的 key 也必须登记
// ============================================================================
//
// 0.23 写侧（`erix-agent/src/loop/orchestrator.js`）每落一片就 `toolResultRowKey = persistedRowKey`
// （覆盖）⇒ 第 3 个并行工具调用起，`partOf` 指向的是**前一片分片行**，而不是聚合消息的首片。
// 本站 `planFold` 因此也把分片行的 key 登记进 `parts`（映射到它被接进去的那个同一消息下标）⇒
// 链自然解回链头。下面是这条口径的**行为门**；上游那份仍是错的，故这些用例**不与上游对拍**。

/** 一轮 3 个并行 `tool_use` + 3 条 `tool_result` 分片行（第 3 片指第 2 片 = 链）。 */
function chainRecords(ids) {
  const blocks = ids.map((id) => ({ type: 'tool_use', id, name: 'readFile', input: {} }));
  const rows = [carrier(1), msg(1, 0, [{ role: 'assistant', content: blocks }])];
  let previous = '';
  ids.forEach((id, offset) => {
    const seq = offset + 1;
    rows.push(msg(1, seq, [toolResult(id, id.toUpperCase())], previous === '' ? {} : { partOf: previous }));
    previous = `${KEY}:msg:1:${seq}`;
  });
  return rows;
}

/** 同一条轮内的 0.22 聚合形状（折叠的**目标**：一条 assistant + 一条含 N 个 tool_result 的 user）。 */
function aggregateMessages(ids) {
  return [
    { role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name: 'readFile', input: {} })) },
    { role: 'user', content: ids.map((id) => toolResult(id, id.toUpperCase()).content[0]) },
  ];
}

test('#341 链式 partOf（三分片）⇒ 折回恰好 1 条聚合消息（含 3 个 tool_result）', () => {
  const records = chainRecords(['a', 'b', 'c']);
  // 前置：夹具必须真的是链（第 3 片指第 2 片，而不是指首片）。
  const shards = records.filter((record) => typeof record.partOf === 'string');
  assert.deepEqual(shards.map((record) => record.partOf), [`${KEY}:msg:1:1`, `${KEY}:msg:1:2`],
    '前置条件：第 3 片的 partOf 必须指向前一片（链），否则这条用例测不到解链');

  const folded = foldLedgerRecords(clone(records), { keyOf });
  assert.equal(folded.length, 1, '整轮必须折回**恰好 1 条**记录（载体行）');
  const messages = folded[0].messages;
  assert.equal(messages.length, 2, '折叠后必须是 2 条消息（1 assistant + 1 聚合 tool_result），'
    + `实际 ${messages.length} 条：${JSON.stringify(messages.map((message) => message.role))}`);
  const aggregate = messages[1];
  assert.equal(aggregate.role, 'user');
  assert.equal(aggregate.content.length, 3, '聚合消息必须含 3 个 tool_result block');
  assert.deepEqual(aggregate.content.map((block) => block.tool_use_id), ['a', 'b', 'c'], '分片顺序按 seq');
  // 与 0.22 那条聚合消息**逐字段相等**（引擎 `validateMessages` 要求的形状）；先剥 0.35.0 的信封。
  assert.deepEqual(messages.map(withoutEnvelope), aggregateMessages(['a', 'b', 'c']),
    '折叠结果必须与 0.22 的聚合消息逐字段相等（否则 resume 会 invalid_messages）');
});

test('#341 链长 3（四分片）：链上任意一跳都能解回链头', () => {
  const folded = foldLedgerRecords(clone(chainRecords(['a', 'b', 'c', 'd'])), { keyOf });
  assert.equal(folded.length, 1);
  assert.deepEqual(folded[0].messages.map(withoutEnvelope), aggregateMessages(['a', 'b', 'c', 'd']));
});

test('#341 无链夹具输出与改前逐字节相同（sha256 快照）', () => {
  // 快照历史：最初取自「解链之前」的实现（`2970391` 的 `portal/src/transcript-fold.js`）；**0.35.0
  // 已按新口径重算**（行主键三键进了正文 ⇒ 14 条 hash 变了，「无消息行旧账本」与「只有分片无载体」
  // 这两条不折的不变——那两条本身就是「老账本零改写」的旁证）。那是**故意**的口径变更，不是回归。
  // 它是「解链这步只影响链」的**反向判据**：无链夹具里没有任何行的 key 被后来者
  // `partOf` 引用 ⇒ 多登记一个 key 不可能改变输出。
  // 红了怎么办：先确认是不是**故意的口径变更**（那就同步重算快照并在 PR 里说明），否则就是回归。
  const GOLDEN = {
    '单工具轮：一条 assistant 正文 + 一条 tool_result，折回轮行': 'ccac076a7e2abc68c22b934a7fffc28b2280ecc2e11352b420822f8e13b1d490',
    '一轮多工具：两个 tool_use 在同一 assistant 消息，两个结果各一条消息': '63ea10d3c7d9e1b22c228938d2ebad6d42897162c52ff26ed27c2ec72a5a85fb',
    '一结果多片：第二条结果用 partOf 指认第一条，拼回**同一条**消息': '53fded6c24cf503c51ead7c402183b8631b7eb0989b8a87004dbebf65dd217b7',
    '`partOf` 指认了，但分片行带两条消息：不满足单消息条件 ⇒ 不当分片（上游同一支路）': 'c6c7bd81b3bbe9bde4384c3f9df2880301fd523515a94fb4f2b4f05694735ea6',
    '控制行（`:control:<slot>`）与 seed 行都在场：控制行不是载体、seed 不是载体': 'caafa0e2db0297545db6ae3e095e0f265758bc13328e6abf2161fb82f7115703',
    '`:resume` 载体：`<key>:engine:round:<n>:resume` 也算载体': '91442f1057ccdb56fdb81acb2c606fb2935d4fb583fdf8940b6d4eec173ca596',
    '宿主默认键载体：`<key>:round:<n>` 也是载体': 'd644859836c626f19f2a2d87c86319e5364e3d44875f77ca59cd15bd902feb24',
    '无消息行旧账本（0.22 形状）：原样透传，连数组引用都不换': '8641ad9d7ace6d1c543624baf953909540180b45a823e53c80ebc39af8d3e6d0',
    '只有分片无载体（分页切在轮中间）：分片原样留着，key 与 round 都不动、内容一字不丢': '26882a5a6e17c35eac506f45798a74a7c6fd95f0e6ec6a2170f10db64ed392f1',
    'seq 缺号乱序：按 seq 升序拼，不按落盘序': '5b81dcac9b8512e87b2a33650f517dab64a7d2ccf19eb75b2cd2f6fefe60e7c7',
    '非整数 seq：`1.5` / 字符串 `"2"` 都不是可折叠行（谓词要求安全整数）': 'ff35da35cca002fc410705f601f55c942c0ae994802e6bb2604f46d10bc7ab46',
    '空 messages：`messages: []` 不是可折叠行（谓词要求非空）': '12cef40c825c6bd300bb3e167298abe5f5258897965099567ee2ff5dfbdd303f',
    '非消息行但带 seq 与 messages（宿主自有行）：`kind` 不是 message ⇒ 不折': '7c470fd43cba45a54008a8f8145ccf4d3593780167c49afec6c71073eedc564d',
    '重复 dedupKey：两行同 key 同 seq 都参与折叠（不静默丢一条）': '9890c58ff0b14e64bcbff9945e881e4e387164357232e6630ba976f5efe6ce1f',
    '跨轮多组：两轮各自折回自己的载体': 'c7ce4d10e30c211cc1b12e45b2d32c4ad10c8ac7de1e89abf08fe474fa5fffa3',
    '无 round 的消息行（无法分组）：不折，原样留着': 'a25135b61877457ead0b2379a640edaffc7beb6f3ee294134be5f647b73a857d',
  };
  assert.equal(Object.keys(GOLDEN).length, FIXTURES.length, '快照必须覆盖对拍表每一条（否则本条空转）');
  for (const fixture of FIXTURES) {
    const actual = createHash('sha256')
      .update(JSON.stringify(foldLedgerRecords(clone(fixture.records), { keyOf })))
      .digest('hex');
    assert.equal(actual, GOLDEN[fixture.name],
      `「${fixture.name}」折叠输出字节变了（改前快照不符）。实际输出=${JSON.stringify(foldLedgerRecords(clone(fixture.records), { keyOf }))}`);
  }
});

test('#341 源码级哨兵：上游 assembleLogicalMessages 仍未在分片分支登记 key（红了不是回归，是提示撤闸）', () => {
  // ⚠ **红了不是回归，是提示撤闸**：上游 erix-agent #415 修好（在分片分支里、`continue` **之前**就
  // 登记分片行的 key）并升 pin 之后，本站 `assembleLogicalMessages` 里那行「分片行也登记 key」就是
  // 多余的一份 ⇒ 按 `transcript-fold.js` 文件头的撤闸说明把**两份镜像同时**撤掉，并把本条与
  // `runner/test/store-load-fold.test.js` 的同款哨兵按当时的真件重写（先例：§8.28 撤 #283 计时闸）。
  // 锚点：0.35.0 起这段装配逻辑已从 `foldMessageRows` 内联循环**搬进 `assembleLogicalMessages`**
  // ⇒ 本条哨兵跟着搬到这里（判据语义一字未松：仍是「分片分支体内无 `parts.set`、整个装配函数里
  // `parts.set` 恰好一处且在 `continue` 之后」）。
  const source = fs.readFileSync(UPSTREAM_PATH, 'utf8');
  assert.ok(source.includes('export function foldMessageRows'),
    '上游仍应有 foldMessageRows（折叠入口挪走 ⇒ 折叠口径整体重核）');
  const fnStart = source.indexOf('export function assembleLogicalMessages');
  assert.ok(fnStart >= 0,
    '上游 0.35.0 的装配函数 `assembleLogicalMessages` 找不到了（改名/挪文件/搬回去）⇒ 先重核折叠口径再判本条');
  const fnEnd = source.indexOf('\n}\n', fnStart);
  assert.ok(fnEnd > fnStart, '上游 assembleLogicalMessages 的函数体切不出来 ⇒ 形状变了，先重核口径');
  const fnBody = source.slice(fnStart, fnEnd);
  const branchStart = fnBody.indexOf('if (partTargetIndex >= 0 && rowMessages.length === 1) {');
  assert.ok(branchStart >= 0,
    '上游分片分支的形状变了（在 `assembleLogicalMessages` 里找不到 '
    + '`if (partTargetIndex >= 0 && rowMessages.length === 1) {`）⇒ 请重新核对上游折叠口径，并据此决定本闸是否该撤');
  const branchEnd = fnBody.indexOf('continue;', branchStart);
  assert.ok(branchEnd > branchStart, '上游分片分支应仍以 `continue;` 结束');
  const branchBody = fnBody.slice(branchStart, branchEnd);
  assert.doesNotMatch(branchBody, /parts\.set\s*\(/,
    '上游已在分片分支登记 key ⇒ #415 已落地：本站的解链闸该撤了（删两份镜像里那行 parts.set + 文件头注释）');
  // 非空操作自证：整个装配函数里 `parts.set` 仍**恰好一处**，且它在分片分支的 `continue` **之后**。
  const sets = fnBody.match(/parts\.set\s*\(/g) ?? [];
  assert.equal(sets.length, 1,
    '上游 `assembleLogicalMessages` 里 `parts.set` 应恰好一处；数量变了说明口径已动，请重核本闸');
  assert.ok(fnBody.indexOf('parts.set(') > branchEnd,
    '上游唯一的 `parts.set` 必须在分片分支 `continue` 之后（挪到之前 ⇒ #415 已修 ⇒ 该撤闸）');
});

// ============================================================================
// erix-agent 0.35.0（上游 issue #261127-15 / #1013）：行主键三键 + cancel 投影 + 守卫剥信封
// ============================================================================

test('#261127-15 消息行折出的正文盖三键：round_no=row.round、row_key=行 key、msg_seq=轮内 seq', () => {
  const folded = foldLedgerRecords(clone([
    carrier(1),
    msg(1, 0, [asstText('甲')]),
    msg(1, 1, [toolResult('c1', 'A')]),
  ]), { keyOf });
  assert.equal(folded.length, 1);
  assert.deepEqual(folded[0].messages.map((item) => [item.round_no, item.row_key, item.msg_seq]),
    [[1, `${KEY}:msg:1:0`, 0], [1, `${KEY}:msg:1:1`, 1]],
    '三键是上游 `recallEvidence` 的寻址坐标：行号 + 行身份 + 轮内序号');
});

test('#261127-15 轮载体那条坐标系从 MSG_SEQ_CARRIER_BASE（2^31）起，与消息行的轮内 seq 不撞值', () => {
  // 本站折叠路径只把**消息行**交给装配（载体自己的正文不重折），所以载体分支在折叠里不会被触发；
  // 但两份镜像与上游同件，这个分支与常量必须在（上游读侧 `recall_read` 靠它给载体正文编号）。
  const core = fs.readFileSync(new URL('../src/transcript-fold.js', import.meta.url), 'utf8');
  assert.match(core, /export const MSG_SEQ_CARRIER_BASE = 2 \*\* 31;/,
    '载体 `msg_seq` 起点必须与上游同值（2^31）');
  assert.match(core,
    /return Number\.isSafeInteger\(index\)\s*\?\s*\{ round_no: roundNo, row_key: key, msg_seq: MSG_SEQ_CARRIER_BASE \+ index \}/,
    '非消息行（轮载体）取 `MSG_SEQ_CARRIER_BASE + index`，与消息行取 `row.seq` 分成两套坐标系');
});

test('#261127-15 已有三键的消息**不改写**（幂等）：折过的载体与原始消息行两份都在 ⇒ 正文不翻倍、位置不动', () => {
  const stamped = { ...asstText('甲'), ts: '2026-01-01T00:00:00.000Z', round_no: 1, row_key: `${KEY}:msg:1:0`, msg_seq: 0 };
  const records = [
    carrier(1, { messages: [stamped] }),
    msg(1, 0, [asstText('甲')], { ts: '2026-01-01T00:00:00.000Z' }),
  ];
  const folded = foldLedgerRecords(clone(records), { keyOf });
  assert.equal(folded.length, 1, '原始消息行当重复副本丢掉（正文不得拼第二遍）');
  assert.deepEqual(folded[0].messages, [stamped], '载体已有的三键一个字节都不改');
});

test('#261127-15 守卫两侧都剥信封：旧载体没被 stamp 过 ⇒ 升级现场正文不翻倍', () => {
  // 上游 0.35 把守卫的比较从「两侧只剥 `ts`」改成「再剥三键」（`withoutJournalTs`）：旧账本的载体
  // 没被 stamp 过，新折出的消息带三键 ⇒ 不剥就判不等 ⇒ 同一轮正文拼第二遍（#439 同形状）。
  const folded = foldLedgerRecords(clone([
    carrier(1, { messages: [asstText('甲')] }),
    msg(1, 0, [asstText('甲')]),
  ]), { keyOf });
  assert.equal(folded.length, 1, '载体已带这一轮正文 ⇒ 消息行是重复副本');
  assert.deepEqual(folded[0].messages.map(withoutEnvelope), [asstText('甲')]);
  assert.equal(folded[0].messages.length, 1, '没有拼第二遍');
});

test('#261127-15 取不到稳定位置 ⇒ **缺键**（宁可不带也不猜下标）：无 round / 无 key / 消息行无安全整数 seq', () => {
  const folded = foldLedgerRecords(clone([
    carrier(1),
    { round: 1, kind: MESSAGE_ROW_KIND, seq: 0, messages: [asstText('无行 key')] },
  ]), { keyOf });
  assert.equal(folded.length, 1, '没有 key 的消息行照样被折进载体（不能因为缺键就丢正文）');
  const [first] = folded[0].messages;
  assert.equal(first.round_no, undefined, '行 key 取不到 ⇒ 不 stamp 三键');
  assert.equal(first.row_key, undefined);
  assert.equal(first.msg_seq, undefined);
  assert.deepEqual(withoutEnvelope(first), asstText('无行 key'), '正文一字不丢');
});

test('#1013 cancel 标记行：折叠**前**投影成目标行 cancelled:true，标记行自身不吃进输出', () => {
  const folded = foldLedgerRecords(clone([
    carrier(1),
    msg(1, 0, [asstText('甲')]),
    { kind: 'cancel', targetKey: `${KEY}:msg:1:0`, round: 1 },
  ]), { keyOf });
  assert.equal(folded.length, 1, '标记行被吃掉、消息行被吸收 ⇒ 只剩载体');
  assert.equal(JSON.stringify(folded).includes('"cancel"'), false, '输出里不再有 cancel 行');
  assert.equal(folded[0].cancelled, undefined, '目标行是载体而不是消息行时不凭空挂 cancelled');

  const hit = foldLedgerRecords(clone([
    carrier(3, { messages: [asstText('已折好的正文')] }),
    { kind: 'cancel', targetKey: `${KEY}:engine:round:3`, round: 3 },
  ]), { keyOf });
  assert.equal(hit.length, 1, '标记行不吃进输出');
  assert.equal(hit[0].cancelled, true, '目标行（这里是载体行）拿到 cancelled:true');
  // 口径说明（与上游同）：目标是**消息行**时，`cancelled` 挂在该消息行上，而消息行随后被吸收进
  // 载体 ⇒ flag 不单独出现在输出里（上游 `foldMessageRows` 先投影后折叠，同一个形状）。
});

test('#1013 没有 cancel 行 ⇒ 返回入参同一引用（老账本零改写），与「无可折叠行」同一承诺', () => {
  const records = clone(FIXTURES.find((fixture) => fixture.name.startsWith('单工具轮')).records);
  assert.equal(foldLedgerRecords(records, { keyOf }) === records, false, '有可折叠行 ⇒ 本来就要新数组');
  const legacy = clone(FIXTURES.find((fixture) => fixture.name.startsWith('无消息行旧账本')).records);
  assert.equal(foldLedgerRecords(legacy, { keyOf }) === legacy, true, '老账本 ⇒ 同一个数组引用');
});


// ================= 工单 261204-08 R1-1：行级读侧取消投影（不丢 cancelled）=================
// 上游 `foldMessageRows` 是**先用投影副本替换整个 records 数组**再往下走 ⇒ 取消投影天然不丢；本站
// `foldTranscriptRows` 靠下标把正文写回行，所以「有 cancel 标记但走不到 `withRecord`」的两条路径此前会
// 把 `cancelled: true` 丢掉。下面两格各钉一条，另加一条反向钉「无标记 ⇒ 同一数组引用」的既有硬契约。
const rowOf = (record) => ({ record });
const recordOfRow = (row) => row.record;

test('R1-1 行级：有 cancel 标记但**无可折叠行** ⇒ 目标行仍拿到 cancelled:true，其余行逐字段不变', () => {
  const rows = [
    carrier(3, { messages: [asstText('已折好的正文')] }), // 载体（非可折叠消息行）⇒ plan===null
    { kind: 'cancel', targetKey: `${KEY}:engine:round:3`, round: 3 },
  ].map(rowOf);
  const folded = foldTranscriptRows(rows, { recordOf: recordOfRow, keyOf });
  assert.equal(folded.length, 2, '标记行不被吃掉 ⇒ 不丢行');
  assert.equal(folded[0].record.cancelled, true, '目标行（载体）拿到 cancelled:true（此前 plan===null 直接 return rows 会丢）');
  assert.equal(folded[1], rows[1], 'cancel 标记行自身原样穿过（未被改写）');
  assert.deepEqual({ ...folded[0].record, cancelled: undefined },
    { ...rows[0].record, cancelled: undefined }, '除 cancelled 外，目标 record 逐字段不变');
});

test('R1-1 行级：有折叠计划、但目标行**没挂折叠正文** ⇒ 仍带 cancelled:true', () => {
  const rows = [
    carrier(1),
    msg(1, 0, [toolUse('c1', 'readFile')]),
    msg(1, 1, [toolResult('c1', 'body')]),
    carrier(2, { messages: [asstText('二轮已折正文')] }), // 目标：round2 载体，无新正文 ⇒ 走不到 withRecord
    { kind: 'cancel', targetKey: `${KEY}:engine:round:2`, round: 2 },
  ].map(rowOf);
  const folded = foldTranscriptRows(rows, { recordOf: recordOfRow, keyOf });
  const target = folded.find((r) => r.record?.dedupKey === `${KEY}:engine:round:2`);
  assert.ok(target, '目标行（round2 载体）仍在输出里');
  assert.equal(target.record.cancelled, true, '没走 withRecord（无新正文）也要吃到 cancelled:true');
});

test('R1-1 反向：无 cancel 标记且无可折叠行 ⇒ 返回入参**同一数组引用**（老账本零改写契约不破）', () => {
  const legacy = [carrier(1), carrier(2)].map(rowOf); // 无 msg 行、无 cancel ⇒ projected===records 且 plan===null
  assert.equal(foldTranscriptRows(legacy, { recordOf: recordOfRow, keyOf }) === legacy, true,
    '无标记且无可折叠行 ⇒ 必须同一个数组引用（session-view.js:724 钉着的硬契约）');
});
