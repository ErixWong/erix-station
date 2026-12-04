// 消息行读侧折叠（**runner 侧镜像**）—— issue #351（口径真相源：`portal/src/transcript-fold.js`）
//
// **为什么要有这份镜像**：上游 erix-agent 0.23.0 的「一条消息一落盘」把读侧折叠放在 **store 的 `load()`
// 里**（`store/message-rows.js#foldMessageRows` 由 file/memory 两个内置 store 的 `load()` 调用；
// `host-consumer-contract.md:2405-2409` 与 `:2442`「宿主读账本必须经 `load()`，不要自己重折」），
// 而本站引擎面向的 store 是 `runner/lib/store.js`（HTTP/IPC 版），它过去**直通 portal 原始行**
// ⇒ 引擎从来没经过任何折叠 ⇒ 会话永久 `invalid_messages`（真标本：`:input:` 行插在 `tool_use`
// 与它迟到的 `tool_result` 之间 ⇒ `index 56`；链式 `partOf` ⇒ `index 81`）。
// 折叠口径与 portal 那份**必须同一条尺**，而运行期不能跨包 import：FDE 镜像的 build context 是
// `runner/`（`runner/Dockerfile`），portal 源码不在镜像里。⇒ 镜像 + 机器锁，先例见
// `runner/lib/llm-models.js` 的 `positiveIntOrNull`（与 `portal/src/llm.js` 同名镜像 + 对面测试）。
//
// **两条机器锁**（`runner/test/store-load-fold.test.js`）：
//   1. 下面 `SHARED-FOLD-CORE` 区间的**源码逐字节**与 `portal/src/transcript-fold.js` 的同名区间相同
//      ⇒ 单边改口径必红（漂移只能靠两边一起改）；
//   2. 与**上游真件**（按文件路径 import `node_modules/erix-agent/src/store/message-rows.js`）在
//      「无链账本」上逐字段对拍 ⇒ 上游改口径/挪文件那边红。
//
// ===== erix-agent 0.35.0：折叠读侧重写带来的三件事（与 portal 那份同步重同步）=====
// 上游 0.35.0 把 `foldMessageRows` 的内层循环拆开了（装配口径搬进 `assembleLogicalMessages`），本镜像
// 与 portal 那份一起把下面 `SHARED-FOLD-CORE` 重同步（口径逐字照上游，`portal/src/transcript-fold.js`
// 文件头有同样的三件陈述）：
//   1. **行主键三键**（`stampRowPosition` / `positionOfRowMessage` / `MSG_SEQ_CARRIER_BASE`）：折出的每条
//      逻辑消息带本轮内稳定的 `round_no`（`row.round`）+ `row_key`（`dedupKey ?? roundKey`，经 `keyOf`
//      注入）+ `msg_seq`（消息行取 `row.seq`，轮载体行取 `MSG_SEQ_CARRIER_BASE + index`）——上游
//      `recallEvidence` 的寻址坐标。已有三键不改写（幂等）；取不到稳定位置 ⇒ **缺键**，不猜下标。
//      对引擎的影响：`store.load()` 交出去的消息现在多这三个键，引擎自己也是这么 stamp 的（上游
//      store 的 `load()` 同口径），故 `load()` 与上游 store 仍逐字段相等（对拍用例钉住）。
//   2. **取消标记行投影**（`projectCancelledRows`，上游 #1013）：折叠**之前**把 `kind: "cancel"` 标记行
//      投影成目标行的 `cancelled === true`，标记行自身不吃进输出；无标记 ⇒ 返回入参同一引用（老账本
//      零改写）。本站的取消链路真跑过引擎侧写侧 ⇒ 不投影会把标记行当正文喂给模型。
//   3. **档案信封剥离**（`withoutJournalTs`）：「载体已带这一轮正文」那条守卫比较两侧现在剥掉 `ts`
//      **以及** `round_no` / `msg_seq` / `row_key` ⇒ 升级现场不会因信封差异把同一轮正文拼第二遍。
//
// **#341 解链闸照搬**（分片行也登记自己的 key）：上游 erix-agent #415 **0.35.0 仍未修**（
// `assembleLogicalMessages` 里 `parts.set` 仍在 `continue` 之后）⇒ 这块是**闸**不是设计，
// 上游落地并升 pin 后与 portal 那份**一起撤**（`portal/test/transcript-fold.test.js` 与本文件的源码级
// 哨兵会红提示撤闸；撤闸时两份镜像同时收缩，别只撤一边）。
//
// **挂在哪**：`runner/lib/store.js#load`（引擎 `store.load()` 的唯一实现点，agentd 已把游标翻页
// 的**全量**拉齐 ⇒ 折叠看得见整轮；**不要**接到 portal 分页端点的页内，一轮跨页会漏折，#338 同根）。
// **故意不折**：portal 侧 `transcript-store.js` 的 `load`/`loadByDedupKey`/`loadMaxRound`（发消息
// 预写幂等面要看见自己那条 `:input:` 行）、`session-text.js` 的单行点查——与本模块无关。

import { isDeepStrictEqual } from 'node:util';

// ===== SHARED-FOLD-CORE BEGIN =====
/** 消息行的 `kind` 字面值（上游 `message-rows.js#MESSAGE_ROW_KIND` 同值）。 */
export const MESSAGE_ROW_KIND = 'message';

/** 取消标记行的 `kind` 字面值（上游 `message-rows.js#CANCEL_ROW_KIND` 同值，0.35.0 issue #1013）。 */
export const CANCEL_ROW_KIND = 'cancel';

/**
 * 轮载体消息的 `msg_seq` 起点（上游 `MSG_SEQ_CARRIER_BASE` 同值，issue #261127-15）。
 * 2^31 起，与消息行的轮内 `seq`（实际天花板几百）天然分成两段，两套坐标系不会撞值。
 */
export const MSG_SEQ_CARRIER_BASE = 2 ** 31;

/** 给折出的一条消息补上它那一行的 `ts`（上游 `stampRowTs` 同式，issue #439 A）。 */
function stampRowTs(message, row) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return message;
  if (typeof message.ts === 'string' && message.ts !== '') return message;
  const ts = typeof row?.ts === 'string' ? row.ts : '';
  return ts === '' ? message : { ...message, ts };
}

/**
 * 「这一行的第 `index` 条消息 ↔ 稳定坐标」的映射（上游 `positionOfRowMessage` 同口径，
 * issue #261127-15）。坐标是**本轮内稳定**的三键：
 *   · `round_no` —— 行号 `row.round`；
 *   · `row_key` —— 行身份 `dedupKey ?? roundKey`（本站经 `keyOf` 注入，缺省与上游 `rowKey` 同式）；
 *   · `msg_seq` —— 消息行取行上的轮内序号 `row.seq`；轮载体行取 `MSG_SEQ_CARRIER_BASE + index`。
 * 取不到稳定位置（无 round / 无 key / 消息行没有安全整数 `seq`）⇒ **缺键**（`null`），宁可不带
 * 也不要猜一个下标出来冒充位置。
 */
function positionOfRowMessage(row, index, keyOf) {
  const roundNo = Number.isSafeInteger(row?.round) ? row.round : undefined;
  if (roundNo === undefined) return null;
  const key = keyOf(row);
  if (typeof key !== 'string' || key === '') return null;
  if (row?.kind === MESSAGE_ROW_KIND) {
    return Number.isSafeInteger(row.seq) ? { round_no: roundNo, row_key: key, msg_seq: row.seq } : null;
  }
  return Number.isSafeInteger(index)
    ? { round_no: roundNo, row_key: key, msg_seq: MSG_SEQ_CARRIER_BASE + index }
    : null;
}

/**
 * 把三键盖到折出的一条消息上（上游 `stampRowPosition` 同式）。**幂等靠「已有三键就不改写」**：
 * 上游 0.34 起把位置戳当**档案信封**——位置是行自己的属性（写侧落盘时就定了），谁先 stamp 听谁的。
 * 折叠过的载体再折一次若按下标重算，载体正文的 `msg_seq` 会被改到另一套坐标系 ⇒ 下游拿它做
 * `recallEvidence` 寻址就指错行。缺位置则原样交出（不带该键）。
 */
function stampRowPosition(message, row, index, keyOf) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return message;
  if (Number.isSafeInteger(message.round_no) && Number.isSafeInteger(message.msg_seq)
    && typeof message.row_key === 'string' && message.row_key !== '') return message;
  const position = positionOfRowMessage(row, index, keyOf);
  return position === null ? message
    : { ...message, round_no: position.round_no, row_key: position.row_key, msg_seq: position.msg_seq };
}

/**
 * 去掉消息上的**档案信封**：行级 `ts`（issue #439）与三键 `round_no` / `msg_seq` / `row_key`
 * （issue #261127-15，上游 `withoutJournalTs` 同式）。这些键不是正文身份的一部分 ⇒ 「载体是不是
 * 已经带着这一轮正文」的比较两侧都必须先剥掉，否则升级现场（旧载体没被 stamp 过、新折出的消息
 * 带信封）会判不等 ⇒ 同一轮正文拼第二遍。
 */
function withoutJournalTs(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return message;
  const hasEnvelope = typeof message.ts === 'string'
    || Number.isSafeInteger(message.round_no) || Number.isSafeInteger(message.msg_seq)
    || (typeof message.row_key === 'string' && message.row_key !== '');
  if (!hasEnvelope) return message;
  const rest = { ...message };
  delete rest.ts;
  delete rest.round_no;
  delete rest.msg_seq;
  delete rest.row_key;
  return rest;
}

/** 账本里取消标记行指认的目标 key 集合（上游 `projectCancelledRows` 第一趟的同一判据；行级读侧复用）。 */
function cancelledTargetKeys(records) {
  const targets = new Set();
  for (const record of Array.isArray(records) ? records : []) {
    if (record?.kind === CANCEL_ROW_KIND
      && typeof record.targetKey === 'string' && record.targetKey !== '') {
      targets.add(record.targetKey);
    }
  }
  return targets;
}

/**
 * 取消标记行投影（上游 `projectCancelledRows` 同口径，0.35.0 issue #1013）：**折叠之前**先做。
 * `kind === 'cancel'` 且 `targetKey` 是非空字符串的标记行按目标 key（`dedupKey ?? roundKey`）投影成
 * 目标行上的 `cancelled === true`，标记行**自身不吃进输出**（它只用于记账，不进任何模型视图）。
 * **没有标记行 ⇒ 返回入参本身（同一引用）**：老账本零改写，与「无可折叠行返回入参」同一承诺。
 * 幂等：对输出再跑一次 ⇒ 标记行已被吃掉 ⇒ 集合空 ⇒ 又是同一引用。
 */
function projectCancelledRows(records) {
  if (!Array.isArray(records)) return records;
  const cancelledTargets = cancelledTargetKeys(records);
  if (cancelledTargets.size === 0) return records; // 老账本：同一引用，一个字节都不改
  const projected = [];
  for (const record of records) {
    if (record?.kind === CANCEL_ROW_KIND) continue; // 标记行不吃进输出
    const key = record?.dedupKey ?? record?.roundKey;
    if (key !== undefined && cancelledTargets.has(key)) {
      projected.push({ ...record, cancelled: true });
    } else {
      projected.push(record);
    }
  }
  return projected;
}

/** 可折叠的消息行（上游 `isFoldableMessageRow` 同式；`seq` 与 `round` 一样都是落盘就固定的行坐标）。 */
export function isFoldableMessageRow(record) {
  return record?.kind === MESSAGE_ROW_KIND
    && Number.isSafeInteger(record.seq)
    && Array.isArray(record.messages)
    && record.messages.length > 0;
}

/** 行 key：`dedupKey ?? roundKey`（上游 `rowKey` 同式；非字符串 = 无 key）。 */
function defaultKeyOf(record) {
  const key = record?.dedupKey ?? record?.roundKey;
  return typeof key === 'string' ? key : '';
}

/**
 * 这一行能不能当该轮的载体（正文挂回它身上）。口径见文件头第 2 条：
 * `<…>:round:<n>` 或 `<…>:round:<n>:resume`（后者是 resume 预落盘的轮行）。
 */
function isRoundCarrier(record, round, keyOf) {
  const key = keyOf(record);
  if (typeof key !== 'string' || key === '') return false;
  const suffix = `:round:${String(round)}`;
  return key.endsWith(suffix) || key.endsWith(`${suffix}:resume`);
}

/** 把分片的 content blocks 接到目标消息后面；目标消息是浅拷贝，不改动入参行（上游同式）。 */
function mergePartIntoMessage(target, part) {
  const targetContent = Array.isArray(target.content) ? [...target.content] : [target.content];
  const partContent = Array.isArray(part.content) ? part.content : [part.content];
  return { ...target, content: [...targetContent, ...partContent] };
}

/**
 * 把**已排好序**的账本行拼成「一条逻辑消息一项」（上游 0.35.0 抽出的 `assembleLogicalMessages`
 * 同口径：折叠侧与读侧共用同一份定义，上游的读侧 `recall_read` 逐字模式也走它）。
 * 上游那份的判别顺序：`partOf` 命中已登记首片 **且该行只有一条消息** ⇒ 合片后**立刻** `continue`
 * ⇒ 分片行自己的 key **不**登记进 `parts`（`parts.set` 在 `continue` 之后）。
 *
 * ⚠ **本站在这里故意偏离上游一次**（下面那行 `parts.set(key, partTargetIndex)`）：上游 0.35.0
 * **仍未修 erix-agent #415**，而本站真标本跑过上游不认的链式 `partOf` ⇒ 解链闸照留，撤闸条件见
 * 文件头（两份镜像同时撤，`portal/test` 与 `runner/test` 两条源码级哨兵会红着提示）。
 *
 * @param {any[]} rows 已排序的账本行（同一 `partOf` 组内按 `seq`）
 * @param {(record: any) => string} keyOf 行 key 口径（本站注入，缺省与上游 `rowKey` 同式）
 * @param {(row: any, message: any, index: number) => any} decorateMessage 逐条改写钩子
 *   （折叠侧用它 stamp `ts` 与三键位置；分片**不**经过它，与上游一致）
 * @returns {any[]} 逻辑消息序列（一条逻辑消息一项）
 */
function assembleLogicalMessages(rows, keyOf, decorateMessage) {
  const messages = [];
  /** @type {Map<string, number>} partOf 目标行 key → messages 里的下标 */
  const parts = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const rowMessages = Array.isArray(row?.messages) ? row.messages : [];
    const key = keyOf(row);
    const partOf = typeof row.partOf === 'string' ? row.partOf : '';
    const partTargetIndex = partOf === '' ? -1 : parts.get(partOf) ?? -1;
    if (partTargetIndex >= 0 && rowMessages.length === 1) {
      // 分片：接到它指认的那条消息后面（分片行自身不出现在正文里，也不被 decorate）
      messages[partTargetIndex] = mergePartIntoMessage(messages[partTargetIndex], rowMessages[0]);
      // #341 解链：分片行**自己也登记**进 parts，指向它被接进去的那个同一消息下标。
      // 0.23 写侧把 `partOf` 写成**链**（`orchestrator.js` 里每落一片就 `toolResultRowKey =
      // persistedRowKey`，后一片指前一片）⇒ 不登记的话第 3 片起 `parts.get(partOf)` 落空，
      // 它会被当成一条**独立消息**排出去（同一轮的聚合 `tool_result` 被劈成多条）。
      // 上游 0.35.0 的 `assembleLogicalMessages` 仍然**不**登记（`parts.set` 在 `continue` 之后）
      // ⇒ erix-agent #415 未修，本闸不撤；上游落地并升 pin 后本段与 portal 那份一起撤。
      if (key !== '') parts.set(key, partTargetIndex);
      continue;
    }
    if (key !== '') parts.set(key, messages.length);
    for (let index = 0; index < rowMessages.length; index += 1) {
      messages.push(decorateMessage ? decorateMessage(row, rowMessages[index], index) : rowMessages[index]);
    }
  }
  return messages;
}

/**
 * 折叠计划：哪些行被吸收（`consumed`）、哪个载体接哪批正文（`attached`）。
 * 入参 `rows` 是**已经过 `projectCancelledRows` 投影**的行（下标与调用方一致）。
 * 无可折叠行 / 折完一行都没被吸收 ⇒ `null`（调用方据此返回**投影后的入参**）。
 * @param {any[]} rows
 * @param {(record: any) => string} keyOf
 * @returns {{ consumed: Set<number>, attached: Map<number, object[]> } | null}
 */
function planFold(rows, keyOf) {
  /** @type {Map<number, { carrier: number, rows: number[] }>} */
  const groups = new Map();
  let foldable = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const record = rows[index];
    const round = Number.isSafeInteger(record?.round) ? record.round : undefined;
    if (round === undefined) continue;
    let group = groups.get(round);
    if (group === undefined) {
      group = { carrier: -1, rows: [] };
      groups.set(round, group);
    }
    if (isFoldableMessageRow(record)) {
      foldable += 1;
      group.rows.push(index);
    } else if (group.carrier === -1 && isRoundCarrier(record, round, keyOf)) {
      group.carrier = index;
    }
  }
  if (foldable === 0) return null;

  /** @type {Set<number>} 被吸收（不再单独出现在返回数组里）的行下标 */
  const consumed = new Set();
  /** @type {Map<number, object[]>} 载体行下标 → 折回的正文 */
  const attached = new Map();
  for (const group of groups.values()) {
    if (group.carrier === -1 || group.rows.length === 0) continue; // 无载体：消息行原样留着
    const ordered = [...group.rows].sort((left, right) => (
      (rows[left].seq ?? 0) - (rows[right].seq ?? 0) || left - right
    ));
    for (const index of ordered) consumed.add(index);
    // 装配口径（`partOf` 合片）在 `assembleLogicalMessages` 里，与上游读侧同一份定义；
    // 位置 stamp 与 `ts` 同一处、同一纪律——消息行折进载体也不改位置（行上的 `seq` / 载体行的
    // 下标都不可变），见 `stampRowPosition`。
    const messages = assembleLogicalMessages(
      ordered.map((index) => rows[index]),
      keyOf,
      (row, message, index) => stampRowPosition(stampRowTs(message, row), row, index, keyOf),
    );
    // 守卫（上游 issue #401 R3）：该轮载体**已经带着这一轮的正文**——宿主把折好的载体与原始消息行
    // 都交给了我们，再拼一次就是同一轮正文重复一遍。判据是「折出来的结果与载体现有正文逐字段
    // 深比较相等」，而不是「载体非空」（`…:round:<n>:resume` 载体带的是引擎控制正文，同轮消息行
    // 装的是崩溃轮的正文，那一轮必须照常拼）。比较两侧都剥掉档案信封（`withoutJournalTs`）。
    const carrier = rows[group.carrier];
    const existing = Array.isArray(carrier?.messages) ? carrier.messages : [];
    if (existing.length > 0
      && isDeepStrictEqual(existing.map(withoutJournalTs), messages.map(withoutJournalTs))) continue;
    attached.set(group.carrier, messages);
  }
  if (consumed.size === 0) return null;
  return { consumed, attached };
}

/**
 * 读侧折叠（record 级）：先把取消标记行投影成目标行的 `cancelled: true`（0.35.0 #1013），
 * 再把 `kind: "message"` 行的正文按轮拼回轮行。
 * 无可折叠行 ⇒ **返回投影后的入参本身**（无标记行时就是原数组引用；老账本零改写是硬要求）。
 *
 * @template {{ round?: number, seq?: number, kind?: string, partOf?: string, messages?: object[] }} T
 * @param {T[]} records
 * @param {{ keyOf?: (record: T) => string }} [options] `keyOf` 取行 key（缺省 `dedupKey ?? roundKey`，
 *   与上游同式）。**对拍测试必须显式传**：站内 record 带 `dedupKey`，而一旦缺省口径变了，对拍会
 *   退化成「两边都认不出载体」的假绿。
 * @returns {T[]}
 */
export function foldLedgerRecords(records, { keyOf = defaultKeyOf } = {}) {
  if (!Array.isArray(records)) return records;
  const rows = projectCancelledRows(records); // 折叠之前先投影（上游 `foldMessageRows` 同顺序）
  const plan = planFold(rows, keyOf);
  if (plan === null) return rows;
  const folded = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (plan.consumed.has(index)) continue;
    const record = rows[index];
    const messages = plan.attached.get(index);
    folded.push(messages === undefined
      ? record
      : { ...record, messages: [...(record.messages ?? []), ...messages] });
  }
  return folded;
}
// ===== SHARED-FOLD-CORE END =====

