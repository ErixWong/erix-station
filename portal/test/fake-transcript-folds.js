// issue #1347 切片 C：`transcript_folds` 通道的内存 SQL 桩（与 `fake-transcript-channels.js` 同风格）。
// 判据与 `portal/src/transcript-folds.js` 同源：seq 由「通道 ∪ 轮记录 foldedFacts」合并集分配、
// 同 foldId 幂等、(key,seq) 与 (key,fold_id) 唯一。ON CONFLICT 可选写出（没写 ⇒ 照真库抛 23505）。

function uniqueViolation(constraint) {
  const err = new Error(`duplicate key value violates unique constraint "${constraint}"`);
  err.code = '23505';
  err.constraint = constraint;
  return err;
}

/** 折叠行的「列形」（DB 视图：snake_case 列、seq 可为字符串）。 */
export function foldColumns(row) {
  return {
    transcript_key: row.transcript_key,
    seq: row.seq,
    fold_id: row.fold_id ?? null,
    cut_round: row.cut_round ?? null,
    cut_msg_seq: row.cut_msg_seq ?? null,
    from_round: row.from_round ?? null,
    rounds: row.rounds ?? null,
    title: row.title ?? null,
    description: row.description ?? null,
    tokens_before: row.tokens_before ?? null,
    tokens_after: row.tokens_after ?? null,
    created_at: row.created_at ?? null,
    extra: row.extra ?? {},
  };
}

export function createFoldTables({ folds = [] } = {}) {
  return { folds };
}

/** (key,seq) / (key,fold_id) 两把唯一键的冲突判定（返回约束名或 null）。 */
function foldConflict(tables, candidate) {
  const seqHit = tables.folds.find((x) => x.transcript_key === candidate.transcript_key
    && Number(x.seq) === Number(candidate.seq));
  if (seqHit) return 'transcript_folds_key_seq_uq';
  if (candidate.fold_id !== null && candidate.fold_id !== undefined) {
    const idHit = tables.folds.find((x) => x.transcript_key === candidate.transcript_key
      && x.fold_id === candidate.fold_id);
    if (idHit) return 'transcript_folds_key_fold_id_uq';
  }
  return null;
}

/** 从 SQL 文本里读出「读轮记录 foldedFacts」那一条的种子（变异支点：产品改这条 SELECT 才影响这里）。 */
const SELECT_FOLDS = /^SELECT transcript_key, seq, fold_id, cut_round, cut_msg_seq, from_round, rounds, title, description, tokens_before, tokens_after, created_at, extra FROM transcript_folds WHERE transcript_key = \$1 ORDER BY seq ASC$/i;
const INSERT_FOLD = /^INSERT INTO transcript_folds \(transcript_key, seq, fold_id, cut_round, cut_msg_seq, from_round, rounds, title, description, tokens_before, tokens_after, created_at, extra\) VALUES \(\$1, \$2, \$3, \$4, \$5, \$6, \$7, \$8, \$9, \$10, \$11, \$12, \$13::jsonb\)(?: ON CONFLICT DO NOTHING)? RETURNING .+$/i;
const ROUND_SEED = /^SELECT record FROM transcript_rounds WHERE transcript_key = \$1$/i;
const ADVISORY = /^SELECT pg_advisory_(?:xact_)?lock\(hashtext\(\$1\)\)$/i;
const ADVISORY_UNLOCK = /^SELECT pg_advisory_unlock\(hashtext\(\$1\)\)$/i;

/**
 * @param {{folds:any[]}} tables
 * @param {string} sql
 * @param {any[]} params
 * @param {{readRoundRecords?:({key:string})=>any[]}} [options] 供 seq 播种读轮记录（fail-closed：读口缺 ⇒ 抛）
 * @returns {{rows:any[],rowCount:number}|null} 命中的语句返回结果，未命中返回 null（交给上层 fake）
 */
export function handleTranscriptFoldSql(tables, sql, params = [], options = {}) {
  const s = String(sql).replace(/\s+/g, ' ').trim();
  if (ADVISORY.test(s)) return { rows: [], rowCount: 1 };
  if (ADVISORY_UNLOCK.test(s)) return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
  const key = params[0];

  if (SELECT_FOLDS.test(s)) {
    const rows = tables.folds.filter((x) => x.transcript_key === key)
      .sort((a, b) => Number(a.seq) - Number(b.seq)).map(foldColumns);
    return { rows, rowCount: rows.length };
  }
  if (ROUND_SEED.test(s)) {
    // 只在「读折叠通道的 seq 播种」语境出现（普通 loadByDedupKey 带 AND dedup_key，不匹配此式）。
    const reader = options.readRoundRecords;
    if (typeof reader !== 'function') throw new Error('fake: 缺 readRoundRecords（seed 播种读口）');
    const rows = reader({ key }).map((r) => ({ record: r.record }));
    return { rows, rowCount: rows.length };
  }
  if (INSERT_FOLD.test(s)) {
    const [transcriptKey, seq, fold_id, cut_round, cut_msg_seq, from_round, rounds,
      title, description, tokens_before, tokens_after, created_at, extra] = params;
    const candidate = {
      transcript_key: transcriptKey, seq: Number(seq),
      fold_id: fold_id ?? null, cut_round: cut_round ?? null, cut_msg_seq: cut_msg_seq ?? null,
      from_round: from_round ?? null, rounds: rounds ?? null, title: title ?? null,
      description: description ?? null, tokens_before: tokens_before ?? null,
      tokens_after: tokens_after ?? null, created_at: created_at ?? null,
      extra: extra ? JSON.parse(extra) : {},
    };
    const constraint = foldConflict(tables, candidate);
    if (constraint) {
      if (!/ON CONFLICT DO NOTHING/i.test(s)) throw uniqueViolation(constraint);
      return { rows: [], rowCount: 0 }; // 真库：跳过、事务不中止
    }
    tables.folds.push(candidate);
    return { rows: [foldColumns(candidate)], rowCount: 1 };
  }
  return null;
}

/** 内存 store（不经 SQL）：直接实现 appendFold/loadFolds 的判据，供 store 层仿真。 */
export function createFoldStub(tables = createFoldTables()) {
  const keyOf = (key) => String(key ?? 'default');
  const rowsFor = (key) => tables.folds.filter((x) => x.transcript_key === keyOf(key));
  return {
    tables,
    async loadFolds(key) {
      return rowsFor(key).slice().sort((a, b) => Number(a.seq) - Number(b.seq))
        .map(foldColumns).map(mapFromColumns);
    },
    async appendFold(key, fold) {
      const rows = rowsFor(key);
      const fid = typeof fold.foldId === 'string' && fold.foldId !== '' ? fold.foldId : undefined;
      if (fid !== undefined) {
        const hit = rows.find((x) => x.fold_id === fid);
        if (hit) return mapFromColumns(foldColumns(hit));
      }
      const seq = rows.reduce((m, x) => Math.max(m, Number(x.seq) || 0), 0) + 1;
      const candidate = {
        transcript_key: keyOf(key), seq,
        fold_id: fold.foldId ?? null, cut_round: fold.cutRound ?? null,
        cut_msg_seq: fold.cutMsgSeq ?? null, from_round: fold.fromRound ?? null,
        rounds: fold.rounds ?? null, title: fold.title ?? null,
        description: fold.description ?? null, tokens_before: fold.tokensBefore ?? null,
        tokens_after: fold.tokensAfter ?? null, created_at: fold.createdAt ?? null,
        extra: fold.extra ?? {},
      };
      tables.folds.push(candidate);
      return mapFromColumns(foldColumns(candidate));
    },
  };
}

/** 列形 → 12 列行（与 `mapFoldRow` 同口径，桩里独立一份免环）。 */
function mapFromColumns(r) {
  const extra = r.extra && typeof r.extra === 'object' && !Array.isArray(r.extra) ? r.extra : {};
  const row = { ...extra, runId: r.transcript_key, seq: Number(r.seq) };
  if (r.fold_id != null) row.foldId = r.fold_id;
  if (r.cut_round != null) row.cutRound = Number(r.cut_round);
  if (r.cut_msg_seq != null) row.cutMsgSeq = Number(r.cut_msg_seq);
  if (r.from_round != null) row.fromRound = Number(r.from_round);
  if (r.rounds != null) row.rounds = Number(r.rounds);
  if (r.title != null) row.title = r.title;
  if (r.description != null) row.description = r.description;
  if (r.tokens_before != null) row.tokensBefore = Number(r.tokens_before);
  if (r.tokens_after != null) row.tokensAfter = Number(r.tokens_after);
  if (r.created_at != null) row.createdAt = r.created_at;
  return row;
}
