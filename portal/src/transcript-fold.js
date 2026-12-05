// 消息行读侧折叠 —— issue #337 切片 A+B（erix-agent 0.23.0「一条消息一落盘」的宿主读面）。
//
// 背景（上游 0.23.0 改的是**写侧形状**，本站读侧必须跟着折）：一轮的正文不再写在轮记录上，而是
// 一条消息一成型就落一行 `kind: "message"`（`dedupKey = <key>:msg:<round>:<seq>`，`seq` 轮内从 0
// 递增；一轮多个 `tool_result` 各写一行，用 `partOf` 指认「我是哪条逻辑消息的分片」），轮记录只剩
// 元数据。上游 `store.load()` 在返回前把它们折回轮行（`erix-agent/src/store/message-rows.js`
// 的 `foldMessageRows`），所以**引擎自己的读法（`foldLedgerMessages` / 投影 / resume）看到的仍是
// 「一轮一条记录、记录自带 messages」的老形状**。
//
// 本站漏了这一折：`projectSessionMessages` 把 `transcript_rounds` 的**原始行**逐行喂给
// `projectTranscriptForDisplay`，而 session 作用域行的 `run_id` 恒为 NULL（迁移 0015）⇒ 消息行在
// `session-view.js` 的 `isSessionRound` 守卫处被**整行丢弃**（`<sessionId>:msg:<round>:<seq>` 既不是
// `:round:` 也不是 `:engine:round:` 前缀），轮行又没有 `messages` ⇒ 投影回退 `response.content`，
// 而 `response.content` 只有 assistant 侧的块 ⇒ **工具结果配不上对**：
// 刷新/重开会话后每张工具卡片从 `✓`/`✗` 退化成 `…`（`resultPreview` / `isError` / `executionStatus`
// 三件全丢）。正文没坏、也不重复（上一片 §4.2/§9 实测）。
//
// ===== erix-agent 0.35.0：折叠读侧重写带来的三件事（本单 S3a 同步的就是这三件）=====
// 上游 0.35.0 把 `foldMessageRows` 的内层循环拆开了（装配口径搬进 `assembleLogicalMessages`），本站两份
// 镜像跟着重同步（口径逐字照上游搬，见 `SHARED-FOLD-CORE`）：
//   1. **行主键三键**（`stampRowPosition` / `positionOfRowMessage` / `MSG_SEQ_CARRIER_BASE`）：折出来的每
//      条逻辑消息带**本轮内稳定**的 `round_no`（行号 `row.round`）+ `row_key`（行身份
//      `dedupKey ?? roundKey`，本站经 `keyOf` 注入）+ `msg_seq`（消息行取轮内 `row.seq`，轮载体行取
//      `MSG_SEQ_CARRIER_BASE + index` = 2^31 起，两套坐标系不撞值）——它们是上游 `recallEvidence` 的
//      **寻址坐标**。三条纪律：① **已有三键的消息不改写**（位置是行自己的属性 ⇒ 幂等）；② 行上取不到
//      稳定位置（无 `round` / 无 key / 消息行没有安全整数 `seq`）⇒ **缺键**，宁可不带也不猜下标；
//      ③ 分片行**不**经过 stamp（stamp 只打在该行自己 push 的消息上）。
//   2. **取消标记行投影**（`projectCancelledRows`，上游 issue #1013）：`kind: "cancel"` 且 `targetKey` 是
//      非空字符串的标记行，在折叠**之前**按目标 key 投影成目标行的 `cancelled === true`，标记行自身
//      **不吃进输出**（只记账，不进模型视图）。无标记 ⇒ **返回入参同一引用**（老账本零改写，与「无可
//      折叠行返回入参」同一条承诺）。顺序照上游：先投影、再分组折叠。
//   3. **档案信封剥离**（`withoutJournalTs`）：「该轮载体是不是已经带着这一轮正文」那条守卫（#401 R3）
//      的比较两侧，现在要剥掉 `ts` **以及** `round_no` / `msg_seq` / `row_key`——信封字段不参与正文身份
//      比较，否则升级现场（旧载体没被 stamp 过、新折出的消息带信封）判不等 ⇒ 同一轮正文拼第二遍（与
//      #439 那个 `ts` 事故同一个形状）。
// ⇒ 直接后果：折叠输出的消息**多了信封键** ⇒ `portal/test/transcript-fold.test.js` 的 sha256 字节快照已
//   按 0.35 口径重算（那是**故意**的口径变更，不是回归）；DTO/展示面要不要透出这三件是 **S3b** 的事。
//
// 折叠口径与上游 `foldMessageRows` **逐字同构**（三条，缺一不可；**唯一例外**是下面 `partOf` 条目里
// 那条 #341 解链登记——上游同款缺陷未修，所以本站刻意先走一步）：
//   1. **分组**：按顶层 `round` 分组；组内按 `seq` 升序（`seq` 相同按行序）拼接 `messages`；
//   2. **载体**：拼回该轮的**轮行**——key 以 `:round:<n>` 或 `:round:<n>:resume` 结尾的非消息行
//      （`<key>:engine:round:<n>`、`<key>:round:<n>`、`<key>:engine:round:<n>:resume`）；
//      **载体不在场**（分页切在轮中间、崩溃在轮行落盘之前）⇒ 消息行**原样留在数组里**，一个字节不改：
//      每行各自一条记录（key 与 `round` 都是它自己的，`partOf` 也不合并），**绝不静默丢内容**；
//   3. **老账本原样透传**：整个数组没有可折叠消息行 ⇒ 返回**入参本身**（同一个数组引用、同一批对象），
//      不复制不改写 ⇒ 0.22 及更早的账本（轮行自带 `messages`、没有消息行）读出来逐字节不变。
//
// 两个刻意的设计约束（与上游一致，别自己发明）：
//   · **只有带安全整数 `seq` 且 `messages` 非空的消息行参与折叠**。宿主 `appendUserTurn` 写的
//     `:input:<messageId>` 行**带正文但不带 `kind`**，没有轮内序号也就没有排序依据；更硬的理由是它的
//     幂等判据是「`load()` 里能看见自己那条 dedupKey」——被折叠吸走就会重复追加同一轮追问。
//   · **`partOf`**：一条逻辑消息的分片（一轮多个 `tool_result`）接回它指认的那条消息后面，拼成
//     **同一条**消息 ⇒ 折叠后的 `messages` 与 0.22 那条聚合消息深比较相等（否则恢复上下文会
//     `invalid_messages`：一条 assistant 的 `tool_use` 必须由紧随其后的**那一条** user 消息结清）。
//
// ⚙ **#341 临时闸：`partOf` 是「链」不是「一跳」（上游 erix-agent #415 未修，本站读侧先解链）**。
// 0.23 写侧 `src/loop/orchestrator.js` 每落一片就 `toolResultRowKey = persistedRowKey`（覆盖）⇒
// 第 3 个并行工具调用起，`partOf` 指向的是**前一片分片行**（`msg:1:3 → msg:1:2 → msg:1:1`），而不是
// 聚合消息的首片。上游 `foldMessageRows`（0.35.0 起这段已搬进 `assembleLogicalMessages`）的 `parts` 表
// **只登记非分片行的 key**（分片行在登记前就 `continue`，`parts.set` 落在 `continue` 之后）⇒ 链上第 2 片
// 起查不到目标 ⇒ 被当成**独立消息**排出去，同一轮的聚合 `tool_result`
// 被劈成多条 user 消息（引擎 `foldLedgerMessages` + `validateMessages` 于是 `invalid_messages`，
// resume 永久卡死）。
// 本站修法（与上游 #415 建议一致）：**分片行也把自己的 key 登记进 `parts`，映射到它被接进去的那个
// 同一消息下标** ⇒ 链自然解回链头。判据谓词（`isFoldableMessageRow` / `isRoundCarrier` / 「每轮取
// 行序第一个载体」/「`partOf` 只在单消息行上当分片」）**一字不动**，登记是纯附加。
// 无链的账本（没有分片行的 key 被后来者引用）输出逐字节不变 —— 这是本闸的放行条件，别拿「全绿」当
// 解链生效的证据（`portal/test/transcript-fold.test.js` 有专门的对拍 + 字节快照用例）。
// ⚠ **这是闸，不是永久设计**：上游 #415 落地（`assembleLogicalMessages` 里把 `parts.set` 挪到
// `continue` 之前）**并升 pin 后，本段整体可撤**——撤法 = 删掉 `assembleLogicalMessages` 里那行
// `parts.set(key, partTargetIndex)`（连同本注释），
// 再把 `portal/test/transcript-fold.test.js` 的源码级哨兵用例按当时的真件重写。先例：§8.28 撤 #283
// 计时闸、§8.9 撤 `tree` 根标签收口。**哨兵红了不是回归，是提示撤闸**。
// （0.35.0 实测：`assembleLogicalMessages` 里 `parts.set` 仍在 `continue` **之后** ⇒ **#415 未修，本闸
// 不撤**；两条源码级哨兵的锚点已按 0.35 的真件改到 `assembleLogicalMessages`，判据语义一字未松。）
//
// 为什么本站要自己实现一份而不是 import 上游：`foldMessageRows` **不在包 exports 面**（只有 `.` /
// `./tools` / `./contract-tests`）。本站先例是 `./transcript-payload.js`（同为「与上游同源的单一条尺」），
// 它的做法照抄过来：`portal/test/transcript-fold.test.js` 按**文件路径** import 上游真件做逐字段对拍，
// 上游挪文件/改名/改口径 ⇒ 那边红，而不是两把尺各自漂移。
//
// 挂在哪（**展示面**）：`session-view.js#projectSessionMessages`（咽喉点）。
// **引擎面**另有一份镜像 `runner/lib/transcript-fold.js`（issue #351，FDE 镜像里没有 portal 源码，
// 只能镜像）；两边的 `SHARED-FOLD-CORE` 区间由 `runner/test/store-load-fold.test.js` 逐字节钉住
// ⇒ **改口径必须两边一起改**（单边改必红）。全站喂 `projectTranscriptForDisplay`
// 的两个业务读点（`sessions.js#fetchSession` 的对话流、`session-text.js#projectAnchors`）都过它，
// 一处接线覆盖两个调用方，结构上不会「改了一个漏一个」。
// **故意不折的地方**（各有硬理由，别顺手也折上）：
//   · `transcript-store.js` 的 `load` / `loadByDedupKey` / `loadMaxRound` —— 发消息**预写幂等**面，
//     必须看见自己那条 `:input:` 行（与上游「两个点查探针不折叠」同口径）；
//   · `session-text.js#fetchInputTextByMessageId` —— 按 `dedup_key = <sessionId>:input:<messageId>`
//     **点查单行**，读的是 `appendUserTurn` 写的用户输入行，天生不需要折；
//   · `internal.js#getSessionTranscript`（引擎 resume 取上下文，引擎自己会 `foldLedgerMessages`）与
//     `getTranscript` / `collectRoundText` / `recallTranscript`（run 作用域 legacy，session 行 `run_id`
//     为 NULL ⇒ 新数据不在命中集里）。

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
/** 行级折叠的缺省写法：`transcript_rounds` 行形状（正文在 `row.record.messages` 上）。 */
function defaultWithRecord(row, messages, record) {
  return { ...row, record: { ...record, messages: [...(record.messages ?? []), ...messages] } };
}

/**
 * 剥掉**行主键三键**（`round_no` / `msg_seq` / `row_key`）——只给展示面用。
 *
 * 为何只在这里剥：三键是**引擎侧** `recallEvidence` 的寻址坐标（上游 `store.load()` 口径），而本函数
 * 服务的是会话 DTO 的投影链（`session-view.js#projectSessionMessages`）。展示面的字段面由 DTO 自己
 * 定（要不要透出三件是 **S3b** 的决定），本单只保证「折叠输出在展示面一字不变」⇒ 不拿引擎信封去
 * 翻前端契约。**只剥这三键**：`ts` 从 0.25.0 #439 起就在展示面上，剔 `ts` 才是改产品。
 * 无三键 ⇒ 原样交出（不拷贝）；不改动入参消息对象。
 */
function withoutPositionKeys(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return message;
  const hasKeys = Number.isSafeInteger(message.round_no) || Number.isSafeInteger(message.msg_seq)
    || (typeof message.row_key === 'string' && message.row_key !== '');
  if (!hasKeys) return message;
  const rest = { ...message };
  delete rest.round_no;
  delete rest.msg_seq;
  delete rest.row_key;
  return rest;
}

/**
 * 读侧折叠（DB 行级）：与 `foldLedgerRecords` **同一份计划**（单一真相源），只是把结果写回行。
 * `recordOf` 必须由调用方注入——它要合成 `dedupKey`/`round`（`session-view.js#recordForProjection`
 * 的口径），本模块不复制那套规则，避免两处漂移。
 *
 * 无可折叠行 ⇒ **返回入参本身**（同一数组引用）。
 *
 * ⚠ **取消标记行在行级读侧只投影、不吃掉**（与 record 级 `foldLedgerRecords` 的唯一差别，0.35.0 #1013）：
 * `projectCancelledRows` 会把标记行从输出里**吃掉** ⇒ 数组变短 ⇒ `rows` 下标与 `plan` 下标不再一一对齐
 * （本函数靠下标把正文写回行、靠下标取 `records[index]`）。而标记行既不是可折叠行也不是载体 ⇒ 在计划
 * 里天然原样穿过 ⇒ 这里只做**同下标**的 `cancelled: true` 投影（不丢行）；「被取消的行在会话 DTO 里
 * 怎么呈现」属 S3b（`folded-facts-passthrough` / `session-folds`），本单不代它做决定。
 *
 * @template {{ record?: object, round?: number }} R
 * @param {R[]} rows
 * @param {{ recordOf: (row: R) => any, withRecord?: (row: R, messages: object[], record: any) => R,
 *   keyOf?: (record: any) => string }} options
 * @returns {R[]}
 */
export function foldTranscriptRows(rows, { recordOf, withRecord = defaultWithRecord, keyOf = defaultKeyOf } = {}) {
  if (!Array.isArray(rows)) return rows;
  const records = rows.map((row) => recordOf(row));
  const cancelledKeys = cancelledTargetKeys(records);
  // 无标记 ⇒ 一个字节都不动（老账本零改写）；有标记 ⇒ 只给目标 record 挂 `cancelled`，不下标偏移。
  const projected = cancelledKeys.size === 0 ? records
    : records.map((record) => (record?.kind !== CANCEL_ROW_KIND && cancelledKeys.has(keyOf(record))
      ? { ...record, cancelled: true }
      : record));
  const plan = planFold(projected, keyOf);
  // 把投影落到行上：只有目标 record 被换过（`projected[index] !== records[index]`）才重建该行，
  // 否则原样交出。这是「取消投影在行级读侧不丢」的唯一执行点（0.36 #1013 行级回归，工单 261204-08 R1-1）：
  // 上游 `foldMessageRows` 是**先用投影副本替换整个 records 数组**再往下走 ⇒ 它天然不丢；本站这一份
  // 靠下标把正文写回行，所以下面两条**不走 `withRecord`** 的路径必须各自补上这一步。
  const withProjectedRecord = (index) => (projected[index] === records[index]
    ? rows[index]
    : { ...rows[index], record: projected[index] });
  if (plan === null) {
    // 有 cancel 标记但没有可折叠行 ⇒ 仍要交出投影后的行（否则 `cancelled: true` 丢失）。
    // 无标记 ⇒ `projected === records` ⇒ 一字节都不动 ⇒ **返回入参本身（同一数组引用）**：这是既有
    // 硬契约（`session-view.js:724` 注释 + `session-view-fold` 测试钉着），不许破坏（工单 261204-08 R1-1）。
    if (projected === records) return rows;
    return rows.map((row, index) => withProjectedRecord(index));
  }
  const folded = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (plan.consumed.has(index)) continue;
    const messages = plan.attached.get(index);
    // 这一行没挂折叠正文（`messages === undefined`）也要吃投影：目标行往往是载体行、正文早已在
    // `row.record.messages` 上、这一轮没有新正文要拼回 ⇒ 走不到 `withRecord` ⇒ 不补就是原样返回、`cancelled` 丢。
    folded.push(messages === undefined
      ? withProjectedRecord(index)
      : withRecord(rows[index], messages.map(withoutPositionKeys), projected[index]));
  }
  return folded;
}
