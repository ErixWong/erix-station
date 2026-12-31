// portal/src/agent-store.js 契约测试（issue #1354 切片 0，agent-api §5.5）。
//
// 两件事：
//   ① 对 portal 直连 DB 适配器跑上游 `erix-agent/contract-tests` 的 `transcriptStoreContract`
//      （presence 裁决：在场的能力整组真跑，缺席的整组记账跳过；退役四方法必须不在场）。
//   ② 断言方法面与 `runner/test/store-contract-surface.js` 的 0.44 申报**一致**：必需 6 法 + 申报面
//      （rawRows + 引擎本地 recovery 三件套 / folds 两法 + legacy recall）逐项在场；退役六法
//      （快照两法 + run-state 四法）一律 undefined；只额外允许在场但不申报的 fastPathProbes 组。
//
// fake 复用既有共享判据（**不复制两份 SQL 判据**）：transcript_rounds 的读/写手搓一份小内存版，
// messages/events 通道与 folds 通道直接转 `./fake-transcript-channels.js` / `./fake-transcript-folds.js`
// 的导出 handler，recovery 行手搓一份小内存版（四笔 SQL，与 `transcript-store.js#createRecoveryRowStore` 对练）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { transcriptStoreContract } from 'erix-agent/contract-tests';

import { createAgentStore } from '../src/agent-store.js';
import { transcriptRecordKey } from '../src/transcript-payload.js';
import { createChannelTables, handleTranscriptChannelSql } from './fake-transcript-channels.js';
import { createFoldTables, handleTranscriptFoldSql } from './fake-transcript-folds.js';
import {
  UPSTREAM_CONTRACT_METHODS,
  RETIRED_STORE_METHODS,
  LEGACY_STORE_METHODS,
  OPTIONAL_CAPABILITY_METHODS,
  declaredStoreMethods,
} from '../../runner/test/store-contract-surface.js';

// 内存 pg client：transcript_rounds + 两条通道 + folds + recovery 行。
function fakeClient(seedRows = []) {
  const state = {
    rows: seedRows,
    channels: createChannelTables(),
    folds: createFoldTables(),
    recovery: new Map(), // key → [{ append_seq, dedup_key, record }]（数组序 = append_seq）
  };
  const client = {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();

      // ── transcript_rounds ────────────────────────────────────────────────────────
      if (s.startsWith('SELECT round, dedup_key, record')) {
        // 契约不带「起跑前取消」标记 ⇒ :input: 过滤为空操作，直接交回本 key 全部行。
        return { rows: state.rows.filter((r) => r.transcript_key === params[0]) };
      }
      if (s.startsWith('SELECT record FROM transcript_rounds')) {
        const hit = state.rows.find(
          (r) => r.transcript_key === params[0] && r.dedup_key === params[1],
        );
        return { rows: hit ? [{ record: hit.record }] : [] };
      }
      if (s.startsWith('SELECT MAX(round)')) {
        const rounds = state.rows
          .filter((r) => r.transcript_key === params[0])
          .map((r) => Number(r.round));
        return { rows: [{ max_round: rounds.length === 0 ? null : Math.max(...rounds) }] };
      }
      if (s.startsWith('INSERT INTO transcript_rounds')) {
        const [transcript_key, dedup_key, round, record, messages] = params;
        if (state.rows.some((r) => r.transcript_key === transcript_key && r.dedup_key === dedup_key)) {
          return { rows: [], rowCount: 0 }; // ON CONFLICT DO NOTHING：没插进去
        }
        state.rows.push({
          transcript_key, dedup_key, round,
          record: JSON.parse(record), messages: JSON.parse(messages),
        });
        return { rows: [{ id: state.rows.length }], rowCount: 1 };
      }

      // ── transcript_recovery_rows（createRecoveryRowStore 对练）──────────────────────
      if (s.startsWith('INSERT INTO transcript_recovery_rows')) {
        const [key, dedup_key, round, record] = params;
        const list = state.recovery.get(key) ?? [];
        if (list.some((r) => r.dedup_key === dedup_key)) {
          return { rows: [], rowCount: 0 }; // ON CONFLICT DO NOTHING：同键跳过，交给读回判幂等/冲突
        }
        list.push({ append_seq: list.length + 1, dedup_key, round, record: JSON.parse(record) });
        state.recovery.set(key, list);
        return { rows: [{ dedup_key }], rowCount: 1 };
      }
      if (s.startsWith('SELECT record FROM transcript_recovery_rows')
        && s.includes('AND dedup_key = $2')) {
        const [key, dedup_key] = params;
        const hit = (state.recovery.get(key) ?? []).find((r) => r.dedup_key === dedup_key);
        return { rows: hit ? [{ record: hit.record }] : [] };
      }
      if (s.startsWith('SELECT record FROM transcript_recovery_rows')) {
        const list = state.recovery.get(params[0]) ?? [];
        return { rows: [...list].sort((a, b) => a.append_seq - b.append_seq).map((r) => ({ record: r.record })) };
      }
      if (s.startsWith('DELETE FROM transcript_recovery_rows')) {
        const had = (state.recovery.get(params[0]) ?? []).length;
        state.recovery.set(params[0], []);
        return { rows: Array.from({ length: had }, () => ({ 1: 1 })), rowCount: had };
      }

      // ── messages / events 通道 + folds 通道：复用共享 handler ─────────────────────
      const ch = handleTranscriptChannelSql(state.channels, sql, params, {
        readRoundRows: ({ key }) => state.rows.filter((r) => r.transcript_key === key),
      });
      if (ch) return ch;
      const fo = handleTranscriptFoldSql(state.folds, sql, params, {
        readRoundRecords: ({ key }) => state.rows.filter((r) => r.transcript_key === key),
      });
      if (fo) return fo;

      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
  return { client, state };
}

// 形状夹具：上游契约的 ROUND_1/2 **不带 dedupKey**，而产品 appendRound 必需 dedupKey ⇒ 写侧用
// 权威 `transcriptRecordKey` 合成、读侧（load）剥回，其余方法直通真实适配器（探针/通道/恢复都是产品行为）。
function agentStoreShapeFixture() {
  const { client } = fakeClient();
  const store = createAgentStore(client);
  const synthetic = new Set();
  return {
    appendRound: async (key, record) => {
      const dk = record?.dedupKey ?? record?.roundKey;
      if (typeof dk === 'string' && dk !== '') return store.appendRound(key, record);
      const made = transcriptRecordKey(key, record);
      synthetic.add(made);
      return store.appendRound(key, { ...record, dedupKey: made });
    },
    load: async (key) => (await store.load(key)).map((record) => {
      if (!synthetic.has(record.dedupKey)) return record;
      const { dedupKey, ...rest } = record;
      return rest;
    }),
    // 其余方法直通真实适配器（loadRawRows / 探针 / 两通道 / folds / 恢复 / recall）。
    loadRawRows: (key) => store.loadRawRows(key),
    appendEvent: (key, event) => store.appendEvent(key, event),
    loadEvents: (key) => store.loadEvents(key),
    appendMessage: (key, record) => store.appendMessage(key, record),
    loadMessages: (key) => store.loadMessages(key),
    appendFold: (key, fold) => store.appendFold(key, fold),
    loadFolds: (key) => store.loadFolds(key),
    loadByDedupKey: (key, dedupKey) => store.loadByDedupKey(key, dedupKey),
    loadMaxRound: (key) => store.loadMaxRound(key),
    appendRecoveryRow: (key, row) => store.appendRecoveryRow(key, row),
    listRecoveryRows: (key) => store.listRecoveryRows(key),
    clearRecoveryRows: (key) => store.clearRecoveryRows(key),
    recall: (key, from, to, pattern) => store.recall(key, from, to, pattern),
  };
}

// ① 上游契约：presence 裁决下，本适配器在场的能力整组真跑；run-state 四法不在场由套件反向钉住。
transcriptStoreContract('agent-portal-direct-db-store', async () => agentStoreShapeFixture());

// ② 方法面与 0.44 申报一致（不含退役面）。
test('agent-store 方法面 = 0.44 申报面（+ 在场不申报的 fastPathProbes），退役六法 undefined', () => {
  const { client } = fakeClient();
  const store = createAgentStore(client);

  // 必需 6 法在场。
  for (const method of UPSTREAM_CONTRACT_METHODS) {
    assert.equal(typeof store[method], 'function', `必需契约方法 ${method} 不在场`);
  }
  // 申报面逐项在场（rawRows 组 + 引擎本地 recovery/folds + legacy recall）。
  const declared = declaredStoreMethods();
  for (const method of declared) {
    assert.equal(typeof store[method], 'function', `申报面方法 ${method} 不在场`);
  }
  // 额外只允许在场但不申报的 fastPathProbes 组；不得有申报面之外的野方法。
  const fastPathProbes = OPTIONAL_CAPABILITY_METHODS.fastPathProbes;
  const allowed = new Set([...declared, ...fastPathProbes]);
  for (const method of Object.keys(store)) {
    assert.ok(allowed.has(method), `出现申报面之外的方法：${method}`);
  }
  // fastPathProbes 在场（portal 直连天然带点读/最大值探针，不申报）。
  for (const method of fastPathProbes) {
    assert.equal(typeof store[method], 'function', `fastPathProbes 方法 ${method} 应在场（未申报）`);
  }
  // 退役六法一律 undefined（快照两法 + run-state 四法）。
  for (const method of RETIRED_STORE_METHODS) {
    assert.equal(store[method], undefined, `退役方法 ${method} 不得出现在契约面上`);
  }
  // recall 属 legacy 兼容面在场。
  for (const method of LEGACY_STORE_METHODS) {
    assert.equal(typeof store[method], 'function', `legacy 方法 ${method} 应在场`);
  }
});

// recall 直连简单版：按轮区间 + pattern 子串过滤，返回文本正文。
test('recall：按轮区间与 pattern 过滤原始轮账本，返回匹配行的文本正文', async () => {
  const { client } = fakeClient([]);
  const store = createAgentStore(client);
  const KEY = 'run-recall-1';
  const row = (round, text) => ({
    round,
    dedupKey: `${KEY}:r${round}`,
    messages: [{ role: 'assistant', content: [{ type: 'text', text }] }],
  });
  await store.appendRound(KEY, row(1, 'alpha needle one'));
  await store.appendRound(KEY, row(2, 'beta needle two'));
  await store.appendRound(KEY, row(3, 'gamma no match'));

  const all = await store.recall(KEY, 0, null, null);
  assert.match(all, /alpha needle one/);
  assert.match(all, /gamma no match/, '无 pattern ⇒ 全量');

  const onlyNeedle = await store.recall(KEY, 0, null, 'needle');
  assert.match(onlyNeedle, /alpha needle one/);
  assert.match(onlyNeedle, /beta needle two/);
  assert.ok(!onlyNeedle.includes('gamma'), 'pattern 子串过滤掉不匹配行');

  const ranged = await store.recall(KEY, 2, 2, 'needle');
  assert.ok(ranged.includes('beta needle two'), '区间 [2,2] 命中 r2');
  assert.ok(!ranged.includes('alpha'), '区间排除 round 1');
});
