// @ts-check
// issue #1347 切片 C（erix-agent 0.44）：折叠事实**独立通道** `transcript_folds` 的 portal 写读件。
//
// 与 `transcript-channels.js`（messages / events）同纪律：形状守卫 + 幂等 SQL + 读回 12 列形状 +
// 未知顶层键进 `extra`（缺席不造键）。两点不同：
//   ① `seq` 由 store 分配（调用方给了也不信），分配跑在**同一临界区**里（advisory 锁 + 单事务）：
//      读「通道 ∪ 轮记录 foldedFacts」合并集播种 → 同 `foldId` 已入账 ⇒ 返回既有行不新增 → 否则
//      合并集最大 `seq + 1` 严格递增。轮记录读不动 ⇒ **fail-closed** 抛错（宁可不落也不发可能已占用的号）。
//   ② 返回形状是**落账整行**（含分配 `seq`），不是 `{inserted}`（对齐上游 `appendFold`）。
//
// 列集合 = 上游 `src/store/folds.js#FOLD_RECORD_COLUMNS` 的**十二列**，**无 origin/source/strategy**
// （0.44 折叠记录里没有来源三键 ⇒ 读侧投影不得伪造它们）。`description` 是正文本体，旧机械折行首行的
// 哨兵由读侧剥（`decodeFoldTextSentinel`，逐字移植上游 `fold-record.js`）。
import { createHash } from 'node:crypto';

/** 十二列已知字段（写侧列清单，也是「未知顶层字段」的补集）。写法同 transcript-channels：split 免撞守卫。 */
export const FOLD_ROW_COLUMNS = Object.freeze(
  'runId seq foldId cutRound cutMsgSeq fromRound rounds title description tokensBefore tokensAfter createdAt'.split(' '),
);

const PG_INT_MAX = 2147483647; // 有界整数列的上界（PG integer）

function describeValue(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/** 一个「行」的通用整数校验：给（非 undefined/null）时须为非负安全整数且在 PG integer 上界内。 */
function optionalNonNegInt(value, field) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > PG_INT_MAX) {
    return `${field} 若给须为非负安全整数（PG integer 上界内），实得 ${JSON.stringify(value)}`;
  }
  return null;
}

/**
 * folds 行的**入参形状守卫**（`appendFold` 的实现前置）。命中返回问题串，`null` ⇒ 通过。
 *   · 行必须是对象（非 null、非数组）；
 *   · `seq` 由 store 分配：调用方给了也不信（不校验、后面直接覆盖）；
 *   · `foldId` 若给须为非空字符串（幂等键，重投去重全靠它）；
 *   · `cutRound` 若给须为非负安全整数（PG integer 内）——切点是投影定位的主要锚；
 *   · 可选数值列（cutMsgSeq/fromRound/rounds/tokensBefore/tokensAfter）给时须安全整数（tokens 允许 0）；
 *   · `title`/`description`/`createdAt` 给时须字符串（`description` **空串保留**，与「absent」区分）；
 *   · 保留键 `extra` 拒（与 messages/events 同纪律）。
 * @param {any} fold
 * @returns {string|null}
 */
export function foldRowWriteProblem(fold) {
  if (fold === null || typeof fold !== 'object' || Array.isArray(fold)) {
    return `fold 必须为对象，实为 ${describeValue(fold)}`;
  }
  if ('extra' in fold) return 'fold 不得自带保留键 "extra"';
  if (fold.foldId !== undefined && fold.foldId !== null) {
    if (typeof fold.foldId !== 'string' || fold.foldId === '') {
      return `fold.foldId 若给须为非空字符串，实得 ${describeValue(fold.foldId)}`;
    }
  }
  const cut = optionalNonNegInt(fold.cutRound, 'fold.cutRound');
  if (cut) return cut;
  for (const field of ['cutMsgSeq', 'fromRound', 'rounds', 'tokensBefore', 'tokensAfter']) {
    const problem = optionalNonNegInt(fold[field], `fold.${field}`);
    if (problem) return problem;
  }
  for (const field of ['title', 'description', 'createdAt']) {
    if (fold[field] !== undefined && fold[field] !== null && typeof fold[field] !== 'string') {
      return `fold.${field} 若给须为字符串，实得 ${describeValue(fold[field])}`;
    }
  }
  return null;
}

/** 行里既非已知列、也非 `extra` 本身的顶层键 ⇒ `extra` 列内容（与 transcript-channels 同口径）。 */
export function unknownFoldTopLevelFields(row) {
  const known = new Set([...FOLD_ROW_COLUMNS, 'extra']);
  const extra = {};
  for (const [field, value] of Object.entries(row ?? {})) {
    if (known.has(field)) continue;
    if (value === undefined) continue; // 与 JSON.stringify 同取舍：undefined 的键不落盘
    extra[field] = value;
  }
  return extra;
}

/** 把一条 DB fold 行拼回写侧的 12 列形状（NULL 列不写键、`extra` 摊平、`runId` = transcript_key）。 */
export function mapFoldRow(r) {
  const extra = r.extra && typeof r.extra === 'object' && !Array.isArray(r.extra) ? r.extra : {};
  /** @type {Record<string, any>} */
  const row = { ...extra, runId: r.transcript_key, seq: Number(r.seq) };
  if (r.fold_id !== null && r.fold_id !== undefined) row.foldId = r.fold_id;
  if (r.cut_round !== null && r.cut_round !== undefined) row.cutRound = Number(r.cut_round);
  if (r.cut_msg_seq !== null && r.cut_msg_seq !== undefined) row.cutMsgSeq = Number(r.cut_msg_seq);
  if (r.from_round !== null && r.from_round !== undefined) row.fromRound = Number(r.from_round);
  if (r.rounds !== null && r.rounds !== undefined) row.rounds = Number(r.rounds);
  if (r.title !== null && r.title !== undefined) row.title = r.title;
  if (r.description !== null && r.description !== undefined) row.description = r.description;
  if (r.tokens_before !== null && r.tokens_before !== undefined) row.tokensBefore = Number(r.tokens_before);
  if (r.tokens_after !== null && r.tokens_after !== undefined) row.tokensAfter = Number(r.tokens_after);
  if (r.created_at !== null && r.created_at !== undefined) row.createdAt = r.created_at;
  return row;
}

// ── `seq` 分配器（上游 `createFoldIdentityAllocator` + `nextFoldSeq` + `seedFoldAllocator` 的等价件）──
// 只用到「foldId → 首次号」的幂等 + 「已见最大 seq + 1」的严格递增两面；内容身份用于无 foldId 的登记。

/** 分配器是否已登记该 foldId 的内部访问符号（`assigned` map 挂在它上，供 `allocateFoldSeq` 探幂等）。 */
const _assignedSym = Symbol('assigned');


/** 折叠行的内容身份（无 foldId 时登记 `seq` 用；有 foldId 时以 foldId 为键，不走这里）。 */
function foldIdentityKey(fold) {
  if (typeof fold?.foldId === 'string' && fold.foldId !== '') return `id:${fold.foldId}`;
  if (typeof fold?.fingerprint === 'string' && fold.fingerprint !== '') return `fp:${fold.fingerprint}`;
  const identity = [fold?.from ?? null, fold?.to ?? null, fold?.text ?? ''];
  if (identity[0] === null && identity[1] === null && identity[2] === '') {
    identity.push(fold?.seq ?? null, fold?.round ?? fold?.cutRound ?? null, fold?.rounds ?? null,
      fold?.description ?? '');
  }
  return `h:${createHash('sha256').update(JSON.stringify(identity), 'utf8').digest('hex').slice(0, 16)}`;
}

// 轮记录 foldedFacts 播种口径见 factsFromRoundRecords + createSeqAllocatorWithAssigned.seed（下方）。

/** 轮记录数组里取出 foldedFacts 的 `{seq, foldId}`（合并播种口径；非对象跳过）。 */
function factsFromRoundRecords(roundRecords) {
  /** @type {Array<{seq?:number, foldId?:string}>} */
  const out = [];
  for (const rec of Array.isArray(roundRecords) ? roundRecords : []) {
    const facts = rec?.foldedFacts ?? rec?.record?.foldedFacts;
    if (facts && typeof facts === 'object' && !Array.isArray(facts)) out.push(facts);
  }
  return out;
}

/** fail-closed：轮记录读不动 ⇒ 不许退回「只播通道」（会发出可能已占用的 seq）。 */
class FoldSeedUnavailableError extends Error {
  constructor(runId, cause) {
    super(`appendFold(${String(runId)}): 读不动轮记录的 foldedFacts，无法安全分配 folds.seq（fail-closed）`);
    this.name = 'FoldSeedUnavailableError';
    this.code = 'fold_seed_unavailable';
    this.cause = cause;
  }
}

/**
 * 写一条折叠行（`appendFold` 的实现）。自持**会话级** advisory 锁（不要求调用方已开事务；同事务里调用也成立），
 * 读播种 + 落行同临界区。
 * 返回落账的整行（12 列形状，含分配 `seq`）。同 `foldId` 已入账 ⇒ 返回既有行、不新增。
 * @param {{query:(sql:string,params?:any[])=>Promise<any>}} client 事务绑定的 client / 连接
 * @param {{runId?:string, key:string, fold:object}} input
 * @returns {Promise<object>}
 */
export async function insertFoldRow(client, { key, fold }) {
  // 同 key 并发串行化：**会话级** advisory 锁 + finally 解锁。
  // 为什么不用 `pg_advisory_xact_lock`：进程内 store 适配器（`createSessionTranscriptStore`）拿到的
  // client 不一定在事务里（`appendUserTurn` 的预写 client 在事务里，但 `appendFold` 的调用方未必），
  // 非事务下 xact 锁随单条 SELECT 立即释放、并发窗口照旧。会话级锁两种调用面都成立，解锁放 finally。
  await client.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
  try {
    return await insertFoldRowLocked(client, { key, fold });
  } finally {
    try { await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]); } catch { /* 连接已断时锁自动释放 */ }
  }
}

/** `insertFoldRow` 的持锁段（调用方已拿到该 key 的会话级 advisory 锁）。 */
async function insertFoldRowLocked(client, { key, fold }) {

  const selectFolds = () => client.query(
    `SELECT transcript_key, seq, fold_id, cut_round, cut_msg_seq, from_round, rounds,
            title, description, tokens_before, tokens_after, created_at, extra
       FROM transcript_folds WHERE transcript_key = $1 ORDER BY seq ASC`,
    [key],
  );
  const channelRows = (await selectFolds()).rows.map((r) => mapFoldRow(r));

  // 合并播种：通道行 ∪ 轮记录 foldedFacts（旧账本轮记录可能带 foldedFacts.seq / foldId）。
  let roundFacts;
  try {
    const roundsRes = await client.query(
      `SELECT record FROM transcript_rounds WHERE transcript_key = $1`,
      [key],
    );
    roundFacts = factsFromRoundRecords(roundsRes.rows);
  } catch (err) {
    throw new FoldSeedUnavailableError(key, err);
  }
  const merged = [...channelRows, ...roundFacts];

  // 幂等（同 foldId 已在**通道**入账 ⇒ 返回既有行、不新增）：先按 foldId 挡重（不靠 ON CONFLICT 吞冲突）。
  const foldId = typeof fold?.foldId === 'string' && fold.foldId !== '' ? fold.foldId : undefined;
  if (foldId !== undefined) {
    const existing = channelRows.find((row) => row.foldId === foldId);
    if (existing !== undefined) return existing;
  }

  // 分配 seq。
  const allocator = createSeqAllocatorWithAssigned();
  allocator.seed(merged);
  const seq = allocateFoldSeq(allocator, merged, fold);

  // 落行（并发窗口：上面读没看见、别的写抢先 ⇒ ON CONFLICT DO NOTHING 不抛 23505，再重读按同尺判）。
  const insertRes = await client.query(
    `INSERT INTO transcript_folds
       (transcript_key, seq, fold_id, cut_round, cut_msg_seq, from_round, rounds,
        title, description, tokens_before, tokens_after, created_at, extra)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
     ON CONFLICT DO NOTHING
     RETURNING transcript_key, seq, fold_id, cut_round, cut_msg_seq, from_round, rounds,
               title, description, tokens_before, tokens_after, created_at, extra`,
    [key, seq, fold.foldId ?? null, fold.cutRound ?? null, fold.cutMsgSeq ?? null,
      fold.fromRound ?? null, fold.rounds ?? null, fold.title ?? null, fold.description ?? null,
      fold.tokensBefore ?? null, fold.tokensAfter ?? null, fold.createdAt ?? null,
      JSON.stringify(unknownFoldTopLevelFields(fold))],
  );
  if ((insertRes.rows?.length ?? 0) > 0) return mapFoldRow(insertRes.rows[0]);

  // 撞键重读：同 foldId ⇒ 返回既有行；否则同 seq 被占（并发新折）⇒ 重算 seq 再落一次（最多一次）。
  const retryRows = (await selectFolds()).rows.map((r) => mapFoldRow(r));
  if (foldId !== undefined) {
    const byId = retryRows.find((row) => row.foldId === foldId);
    if (byId !== undefined) return byId;
  }
  const retryAllocator = createSeqAllocatorWithAssigned();
  const retryMerged = [...retryRows, ...roundFacts];
  retryAllocator.seed(retryMerged);
  const retrySeq = allocateFoldSeq(retryAllocator, retryMerged, fold);
  const retry = await client.query(
    `INSERT INTO transcript_folds
       (transcript_key, seq, fold_id, cut_round, cut_msg_seq, from_round, rounds,
        title, description, tokens_before, tokens_after, created_at, extra)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
     ON CONFLICT DO NOTHING
     RETURNING transcript_key, seq, fold_id, cut_round, cut_msg_seq, from_round, rounds,
               title, description, tokens_before, tokens_after, created_at, extra`,
    [key, retrySeq, fold.foldId ?? null, fold.cutRound ?? null, fold.cutMsgSeq ?? null,
      fold.fromRound ?? null, fold.rounds ?? null, fold.title ?? null, fold.description ?? null,
      fold.tokensBefore ?? null, fold.tokensAfter ?? null, fold.createdAt ?? null,
      JSON.stringify(unknownFoldTopLevelFields(fold))],
  );
  if ((retry.rows?.length ?? 0) > 0) return mapFoldRow(retry.rows[0]);
  // 二次仍撞（极端并发）：抛错让上层重试整笔事务，绝不在这里返回一个没落账的 seq。
  throw Object.assign(new Error(`appendFold(${String(key)}): seq 分配连续撞键，请重试本事务`),
    { code: 'fold_seq_conflict' });
}

/** `loadFolds` 的实现：只回 transcript_folds 的行，按 `seq` 升序（12 列形状）。 */
export async function selectFoldRows(client, { key }) {
  const res = await client.query(
    `SELECT transcript_key, seq, fold_id, cut_round, cut_msg_seq, from_round, rounds,
            title, description, tokens_before, tokens_after, created_at, extra
       FROM transcript_folds WHERE transcript_key = $1 ORDER BY seq ASC`,
    [key],
  );
  return res.rows.map((r) => mapFoldRow(r));
}

// ── 分配器的可测外壳（把 `assigned` 通过符号暴露给 hasAssigned；保持 nextFoldSeq 的幂等口径）────
function createSeqAllocatorWithAssigned() {
  /** @type {Map<string, number>} */
  const assigned = new Map();
  let lastSeq = 0;
  const bump = (seq) => { if (Number.isSafeInteger(seq) && seq > lastSeq) lastSeq = seq; };
  const a = {
    [_assignedSym]: assigned,
    lastSeq: () => lastSeq,
    seed(rows) {
      for (const row of Array.isArray(rows) ? rows : []) {
        const seq = Number.isSafeInteger(row?.seq) ? row.seq : undefined;
        if (seq !== undefined) bump(seq);
        const fid = typeof row?.foldId === 'string' && row.foldId !== '' ? row.foldId : undefined;
        if (fid !== undefined && seq !== undefined && !assigned.has(fid)) assigned.set(fid, seq);
      }
    },
    record(key, seq) { if (!assigned.has(key)) assigned.set(key, seq); bump(seq); },
  };
  return a;
}
/** 分配新 fold 的 seq（合并播种后的分配器上）。 */
function allocateFoldSeq(allocator, mergedRows, fold) {
  const fid = typeof fold?.foldId === 'string' && fold.foldId !== '' ? fold.foldId : undefined;
  if (fid !== undefined && allocator[_assignedSym].has(fid)) return allocator[_assignedSym].get(fid);
  let max = allocator.lastSeq();
  for (const row of Array.isArray(mergedRows) ? mergedRows : []) {
    const seq = Number.isSafeInteger(row?.seq) ? row.seq : undefined;
    if (seq !== undefined && seq > max) max = seq;
  }
  const seq = max + 1;
  allocator.record(fid ?? foldIdentityKey(fold), seq);
  return seq;
}

// ── 机械折正文的哨兵剥行（逐字移植上游 `fold-record.js#decodeFoldTextSentinel`）────────────────
const FOLD_TEXT_SIG_HEX = /^[0-9a-f]{10}$/u;
const FOLD_TEXT_SENTINEL_RE
  = /^\[erix:fold-text mechanical sig=([0-9a-f]{10})(?: round=(\d+) whole=(\d+) head=(\d+))?\]\n/u;

function foldTextSignature(body, boundary) {
  return createHash('sha256').update(`${boundary}|${body}`, 'utf8').digest('hex').slice(0, 10);
}

/**
 * 认出并剥掉旧机械折行的首行哨兵；**签名对不上就当普通正文**（原样返回，一个字都不动）。
 * @param {unknown} value 列内原文
 * @returns {{ mechanical: boolean, body: string }}
 */
export function decodeFoldTextSentinel(value) {
  const text = typeof value === 'string' ? value : '';
  const match = FOLD_TEXT_SENTINEL_RE.exec(text);
  if (match === null) return { mechanical: false, body: text };
  const [, sig, round, whole, head] = match;
  if (!FOLD_TEXT_SIG_HEX.test(sig)) return { mechanical: false, body: text };
  const body = text.slice(match[0].length);
  const boundary = round === undefined ? '' : `round=${round} whole=${whole} head=${head}`;
  if (foldTextSignature(body, boundary) !== sig) return { mechanical: false, body: text };
  return { mechanical: true, body };
}

// ── 读侧投影（上游 `src/store/folds.js#projectFoldFactsOntoRoundRecords` 的移植件）─────────────
// 把 folds 通道的行投影回**切点那一轮**的轮记录 `foldedFacts`（引擎 0.44 停写轮记录那份 ⇒ 盘上只剩通道，
// 但宿主/展示仍读 record.foldedFacts）。口径与上游逐字对齐：
//   ① 旧账本优先：记录已带 foldedFacts ⇒ 一个字节不改（除非「无处可放」的折被迫并入，见 forced）；
//   ② 无 fold 行 ⇒ **逐字返回入参数组**；③ 同一轮多折 ⇒ 合成一条（正文取最后一折、区间取并、
//      `rounds` 取各折之和）；④ 载体 = 带 `foldedRoundRange` 的那一行（按行下标认，不按轮号）。

const intOf = (v) => (Number.isSafeInteger(v) ? v : undefined);

function sortFoldsBySeq(rows) {
  return (Array.isArray(rows) ? rows : []).slice().sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0));
}

/** 一条 fold 行 → 旧形状 foldedFacts 的**本折那一份**（只含 {text?,title?,from,to,rounds,bytes,foldId,seq}）。 */
function foldRowToFacts(row) {
  /** @type {Record<string, any>} */
  const facts = {};
  if (row.foldId !== undefined && row.foldId !== null) facts.foldId = row.foldId;
  const seq = intOf(row.seq);
  if (seq !== undefined) facts.seq = seq;
  const rangeFrom = intOf(row.fromRound) ?? intOf(row.from);
  const rangeTo = intOf(row.cutRound) ?? intOf(row.toRound) ?? intOf(row.to);
  if (rangeFrom !== undefined) facts.from = rangeFrom;
  if (rangeTo !== undefined) facts.to = rangeTo;
  if (rangeFrom !== undefined && rangeTo !== undefined) {
    facts.rounds = intOf(row.rounds) ?? (rangeTo - rangeFrom + 1);
  } else if (intOf(row.rounds) !== undefined) {
    facts.rounds = intOf(row.rounds);
  }
  if (typeof row.title === 'string' && row.title !== '') facts.title = row.title;
  // 正文从 `description` 列读；空/全空白 ⇒ 不写 text（无事实不造键）；旧机械行剥哨兵首行（不重算）。
  if (typeof row.description === 'string' && row.description.trim() !== '') {
    const body = decodeFoldTextSentinel(row.description).body;
    if (body !== '') {
      facts.text = body;
      facts.bytes = Buffer.byteLength(body, 'utf8');
    }
  }
  return facts;
}

/** 拆出轮记录上的折叠区间（对象 / 数组 / `{ranges:[]}` 三种落盘形状都收）。 */
function rangesOf(record) {
  const raw = record?.foldedRoundRange;
  return [
    ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? [raw] : []),
    ...(Array.isArray(raw) ? raw : []),
    ...(Array.isArray(raw?.ranges) ? raw.ranges : []),
  ]
    .map((part) => ({ from: intOf(part?.from), to: intOf(part?.to) }))
    .filter((part) => part.from !== undefined && part.to !== undefined);
}

/**
 * 同一轮上落到多条折（一轮里折两次）⇒ 合成一条（上游 `mergeSameRoundFacts` 逐字移植）：
 * 正文/身份取**最后一折**，区间取并（min from / max to），`rounds` 取各折之和（缺任一条拼不出 ⇒ 不写）。
 */
function mergeSameRoundFacts(list) {
  if (list.length === 1) return list[0];
  const last = { ...list[list.length - 1] };
  const froms = list.map((facts) => intOf(facts.from)).filter((v) => v !== undefined);
  const tos = list.map((facts) => intOf(facts.to)).filter((v) => v !== undefined);
  if (froms.length > 0) last.from = Math.min(...froms);
  if (tos.length > 0) last.to = Math.max(...tos);
  const perFold = list.map((facts) => intOf(facts.rounds) ?? (() => {
    const from = intOf(facts.from);
    const to = intOf(facts.to);
    return from !== undefined && to !== undefined && to >= from ? to - from + 1 : undefined;
  })());
  if (perFold.every((v) => v !== undefined)) {
    last.rounds = perFold.reduce((total, v) => total + (v ?? 0), 0);
  } else {
    delete last.rounds;
  }
  return last;
}

/**
 * @param {object[]} records `load()` 已折叠的轮记录
 * @param {object[]} foldRows `folds` 通道的行（12 列形状，或已经是旧形状 foldedFacts）
 * @returns {object[]} 需要补键的记录被**浅拷贝**替换，其余保持原引用；无 fold 行 ⇒ 返回 `records` 同一引用
 */
export function projectFoldFactsOntoRoundRecords(records, foldRows) {
  const rows = (Array.isArray(foldRows) ? foldRows : [])
    .filter((row) => row !== null && typeof row === 'object');
  if (rows.length === 0 || !Array.isArray(records) || records.length === 0) return records;
  const sorted = sortFoldsBySeq(rows);

  const isNineCol = (row) => ('description' in row || 'cutRound' in row) && !('text' in row);
  const entries = sorted.map((row) => {
    const facts = isNineCol(row) ? foldRowToFacts(row) : (typeof row.text === 'string' ? row : undefined);
    return {
      facts,
      from: intOf(row.fromRound) ?? intOf(row.from),
      to: intOf(row.cutRound) ?? intOf(row.toRound) ?? intOf(row.to),
      rounds: intOf(row.rounds),
    };
  }).filter((entry) => entry.facts !== undefined);

  // 载体 = 带 foldedRoundRange 的行（按行下标认）。
  const carriers = [];
  records.forEach((record, index) => {
    const ranges = rangesOf(record);
    if (ranges.length > 0) carriers.push({ index, ranges });
  });
  const taken = new Set();
  const forced = new Set();
  /** @type {Map<number, object[]>} */
  const byIndex = new Map();
  const push = (index, facts) => {
    const list = byIndex.get(index) ?? [];
    list.push(facts);
    byIndex.set(index, list);
  };
  const assigned = (facts) => {
    for (const list of byIndex.values()) if (list.includes(facts)) return true;
    return false;
  };

  // 依次放宽：exact → cut → contain → order → loose（与上游同序、同口径）。
  for (const pass of ['exact', 'cut', 'contain', 'order', 'loose']) {
    for (const entry of entries) {
      if (assigned(entry.facts)) continue;
      let hit;
      // ①②③ 不看 `taken`：一个载体行可以带多个区间（一轮连折两次），两折都必须落在这条行上。
      if (pass === 'exact' && entry.from !== undefined && entry.to !== undefined) {
        hit = carriers.find((c) => c.ranges.some((r) => r.from === entry.from && r.to === entry.to));
      } else if (pass === 'cut' && entry.to !== undefined) {
        hit = carriers.find((c) => c.ranges.some((r) => r.to === entry.to));
      } else if (pass === 'contain' && entry.from !== undefined && entry.to !== undefined) {
        hit = carriers.find((c) => c.ranges.some((r) => r.from <= entry.from && r.to >= entry.to));
      } else if (pass === 'order') {
        hit = carriers.find((c) => !taken.has(c.index));
      } else if (pass === 'loose') {
        // 兜底挑一条能接住这一折的行：没被本次投影占过、且没带旧 foldedFacts（否则收尾会整行跳过 ⇒ 折静默消失）。
        const receptive = (index) => !taken.has(index)
          && records[index] !== null && typeof records[index] === 'object' && !Array.isArray(records[index])
          && records[index].foldedFacts === undefined;
        let index = records.findIndex((record, i) => receptive(i)
          && entry.to !== undefined && intOf(record?.round) !== undefined && record.round > entry.to);
        for (let i = records.length - 1; index < 0 && i >= 0; i -= 1) {
          if (receptive(i)) index = i;
        }
        if (index < 0) continue;
        hit = { index };
      }
      if (hit === undefined) continue;
      taken.add(hit.index);
      push(hit.index, entry.facts);
    }
  }
  // 无处可放的折兜底：并进最后一行（`forced`），与旧 foldedFacts 合并也不让新折消失。
  for (const entry of entries) {
    if (assigned(entry.facts)) continue;
    const index = records.length - 1;
    forced.add(index);
    push(index, entry.facts);
  }
  if (byIndex.size === 0) return records;

  return records.map((record, index) => {
    if (record === null || typeof record !== 'object') return record;
    if (record.foldedFacts !== undefined && !forced.has(index)) return record; // 旧账本原样
    const list = byIndex.get(index);
    if (list === undefined || list.length === 0) return record;
    const ordered = [...list].sort((left, right) => {
      const leftSeq = Number.isSafeInteger(left?.seq) ? left.seq : Number.MAX_SAFE_INTEGER;
      const rightSeq = Number.isSafeInteger(right?.seq) ? right.seq : Number.MAX_SAFE_INTEGER;
      if (leftSeq !== rightSeq) return leftSeq - rightSeq;
      const leftFrom = Number.isSafeInteger(left?.from) ? left.from : 0;
      const rightFrom = Number.isSafeInteger(right?.from) ? right.from : 0;
      return leftFrom - rightFrom;
    });
    if (forced.has(index) && record.foldedFacts !== undefined) {
      const prior = record.foldedFacts;
      const orderedKeys = new Set(ordered.map((fold) => foldIdentityKey(fold)));
      const combined = orderedKeys.has(foldIdentityKey(prior)) ? [...ordered] : [prior, ...ordered];
      const mergedForced = mergeSameRoundFacts(combined);
      const texts = combined.map((fold) => fold?.text)
        .filter((value) => typeof value === 'string' && value.trim() !== '');
      if (texts.length > 0) {
        mergedForced.text = texts.join('\n');
        mergedForced.bytes = Buffer.byteLength(mergedForced.text, 'utf8');
      }
      return { ...record, foldedFacts: mergedForced };
    }
    return { ...record, foldedFacts: mergeSameRoundFacts(ordered) };
  });
}
