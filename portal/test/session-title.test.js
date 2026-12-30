// 单测：issue #88 会话标题自动落库与自动更新（portal/src/session-title.js + sessions.js title_source 语义）。
// issue #322 起：标题的**生成者在 portal 自己**（`generateAutoTitle` → `title-llm.js` → `llm-chat.js`，
// 输入 = 会话最后一段助手文本），runner 那一份实现已删。评估链形状不变：
// 防抖判据 → 生成（失败静默）→ title_source='auto' 守卫落库 → SSE `session_updated`。
// 降级链：生成拿不到（无活绑定 / 网关失败 / 无助手文本 / 清洗后空）→ 首条用户消息截断 → cwd basename。
// 覆盖：
//   * title_source 语义：createSession 显式 title → manual / 缺省 → auto；updateSession 改 title → manual；
//     自动更新 UPDATE 只写 title_source='auto' 的行（manual 行 0 行不覆盖）。
//   * 生成与降级：见文件尾「issue #322」那一节（假 fetch 注入，零网络）。
//   * 节流判据（shouldRefreshTitle 纯函数 + evaluateAutoTitle 集成）：首启必生成、≥N 轮新 user 消息、
//     话题漂移启发式（关键词零重合）、manual 行直接跳过、开关关闭 no-op。
// 隔离约定（docs/testing.md §2.1）：内存 fake pool，不碰真实 DB / 网络。
import test from 'node:test';
// #1347 切片 A：不碰通道 ⇒ 账本读多出的那一句 `transcript_messages` 回落成空表。
import { emptyChannelBranch } from './fake-transcript-channels.js';
import assert from 'node:assert/strict';

import { createUserActivityWorld } from './fake-user-activity.js';
import {
  AUTO_TITLE_MAX_LEN,
  shouldRefreshTitle,
  extractKeywords,
  keywordsOverlap,
  sanitizeTitle,
  clipTitleFromMessage,
  fallbackTitleFromCwd,
  evaluateAutoTitle,
  generateAutoTitle,
} from '../src/session-title.js';
import { createSession, updateSession, postMessage, AI_TITLE_SYSTEM_PROMPT, AI_TITLE_MAX_TOKENS } from '../src/sessions.js';
import { invalidateAutoTitleMinNewCache, AUTO_TITLE_MIN_NEW_MAX } from '../src/runtime-settings.js';
import { buildAutoTitlePrompt, TITLE_SYSTEM_PROMPT } from '../src/title-llm.js';
import { LLM_CHAT_DEFAULT_MAX_TOKENS } from '../src/llm-chat.js';
import { createSessionTextHandler, inputTranscriptRow, engineTranscriptRow } from './fake-session-text.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'erix-title-test-'));
}

// ---------------------------------------------------------------------------
// 纯函数：节流判据与降级链
// ---------------------------------------------------------------------------

test('shouldRefreshTitle：无标题（首启）必生成', () => {
  assert.equal(shouldRefreshTitle({ title: '', autoTitleSeq: null, newUserCount: 1, latestUserContent: 'x', minNew: 3 }), true);
  assert.equal(shouldRefreshTitle({ title: '  ', autoTitleSeq: 5, newUserCount: 0, latestUserContent: 'x', minNew: 3 }), true);
});

test('shouldRefreshTitle：≥N 轮新 user 消息 → 刷新（防抖动阈值）', () => {
  const base = { title: '修复登录 bug', autoTitleSeq: 10, latestUserContent: '登录页微调', minNew: 3 };
  assert.equal(shouldRefreshTitle({ ...base, newUserCount: 2 }), false, '2 轮 < N=3 且话题未漂移（含「登录」重合）不刷新');
  assert.equal(shouldRefreshTitle({ ...base, newUserCount: 3 }), true);
  assert.equal(shouldRefreshTitle({ ...base, newUserCount: 7 }), true);
});

test('shouldRefreshTitle：话题漂移启发式——≥1 轮新消息且与现标题关键词零重合 → 刷新', () => {
  // 「修复登录 bug」vs「数据库迁移脚本」：无重合 → 漂移。
  assert.equal(
    shouldRefreshTitle({ title: '修复登录 bug', autoTitleSeq: 10, newUserCount: 1, latestUserContent: '帮我写一个数据库迁移脚本', minNew: 3 }),
    true,
  );
  // 有重合（「登录」）→ 不漂移。
  assert.equal(
    shouldRefreshTitle({ title: '修复登录 bug', autoTitleSeq: 10, newUserCount: 1, latestUserContent: '登录页还是白屏', minNew: 3 }),
    false,
  );
  // 0 轮新消息 → 不刷新（漂移启发式要求 ≥1 轮）。
  assert.equal(
    shouldRefreshTitle({ title: '修复登录 bug', autoTitleSeq: 10, newUserCount: 0, latestUserContent: '登录页还是白屏', minNew: 3 }),
    false,
  );
});

test('shouldRefreshTitle：零重合旁路不受 `minNew` 上界约束——minNew=100 + 1 轮 + 零重合 ⇒ 仍 refresh=true', () => {
  // #710 LOW①：契约（docs/api/portal.md §4.21）与 registry 注释都改了口径：上界 100 = 「阈值可设到
  // 很高」，**不是硬关闭**，因为话题漂移旁路不吃 N。本格钉住这个事实：它红了就是有人把旁路拿掉
  // 了（或拿「上界 100 = 关掉」写了文档），而不是产品行为漂了。
  assert.equal(AUTO_TITLE_MIN_NEW_MAX, 100, '上界仍是 100（本格拿它当真实上界用）');
  const base = {
    title: 'existing login title', autoTitleSeq: 10,
    newUserCount: 1, minNew: AUTO_TITLE_MIN_NEW_MAX,
  };
  // 零重合 + 只 1 轮 + 阈值已到上界 ⇒ 仍刷新（审计实测同形状）。
  assert.equal(
    shouldRefreshTitle({ ...base, latestUserContent: 'completely unrelated topic' }), true,
    'minNew=100 + 1 轮新消息 + 关键词零重合 ⇒ 必须仍 refresh=true（旁路不吃 N）',
  );
  // 反面对照：同阈值下关键词有重合 ⇒ 不刷（证明上面那格是旁路给的，不是主判据给的）。
  assert.equal(
    shouldRefreshTitle({ ...base, latestUserContent: 'login page still blank' }), false,
    '有重合时 100 轮阈值就是 100 轮：少一轮不刷（排除「测试因为别的原因绿」）',
  );
  // 主判据自己也要在上界处能响：整 100 轮 ⇒ 刷（旁路与主判据两条路各自成立）。
  assert.equal(
    shouldRefreshTitle({
      ...base, newUserCount: AUTO_TITLE_MIN_NEW_MAX, latestUserContent: 'login',
    }),
    true,
  );
});

test('shouldRefreshTitle：存量无游标标题（auto 但从未自动更新）只按 N 轮防抖', () => {
  assert.equal(shouldRefreshTitle({ title: '旧手工标题', autoTitleSeq: null, newUserCount: 1, latestUserContent: '完全不同的话题xyz', minNew: 3 }), false);
  assert.equal(shouldRefreshTitle({ title: '旧手工标题', autoTitleSeq: null, newUserCount: 3, latestUserContent: 'x', minNew: 3 }), true);
});

test('extractKeywords/keywordsOverlap：ASCII 词（≥2 字符）+ CJK 字粒度', () => {
  const k = extractKeywords('Fix the Login-BUG 登录页');
  assert.ok(k.has('fix') && k.has('the') && k.has('login') && k.has('bug'), 'ASCII 词小写化入集');
  assert.ok(k.has('登') && k.has('录') && k.has('页'), 'CJK 字粒度入集');
  assert.equal(k.has('l'), false, '单字符 ASCII 词不入集');
  assert.equal(keywordsOverlap('登录页白屏', '修复登录 bug'), true, '「登录」重合');
  assert.equal(keywordsOverlap('数据库迁移', '修复登录 bug'), false, '零重合');
  assert.equal(keywordsOverlap('!!!', '任何标题'), false, '抽不出关键词 → 判漂移');
});

test('sanitizeTitle：去包裹/首行/折叠空白/截断 ≤30 字符；空 → null', () => {
  assert.equal(sanitizeTitle('修复登录流程'), '修复登录流程');
  assert.equal(sanitizeTitle('「修复登录流程」'), '修复登录流程', '去中文引号');
  assert.equal(sanitizeTitle('"Fix login"'), 'Fix login', '去英文引号');
  assert.equal(sanitizeTitle('《发布脚本》'), '发布脚本', '去书名号');
  assert.equal(sanitizeTitle('第一行\n第二行'), '第一行', '取首行');
  assert.equal(sanitizeTitle('  a   b  '), 'a b', '折叠空白');
  assert.equal(sanitizeTitle('   '), null);
  assert.equal(sanitizeTitle(''), null);
  assert.equal(sanitizeTitle(null), null);
  const long = '长'.repeat(50);
  assert.equal(sanitizeTitle(long), '长'.repeat(AUTO_TITLE_MAX_LEN), '截断到 30 字符');
});

test('clipTitleFromMessage / fallbackTitleFromCwd：首条消息截断与 cwd basename 末级降级', () => {
  assert.equal(clipTitleFromMessage('帮我修复登录页面的白屏问题'), '帮我修复登录页面的白屏问题');
  assert.equal(clipTitleFromMessage('a'.repeat(50)), 'a'.repeat(AUTO_TITLE_MAX_LEN), '截断 30 字符');
  assert.equal(clipTitleFromMessage('  多行\n消息  '), '多行 消息', '空白折叠（不换行——截断语义保留原文轮廓）');
  assert.equal(clipTitleFromMessage(''), null);
  assert.equal(clipTitleFromMessage(null), null);
  assert.equal(fallbackTitleFromCwd('~/projects/demo_app'), 'demo_app');
  assert.equal(fallbackTitleFromCwd(`~/projects/${'a'.repeat(50)}`), 'a'.repeat(AUTO_TITLE_MAX_LEN), '长目录名截断 30 字符');
  assert.equal(fallbackTitleFromCwd(''), '未命名会话');
  assert.equal(fallbackTitleFromCwd(null), '未命名会话');
});

test('issue #114：clipTitleFromMessage({ellipsis:true})——被截断尾加 …；未截断不加；默认不加（#88 语义不变）', () => {
  const long = 'a'.repeat(50);
  assert.equal(clipTitleFromMessage(long, { ellipsis: true }), `${'a'.repeat(AUTO_TITLE_MAX_LEN)}…`, '截断 30 字 + 尾缀 …');
  assert.equal(clipTitleFromMessage('正好三十个字', { ellipsis: true }), '正好三十个字', '未截断不加 …');
  // 恰好 30 字（边界）：不截断 → 不加省略号。
  const exact = '字'.repeat(AUTO_TITLE_MAX_LEN);
  assert.equal(clipTitleFromMessage(exact, { ellipsis: true }), exact, '恰为上限不加 …');
  assert.equal(clipTitleFromMessage('字'.repeat(AUTO_TITLE_MAX_LEN + 1), { ellipsis: true }), `${'字'.repeat(AUTO_TITLE_MAX_LEN)}…`, '超 1 字即加 …');
  // 默认参数不破坏 #88 既有调用方（evaluateAutoTitle 降级链）语义。
  assert.equal(clipTitleFromMessage(long), 'a'.repeat(AUTO_TITLE_MAX_LEN), '默认不加省略号');
  assert.equal(clipTitleFromMessage(long, {}), 'a'.repeat(AUTO_TITLE_MAX_LEN));
  assert.equal(clipTitleFromMessage('  ', { ellipsis: true }), null, '空消息仍为 null（走末级降级）');
});

// ---------------------------------------------------------------------------
// sessions.js：title_source 语义（createSession / updateSession）
// ---------------------------------------------------------------------------

function sessionsPool() {
  const queries = [];
  const state = {
    row: {
      id: 's1', user_id: 'u1', project_id: null, cwd: '~/projects/demo',
      title: '', title_source: 'auto', model: null, status: 'active', last_seq: 0,
      created_at: new Date('2026-09-25T00:00:00.000Z'), updated_at: new Date('2026-09-25T00:00:00.000Z'),
    },
  };
  const pool = {
    queries,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('SELECT fde_name FROM users')) return { rows: [{ fde_name: 'alice' }] };
      if (sql.startsWith('INSERT INTO chat_sessions')) {
        // #1081：INSERT 列已删 `model` ⇒ title_source 从 params[4] 前移到 params[3]。
        state.row = { ...state.row, title: params[2], title_source: params[3] };
        return { rows: [{ ...state.row }] };
      }
      if (sql.startsWith('UPDATE chat_sessions')) {
        // fetchSession 首查（FOR UPDATE 无）+ UPDATE 本体共用一个匹配：按 SQL 形态区分
        if (sql.includes('SET title =')) {
          state.row = { ...state.row, title: params[1], title_source: 'manual' };
          return { rows: [{ ...state.row }] };
        }
        return { rows: [{ ...state.row }] };
      }
      if (sql.includes('FROM chat_sessions s')) return { rows: [{ ...state.row }] };
      return { rows: [] };
    },
  };
  return pool;
}

test('createSession：不传 title → title_source=auto（等待自动标题）；显式传 title → manual（手工优先）', async () => {
  const userSpaceRoot = tmpRoot();
  try {
    const cfg = { userSpaceRoot };
    const p1 = sessionsPool();
    const s1 = await createSession(p1, { userId: 'u1', projectId: '~/projects/demo', config: cfg });
    assert.equal(s1.title_source, 'auto');
    const insert1 = p1.queries.find((q) => q.sql.startsWith('INSERT INTO chat_sessions'));
    assert.equal(insert1.params[3], 'auto');

    const p2 = sessionsPool();
    const s2 = await createSession(p2, { userId: 'u1', projectId: '~/projects/demo', title: '我的会话', config: cfg });
    assert.equal(s2.title_source, 'manual', '建会话显式起名 = 手工标题，自动更新不得覆盖');
    const insert2 = p2.queries.find((q) => q.sql.startsWith('INSERT INTO chat_sessions'));
    assert.equal(insert2.params[3], 'manual');
  } finally {
    fs.rmSync(userSpaceRoot, { recursive: true, force: true });
  }
});

test('updateSession：改 title → title_source=manual', async () => {
  const pool = sessionsPool();
  const updated = await updateSession(pool, { userId: 'u1', sessionId: 'a1b2c3d4-1111-4111-8111-abcdefabcdef', title: '改名' });
  assert.equal(updated.title, '改名');
  assert.equal(updated.title_source, 'manual');
  const upd = pool.queries.find((q) => q.sql.startsWith('UPDATE chat_sessions') && q.sql.includes('SET title ='));
  assert.ok(upd.sql.includes("title_source = 'manual'"), 'UPDATE 必须置 manual');
});

// ---------------------------------------------------------------------------
// issue #114：postMessage 首条消息截断为默认标题（零 LLM，与 ERIX_SESSION_AUTO_TITLE 开关解耦）
// ---------------------------------------------------------------------------

const PM_SESSION_ID = 'a1b2c3d4-1111-4111-8111-abcdefabcdef';

/** postMessage 的业务事务 fake client：记录 SQL 顺序，模拟 transcript 唯一键与标题守卫。 */
function postMessageClient({
  title = '',
  title_source = 'auto',
  existingRounds = [],
  createdAt = new Date('2026-10-07T11:00:00.000Z'),
} = {}) {
  const state = {
    title,
    title_source,
    createdAt,
    transcriptRows: existingRounds.map((round, index) => ({
      transcriptKey: PM_SESSION_ID,
      dedupKey: `existing-${index}`,
      round,
    })),
    transcriptInsertAttempts: 0,
  };
  // issue #497：发送路的用户活动位（共用仿真件，按 SQL 真改行；`activity.writes` 是「写了几次」的判据面）
  const activity = createUserActivityWorld({ users: [{ id: 'u1', last_activity_at: null }] });
  const order = [];
  const client = {
    async query(sql, params = []) {
      order.push({ sql, params });
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [] };
      if (s.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (s.includes('FROM chat_sessions s') && s.includes('FOR UPDATE')) {
        return { rows: [{ id: PM_SESSION_ID, user_id: 'u1', project_id: null, cwd: '~/projects/p', title: state.title, title_source: state.title_source, model: null, status: 'active', last_seq: 0 }] };
      }
      if (s.includes('FROM runs WHERE session_id')) return { rows: [] };
      if (s.includes('SELECT fde_name FROM users WHERE id')) return { rows: [{ fde_name: 'alice' }] };
      if (s.includes('SELECT provider_id FROM fde_llm_bindings')) return { rows: [] };
      if (s.includes('FROM containers')) return { rows: [{ id: 'c1' }] };
      if (s.includes('UPDATE chat_sessions SET last_seq')) return { rows: [{ last_seq: 1 }] };
      if (s.startsWith('INSERT INTO messages')) {
        // P3 PR②b B2：`content` 不再是绑定参数（写侧恒为 SQL 里的空串字面量），故从 SQL 取回该字面量，
        // 使 fake 的 RETURNING 行与真库一致；附件从本单起上移到 `params[2]`。
        const content = s.match(/'user',\s*'([^']*)'/)?.[1] ?? '';
        return { rows: [{ id: 'm1', seq: 1, role: 'user', content, attachments: params[2] ?? '[]', created_at: state.createdAt }] };
      }
      if (s.startsWith('SELECT round, dedup_key, record')) {
        // session transcript store 适配器 load(key)：按 transcript_key 取权威列，引擎侧推导 round/幂等。
        // 0.17.0 快路径（#193）下 appendUserTurn 不再走这里（只给回退路径与读侧镜像保留）。
        const rows = state.transcriptRows
          .filter((row) => row.transcriptKey === params[0])
          .map((row) => ({ round: row.round, dedup_key: row.dedupKey, record: row.record ?? null }));
        return { rows };
      }
      // 0.17.0 成对快路径探针（#193）：仍然只能出现在**同一事务 client** 的流水里。
      if (s.startsWith('SELECT record FROM transcript_rounds')) {
        const hit = state.transcriptRows.find(
          (row) => row.transcriptKey === params[0] && row.dedupKey === params[1],
        );
        return { rows: hit?.record != null ? [{ record: hit.record }] : [] };
      }
      if (s.startsWith('SELECT MAX(round)')) {
        const rounds = state.transcriptRows
          .filter((row) => row.transcriptKey === params[0])
          .map((row) => Number(row.round));
        return { rows: [{ max_round: rounds.length === 0 ? null : Math.max(...rounds) }] };
      }
      if (s.startsWith('INSERT INTO transcript_rounds')) {
        state.transcriptInsertAttempts += 1;
        const [transcriptKey, dedupKey, round, record, messages] = params;
        if (state.transcriptRows.some((row) => row.transcriptKey === transcriptKey && row.dedupKey === dedupKey)) {
          return { rows: [] };
        }
        state.transcriptRows.push({
          transcriptKey,
          dedupKey,
          round,
          record: JSON.parse(record),
          messages: JSON.parse(messages),
        });
        return { rows: [{ id: `tr-${state.transcriptRows.length}` }] };
      }
      // 首条消息默认标题落库：WHERE 守卫与真实 SQL 同语义（title 非空 / 非 auto → 0 行）。
      if (s.startsWith('UPDATE chat_sessions SET title =')) {
        if (String(state.title ?? '').trim() !== '' || state.title_source !== 'auto') return { rows: [] };
        state.title = params[1];
        return { rows: [{ title: params[1] }] };
      }
      if (s.startsWith('INSERT INTO runs')) return { rows: [{ id: 'r1', status: 'queued' }] };
      if (s.startsWith('INSERT INTO run_queue')) return { rows: [] };
      if (s.startsWith('UPDATE messages SET run_id')) return { rows: [] };
      // issue #497：发送路的用户活动位（共用仿真件；不接管未知语句）
      const activityHit = activity.query(sql, params);
      if (activityHit) return activityHit;
      // issue #1303 T10 评审 P1-3：用户发消息时清「父已被停住」的阻塞标记（同事务，不断言它）
      if (s.includes('notify_blocked_at')) return { rows: [], rowCount: 0 };
      // #1347 切片 A：账本读现在多一条 messages 腿（本文件不碰通道 ⇒ 空表）。
      const channelBranch = emptyChannelBranch(sql);
      if (channelBranch) return channelBranch;
      throw new Error(`unexpected SQL: ${sql}`);
    },
    release() {},
  };
  return {
    pool: {
      // issue #905：LLM 上游预检已收口进 `postMessage`，在**开业务事务之前**走 `pool.query`
      //（不是事务内 client）⇒ 夹具给出「上游配好了」这条前置条件；只认这一条语句，余下响亮失败。
      async query(sql, params = []) {
        const s = String(sql).replace(/\s+/g, ' ').trim();
        if (!/^SELECT 1 FROM fde_llm_bindings b\b/.test(s)) throw new Error(`unexpected pool SQL: ${sql}`);
        return { rows: [{ '?column?': 1 }] };
      },
      connect: async () => client,
    },
    order, state, activity,
  };
}

/** 从 SQL 日志里取「默认标题落库」语句（无则 undefined）。 */
const titleStmt = (order) => order.find((e) => e.sql.replace(/\s+/g, ' ').startsWith('UPDATE chat_sessions SET title ='));

async function runPostMessage(opts = {}, msgOpts = {}) {
  const { pool, order, state } = postMessageClient(opts);
  const titles = [];
  const posted = await postMessage(pool, {
    userId: 'u1',
    sessionId: PM_SESSION_ID,
    content: msgOpts.content ?? 'hi',
    attachments: [],
    onSessionTitle: (t) => titles.push(t),
  });
  return { posted, order, state, titles };
}

test('issue #114：首条消息 >30 字 → 标题 = 前 30 字 + `…`（零 LLM），COMMIT 后回调推送一次', async () => {
  const content = '帮我把这个仓库的登录页面白屏问题彻底修复掉并且补上回归测试用例';
  assert.ok(Array.from(content).length > AUTO_TITLE_MAX_LEN, '用例内容确实超 30 字');
  const { posted, order, state, titles } = await runPostMessage({}, { content });
  const stmt = titleStmt(order);
  assert.ok(stmt, '首条消息应写默认标题');
  assert.equal(stmt.params[1], `${Array.from(content).slice(0, AUTO_TITLE_MAX_LEN).join('')}…`);
  assert.equal(state.title, stmt.params[1]);
  assert.equal(state.title_source, 'auto', '默认标题不改 title_source（仍归自动流程可刷新）');
  assert.equal(posted.run.status, 'queued', '标题落库不影响建 run 契约');
  // 推送在 COMMIT 之后（绝不先于落库到达客户端）
  const iCommit = order.findIndex((e) => e.sql === 'COMMIT');
  assert.ok(iCommit !== -1 && order.indexOf(stmt) < iCommit, '标题 UPDATE 在事务内');
  assert.deepEqual(titles, [stmt.params[1]], 'COMMIT 后回调一次新标题（供 SSE 推送）');
});

test('P3 PR②a（0.15.0 appendUserTurn）：POST 在同一事务内先写 transcript 再入队，round/record 与 runner 预写形态一致', async () => {
  const content = '来自 POST 入参的用户文本';
  const { pool, order, state } = postMessageClient({ existingRounds: [2, 7, 4] });
  const posted = await postMessage(pool, {
    userId: 'u1',
    sessionId: PM_SESSION_ID,
    content,
    attachments: [{ kind: 'file', path: '/repo/readme.md', name: 'readme.md' }],
  });
  const normalize = (sql) => sql.replace(/\s+/g, ' ').trim();
  const messageInsert = order.findIndex(({ sql }) => normalize(sql).startsWith('INSERT INTO messages'));
  // 0.17.0 快路径（#193）：store 在事务内的读点 = dedupKey 点查 + MAX(round) 两点查，引擎从不调 `store.load`。
  const storeProbe = order.findIndex(({ sql }) => normalize(sql).startsWith('SELECT record FROM transcript_rounds'));
  const storeLoad = order.findIndex(({ sql }) => normalize(sql).startsWith('SELECT round, dedup_key, record'));
  const transcriptInsert = order.findIndex(({ sql }) => normalize(sql).startsWith('INSERT INTO transcript_rounds'));
  const runQueueInsert = order.findIndex(({ sql }) => normalize(sql).startsWith('INSERT INTO run_queue'));
  const begin = order.findIndex(({ sql }) => sql === 'BEGIN');
  const commit = order.findIndex(({ sql }) => sql === 'COMMIT');

  assert.ok(begin < messageInsert && messageInsert < storeProbe && storeProbe < transcriptInsert);
  assert.ok(transcriptInsert < runQueueInsert && runQueueInsert < commit, 'transcript INSERT 位于入队之前且同属提交事务');
  assert.ok(begin < transcriptInsert && transcriptInsert < commit);
  // 预写与读取都只用传入的事务 client（同一连接：order 是单 client 的流水）。
  // #501：自 0.33 #765 起，全新预写（MISS）在落 `:input:` 行前会调**第三根探针 `loadRawRows`** 结清悬空
  // `tool_use`；它与 `load()` **共用同一条 SELECT** ⇒ 事务内出现**恰好一条**全量形状 SELECT（就是探针，
  // 引擎仍从不调 `store.load` 方法）；点查命中（HIT）路径不触发探针。
  const fullLoadCount = order.filter(({ sql }) => normalize(sql).startsWith('SELECT round, dedup_key, record')).length;
  assert.equal(fullLoadCount, 1, '#501：MISS 快路径只发一条全量形状 SELECT = loadRawRows 探针（非引擎退回 store.load）');
  assert.ok(storeLoad > storeProbe && storeLoad < transcriptInsert,
    '#501：探针在两点查之后、写 :input: 行之前，且同属提交事务');
  assert.equal(order.filter(({ sql }) => normalize(sql).startsWith('SELECT record FROM transcript_rounds')).length, 1,
    'appendUserTurn 只点查一次，且与业务写入同一事务连接');
  assert.equal(order.filter(({ sql }) => normalize(sql).startsWith('SELECT MAX(round)')).length, 1,
    '未命中后取一次 MAX(round)');
  assert.equal(state.transcriptRows.length, 4);
  assert.equal(posted.run.status, 'queued');

  const insert = order[transcriptInsert];
  const sql = normalize(insert.sql);
  assert.match(sql, /VALUES \(NULL, \$1, \$2, \$3, \$4, false, \$5, NULL\)/);
  assert.match(sql, /ON CONFLICT \(transcript_key, dedup_key\) WHERE transcript_key IS NOT NULL DO NOTHING/);
  assert.deepEqual(order[storeProbe].params, [PM_SESSION_ID, `${PM_SESSION_ID}:input:m1`],
    '点查只取本 session key + 该 messageId 的 dedupKey');
  assert.deepEqual(insert.params.slice(0, 3), [PM_SESSION_ID, `${PM_SESSION_ID}:input:m1`, 7]);
  const userMessageInsert = order[messageInsert];
  // P3 PR②b B2（写入点①）：用户行的 `content` 恒为空串字面量（正文不再写进 messages），
  // 入参只剩 锚点元数据（session_id/seq/attachments）。
  assert.match(normalize(userMessageInsert.sql), /VALUES \(\$1, \$2, 'user', '', \$3\)/);
  assert.equal(userMessageInsert.params.length, 3, '用户输入文本不再作为 messages INSERT 的参数');
  assert.equal(userMessageInsert.params[2], JSON.stringify([{ kind: 'file', path: '/repo/readme.md', name: 'readme.md' }]));
  assert.ok(!JSON.stringify(userMessageInsert.params).includes(content), '用户正文不得出现在锚点行参数里');
  assert.equal(posted.message.content, content, '202 响应体回显请求正文（前端气泡渲染依赖）');
  const expectedMessages = [{ role: 'user', content: [{ type: 'text', text: content }] }];
  const record = JSON.parse(insert.params[3]);
  assert.deepEqual(record, {
    round: 7,
    roundKey: `${PM_SESSION_ID}:input:m1`,
    dedupKey: `${PM_SESSION_ID}:input:m1`,
    messages: expectedMessages,
    ts: record.ts,
  });
  assert.equal(typeof record.ts, 'string');
  assert.equal(new Date(record.ts).toISOString(), record.ts);
  assert.deepEqual(JSON.parse(insert.params[4]), expectedMessages);
  assert.equal(state.transcriptRows.at(-1).round, 7, 'round 由引擎 appendUserTurn 从 loadMaxRound 结果复用现有 max(round)');
});

test('P3 PR②a：重放相同 transcript INSERT 时，部分唯一冲突使 transcript 只保留一行', async () => {
  const { pool, order, state } = postMessageClient();
  await postMessage(pool, {
    userId: 'u1',
    sessionId: PM_SESSION_ID,
    content: '重放文本',
    attachments: [],
  });
  const transcriptWrite = order.find(({ sql }) => sql.includes('INSERT INTO transcript_rounds'));
  const client = await pool.connect();
  await client.query(transcriptWrite.sql, transcriptWrite.params);
  client.release();

  assert.equal(state.transcriptInsertAttempts, 2);
  assert.equal(state.transcriptRows.length, 1);
  assert.ok(order.filter(({ sql }) => sql.includes('INSERT INTO transcript_rounds'))
    .every(({ sql }) => /ON CONFLICT \(transcript_key, dedup_key\) WHERE transcript_key IS NOT NULL DO NOTHING/.test(sql)));
});

test('0.17.0 appendUserTurn：点查命中同 dedupKey 时引擎直接判幂等，不再发第二笔 INSERT、也不再取 MAX(round)', async () => {
  // 崩溃重跑/顺序重放语义：同 messageId 的预写在 store 已有同 dedupKey 记录时 written=false，
  // 引擎不发 appendRound（DB 的 ON CONFLICT 只作并发防线，不再是幂等主判据）。
  const { pool, order, state } = postMessageClient();
  await postMessage(pool, {
    userId: 'u1', sessionId: PM_SESSION_ID, content: '首轮文本', attachments: [],
  });
  // 同一 fake client 再发一次：messages INSERT 仍返回同一 messageId（m1）→ dedupKey 相同。
  await postMessage(pool, {
    userId: 'u1', sessionId: PM_SESSION_ID, content: '首轮文本', attachments: [],
  });

  assert.equal(state.transcriptInsertAttempts, 1, '第二次 postMessage 因 appendUserTurn 幂等判据命中，不发起 INSERT');
  assert.equal(state.transcriptRows.length, 1);
  const n = (prefix) => order.filter(({ sql }) => sql.replace(/\s+/g, ' ').trim().startsWith(prefix)).length;
  assert.equal(n('SELECT record FROM transcript_rounds'), 2, '两次调用各点查一次（幂等判据读自同一事务连接）');
  assert.equal(n('SELECT MAX(round)'), 1, '第二次点查即命中→不再取 MAX(round)');
  // #501：首次 MISS 会调一次 loadRawRows 探针（与 load 同一条 SELECT）；第二次点查命中→不再取 MAX(round)、也不再探针。
  assert.equal(n('SELECT round, dedup_key, record'), 1, '#501：仅首次 MISS 发一条 loadRawRows 探针（HIT 不探针）');
});

test('0.15.0 appendUserTurn：空 transcript 首轮预写 round=0，有历史轮时复用现有最大 round（不 +1）', async () => {
  const roundFor = async (existingRounds) => {
    const { pool, order } = postMessageClient({ existingRounds });
    await postMessage(pool, {
      userId: 'u1', sessionId: PM_SESSION_ID, content: '新输入', attachments: [],
    });
    const insert = order.find(({ sql }) => sql.replace(/\s+/g, ' ').trim().startsWith('INSERT INTO transcript_rounds'));
    return insert.params[2];
  };
  assert.equal(await roundFor([]), 0, '空 transcript：种子路径 round=0');
  assert.equal(await roundFor([0]), 0, '只有 round 0：复用它（引擎 resume 从最大 round 续起，预写不得 +1）');
  assert.equal(await roundFor([3, 1, 2]), 3, '多轮取最大');
});

test('issue #114：首条消息 ≤30 字 → 标题 = 原文（不加 `…`）', async () => {
  const { order, state, titles } = await runPostMessage({}, { content: '修复登录页白屏' });
  assert.equal(titleStmt(order).params[1], '修复登录页白屏');
  assert.equal(state.title, '修复登录页白屏');
  assert.deepEqual(titles, ['修复登录页白屏']);
});

test('issue #114：已有标题（title 非空）→ 幂等不动、不回调', async () => {
  const { order, titles } = await runPostMessage({ title: '我的标题' }, { content: '新的一条很长的用户消息内容超过三十个字符了吧' });
  assert.equal(titleStmt(order), undefined, '标题非空 → 不发 UPDATE');
  assert.deepEqual(titles, []);
});

test('issue #114：title_source=manual 且标题空 → 不动（手工优先守卫）', async () => {
  const { order, titles } = await runPostMessage({ title: '', title_source: 'manual' }, { content: '随便一条消息' });
  assert.equal(titleStmt(order), undefined, 'manual 行绝不写默认标题');
  assert.deepEqual(titles, []);
});

test('issue #114：ERIX_SESSION_AUTO_TITLE=0（开关关闭）→ 首条截断标题照样生效（解耦）', async () => {
  const prev = process.env.ERIX_SESSION_AUTO_TITLE;
  process.env.ERIX_SESSION_AUTO_TITLE = '0';
  try {
    const { order, titles } = await runPostMessage({}, { content: '修复登录页白屏' });
    assert.equal(titleStmt(order)?.params[1], '修复登录页白屏', '默认命名不读 #88 开关');
    assert.deepEqual(titles, ['修复登录页白屏']);
  } finally {
    if (prev === undefined) delete process.env.ERIX_SESSION_AUTO_TITLE;
    else process.env.ERIX_SESSION_AUTO_TITLE = prev;
  }
});

test('issue #114：并发抢占（UPDATE 命中 0 行）→ 不回调（安静放弃）', async () => {
  const { pool, order } = postMessageClient({ title: '', title_source: 'auto' });
  const client = await pool.connect();
  const origQuery = client.query.bind(client);
  // 让标题 UPDATE 恒返回 0 行（模拟事务外并发 PATCH 已置 manual/标题非空）
  client.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('UPDATE chat_sessions SET title =')) { order.push({ sql, params }); return { rows: [] }; }
    return origQuery(sql, params);
  };
  const titles = [];
  await postMessage({
    // issue #905：预检在开业务事务**之前**走 `pool.query` ⇒ 这里也要顶上「上游配好了」这条前置条件
    //（只认那一条语句，余下照旧由事务内 client 接管）。
    async query(sql) {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (!/^SELECT 1 FROM fde_llm_bindings b\b/.test(s)) throw new Error(`unexpected pool SQL: ${sql}`);
      return { rows: [{ '?column?': 1 }] };
    },
    connect: async () => client,
  }, {
    userId: 'u1', sessionId: PM_SESSION_ID, content: 'hi', attachments: [], onSessionTitle: (t) => titles.push(t),
  });
  assert.deepEqual(titles, [], '0 行（被抢占）不推送');
});

// ---------------------------------------------------------------------------
// evaluateAutoTitle：fake pool 集成（#322 起 portal 自己生成标题；测试只注入假 fetch，零网络）
// ---------------------------------------------------------------------------

const CFG = { sessionAutoTitle: true, sessionAutoTitleMinNew: 3 };

/** 可编排 fake pool：一张 chat_sessions 行 + messages 数组（+ 可选的 FDE 活绑定，#322 自动生成用）。 */
function titlePool({ session = {}, messages = [], transcriptRows = [], binding = null,
  runtimeRows = [] } = {}) {
  const queries = [];
  const sess = {
    id: 's1', user_id: 'u1', title: '', title_source: 'auto', cwd: '~/projects/demo',
    auto_title_seq: null, last_seq: 1, status: 'active', ...session,
  };
  // P3 PR②b B1：首条 / 最新 user 正文改走 session-text（锚点 + transcript 投影）。
  const anchored = messages.map((m, index) => ({
    id: m.id ?? `tu${index + 1}`,
    session_id: 's1',
    run_id: m.run_id ?? null,
    synthetic: false,
    attachments: [],
    ...m,
  }));
  const sessionText = createSessionTextHandler({ messages: anchored, transcriptRows, sessionId: 's1' });
  const pool = {
    queries,
    updates: [],
    anchoredMessages: anchored,
    async query(sql, params = []) {
      queries.push({ sql, params });
      const hit = sessionText(sql, params);
      if (hit) return hit;
      if (sql.startsWith('SELECT id, user_id, title, title_source')) {
        return { rows: sess.status === 'gone' ? [] : [{ ...sess }] };
      }
      if (sql.includes('count(*)::int')) {
        const n = anchored.filter((m) => m.role === 'user' && m.seq > params[1]).length;
        return { rows: [{ n }] };
      }
      // #322：自动生成要读该 FDE 的活绑定（`llm.js` `getFdeLlmConfig`）；缺 binding 时上面的
      // `return { rows: [] }` 就是「没有活绑定」的自然形态。
      if (sql.includes('FROM fde_llm_bindings')) {
        return { rows: binding ? [binding] : [] };
      }
      if (sql.includes('FROM runtime_settings')) {
        // #677 P3 第三批：evaluateAutoTitle 现读 `session.auto_title_min_new` 热旋钮会发这一次整表读；
        // 缺省空行 ⇒ 回落 config/默认（与真实库无这行同形）。
        return { rows: runtimeRows };
      }
      if (sql.startsWith('UPDATE chat_sessions')) {
        // 模拟 DB 守卫：UPDATE 只写 title_source='auto' 的行
        if (sess.title_source !== 'auto') return { rows: [], rowCount: 0 };
        sess.title = params[1];
        sess.auto_title_seq = sess.last_seq;
        pool.updates.push({ title: params[1] });
        return { rows: [{}], rowCount: 1 };
      }
      return { rows: [] };
    },
  };
  return pool;
}

test('evaluateAutoTitle：生成成功 → 清洗后落库（auto_title_seq 推进）+ SSE 通知', async () => {
  // #322：标题由 portal 自己生成（旧「消费 worker 上报」的路径已退役），这里用假 fetch 顶上生成那一层。
  const pool = withBinding(finishedRunSession());
  const f = fakeChatFetch({ content: '「修复登录白屏」' });
  const notified = [];
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', runId: 'r1', config: AUTO_CFG, fetchImpl: f.fetchImpl,
    notify: (sid, events) => notified.push({ sid, events }),
    log: { warn() {}, info() {} },
  });
  assert.equal(title, '修复登录白屏', '引号包裹被清洗');
  assert.equal(notified.length, 1, '标题更新经 SSE 推送');
  assert.equal(notified[0].events[0].type, 'session_updated');
  assert.equal(notified[0].events[0].payload.title, '修复登录白屏');
  assert.equal(pool.updates.length, 1, '落库一次');
});

test('evaluateAutoTitle：生成拿不到（该 FDE 无活绑定）→ 降级首条用户消息截断', async () => {
  const long = '帮我修复登录页面的白屏问题并补充单元测试覆盖边界情况尤其会话过期'.repeat(2);
  const expected = Array.from(long.replace(/\s+/g, ' ').trim()).slice(0, AUTO_TITLE_MAX_LEN).join('');
  for (const withRun of [false, true]) {
    const pool = titlePool({ messages: [{ role: 'user', content: long, seq: 1, ...(withRun ? { run_id: 'r1' } : {}) }] });
    const title = await evaluateAutoTitle(pool, {
      sessionId: 's1', runId: withRun ? 'r1' : undefined, config: CFG, log: { warn() {}, info() {} },
    });
    assert.equal(title, expected, `runId=${withRun ? 'r1' : '缺省'} → 降级 = 首条消息截断 30 字符`);
  }
});

test('evaluateAutoTitle：生成的标题超 30 字符 → 清洗截断后落库', async () => {
  const pool = withBinding(finishedRunSession());
  const f = fakeChatFetch({ content: '长'.repeat(50) });
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', runId: 'r1', config: AUTO_CFG, fetchImpl: f.fetchImpl,
    log: { warn() {}, info() {} },
  });
  assert.equal(title, '长'.repeat(AUTO_TITLE_MAX_LEN), '30 字上限（#322 前后一字未变，只是清洗动作只剩一处）');
});

// #1301 item 9 / #1314 S2：子会话（kind='subagent'）不生成自动标题；'main' 照旧。
// mock 层说明：titlePool 的 mock 把 `kind` 作为 SELECT 行的**列值**返回（模拟已过 0070、kind 有值的库），
// 所以本组测的是 `s.kind !== undefined && s.kind !== 'main'` 的**按值门控**那条路径。另一条路径——
// 物理缺列（旧库未过 0070）——不会走到那行（SELECT 本身报错 ⇒ 外层 catch 降级为 null），不在本组覆盖内。
test('evaluateAutoTitle：kind=\'subagent\' 子会话 ⇒ 直接不生成（不查 transcript、不落库）', async () => {
  const pool = titlePool({ session: { kind: 'subagent' }, messages: [{ role: 'user', content: '数一下文件', seq: 1 }] });
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', runId: 'r1', config: CFG, log: { warn() {}, info() {} },
  });
  assert.equal(title, null, '子会话不自动起标题');
  assert.equal(pool.updates.length, 0, '子会话不写 chat_sessions.title');
  assert.ok(!pool.queries.some((q) => q.sql.includes('UPDATE chat_sessions')), '根本不进 UPDATE');
});

test('evaluateAutoTitle：kind=\'main\' 主会话 ⇒ 照常生成（不被 kind 门控误拦）', async () => {
  const pool = titlePool({ session: { kind: 'main' }, messages: [{ role: 'user', content: '帮我修复登录页白屏问题', seq: 1 }] });
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', runId: 'r1', config: CFG, log: { warn() {}, info() {} },
  });
  assert.notEqual(title, null, '主会话 kind=main 不被拦，照旧走到生成/降级链');
});

test('evaluateAutoTitle：生成不合规（仅空引号）且首条消息为空 → 末级降级 cwd basename', async () => {
  const pool = withBinding(titlePool({
    session: { cwd: '~/projects/demo_app' },
    messages: [{ role: 'user', content: '   ', seq: 1, run_id: 'r1' }],
  }));
  const f = fakeChatFetch();
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', runId: 'r1', config: AUTO_CFG, fetchImpl: f.fetchImpl,
    log: { warn() {}, info() {} },
  });
  assert.equal(f.calls.length, 0, '这个夹具里没有 assistant 锚点 ⇒ 没有输入 ⇒ 不发请求，直接走降级链');
  assert.equal(title, 'demo_app', '末级降级 = cwd basename');
});

test('evaluateAutoTitle：manual 行绝不覆盖（并发手工 PATCH 语义）', async () => {
  const pool = titlePool({
    session: { title: '我手工起的名', title_source: 'manual' },
    messages: [{ role: 'user', content: '随便聊聊', seq: 9 }],
  });
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', config: CFG, log: { warn() {}, info() {} },
  });
  assert.equal(title, null);
  assert.equal(pool.updates.length, 0, 'manual 行零 UPDATE');
});

test('evaluateAutoTitle：minNew 现读热旋钮——DB 行降低阈值 ⇒ 本轮就刷新（M-1 改回快照 ⇒ 这一格红）',
  async () => {
    // 同一组消息（新 user 轮=2，与现标题关键词重叠⇒漂移启发式不触发），只改 DB 里的
    // `session.auto_title_min_new`：无行时走 config 的 3 ⇒ 2<3 不刷新；DB 写 2 ⇒ 2>=2 刷新。
    // ⇒ “下一轮评估用新值”必须由现读实现；若消费者退回启动快照（只读 config=3）⇒ 两路
    //   都返回 null ⇒ 第二断言红。
    invalidateAutoTitleMinNewCache();
    const session = { title: '修复登录 bug', title_source: 'auto', auto_title_seq: 10, last_seq: 12 };
    const msgs = [
      { role: 'user', content: '登录页面又白屏了', seq: 11 },
      { role: 'user', content: '登录还是不对', seq: 12 },
    ];
    // ① 库里没这行 ⇒ config 快照 3 ⇒ 2<3 防抖不刷新 ⇒ 返回 null、零 UPDATE。
    const poolA = titlePool({ session, messages: msgs });
    const titleA = await evaluateAutoTitle(poolA, {
      sessionId: 's1', config: CFG, log: { warn() {}, info() {} },
    });
    assert.equal(titleA, null, 'minNew=3 时 2 轮新消息不够阈值 ⇒ 不刷新');
    assert.equal(poolA.updates.length, 0, '未达阈值 ⇒ 零 UPDATE');
    // ② 库里写了 min_new=2 ⇒ 2>=2 刷新 ⇒ 降级链落库（无活绑定⇒首条用户消息截断）。
    invalidateAutoTitleMinNewCache();
    const poolB = titlePool({
      session, messages: msgs,
      runtimeRows: [{ key: 'session.auto_title_min_new', value: 2 }],
    });
    const titleB = await evaluateAutoTitle(poolB, {
      sessionId: 's1', config: CFG, log: { warn() {}, info() {} },
    });
    assert.ok(titleB, 'DB 把阈值降到 2 ⇒ 本轮就刷新（现读生效，不是启动快照）');
    assert.equal(poolB.updates.length, 1, '刷新⇒恰好一条 UPDATE');
    invalidateAutoTitleMinNewCache();
  });

test('evaluateAutoTitle：UPDATE 命中 0 行（评估期间被改 manual）→ 安静放弃、不推 SSE', async () => {
  // 模拟竞态：SELECT 时还是 auto，UPDATE 时被并发 PATCH 置 manual → rowCount=0。
  const pool = titlePool({
    messages: [{ role: 'user', content: '修 bug', seq: 1 }],
  });
  const orig = pool.query.bind(pool);
  pool.query = async (sql, params) => {
    if (sql.startsWith('UPDATE chat_sessions')) {
      // 并发 PATCH 已提交：本 UPDATE 的 WHERE title_source='auto' 不再命中
      return { rows: [], rowCount: 0 };
    }
    return orig(sql, params);
  };
  const notified = [];
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', config: CFG,
    notify: (sid, events) => notified.push(events),
    log: { warn() {}, info() {} },
  });
  assert.equal(title, null, '0 行视为未更新');
  assert.equal(notified.length, 0, '不推 session_updated');
});

test('evaluateAutoTitle：防抖——未到 N 轮且话题未漂移 → 不刷新', async () => {
  const pool = titlePool({
    session: { title: '修复登录 bug', auto_title_seq: 5, last_seq: 7 },
    messages: [
      { role: 'user', content: '修复登录 bug', seq: 1 },
      { role: 'user', content: '登录页颜色再调下', seq: 7 }, // 与标题有重合（登录）
    ],
  });
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', config: CFG, log: { warn() {}, info() {} },
  });
  assert.equal(title, null);
  assert.equal(pool.updates.length, 0);
});

test('evaluateAutoTitle：≥N 轮新 user 消息 → 刷新（即使话题相关）', async () => {
  const pool = titlePool({
    session: { title: '修复登录 bug', auto_title_seq: 5, last_seq: 8 },
    messages: [
      { role: 'user', content: '修复登录 bug', seq: 1 },
      { role: 'user', content: '登录页补充日志', seq: 6 },
      { role: 'user', content: '登录报错处理', seq: 7 },
      { role: 'user', content: '登录页收尾', seq: 8 },
    ],
  });
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', config: CFG, log: { warn() {}, info() {} },
  });
  // 没有活绑定 ⇒ 生成那一层静默跳过（零次上游请求），刷新照旧发生，标题走降级链（首条用户消息）。
  assert.equal(title, '修复登录 bug', '刷新判据没变，只是标题来源从「容器上报」换成「portal 生成 → 降级链」');
  assert.equal(pool.updates.length, 1);
});

test('evaluateAutoTitle：开关关闭（ERIX_SESSION_AUTO_TITLE=0）→ no-op', async () => {
  const pool = titlePool({ messages: [{ role: 'user', content: 'hi', seq: 1 }] });
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', config: { sessionAutoTitle: false, sessionAutoTitleMinNew: 3 },
    log: { warn() {}, info() {} },
  });
  assert.equal(title, null);
  assert.equal(pool.queries.length, 0, '开关关闭时连 DB 都不查');
});

test('evaluateAutoTitle：会话已归档/不存在 → 安静跳过', async () => {
  const pool = titlePool({ session: { status: 'gone' }, messages: [{ role: 'user', content: 'hi', seq: 1 }] });
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', config: CFG, log: { warn() {}, info() {} },
  });
  assert.equal(title, null);
});

test('evaluateAutoTitle：评估链抛错（DB 故障）→ 吞掉返回 null，不向上抛', async () => {
  const pool = { query: async () => { throw new Error('db down'); } };
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', config: CFG, log: { warn() {}, info() {} },
  });
  assert.equal(title, null);
});

// ---------------------------------------------------------------------------
// P3 PR②b B1 ②③：自动标题降级链（首条）与话题漂移启发式（最新）的取数来源 = transcript 投影
// ---------------------------------------------------------------------------

test('P3 PR②b ②：降级链首条 user 正文取自 transcript（锚点正文只作 legacy 兜底）', async () => {
  const pool = titlePool({
    messages: [{ role: 'user', content: '锚点旧标题文本', seq: 1 }],
    transcriptRows: [inputTranscriptRow({ sessionId: 's1', messageId: 'tu1', text: 'transcript 首条正文', round: 1 })],
  });
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', config: CFG, log: { warn() {}, info() {} },
  });
  assert.equal(title, 'transcript 首条正文', '首条正文取自 transcript，不是 messages.content');
  assert.equal(pool.updates.length, 1);
});

test('P3 PR②b ③：话题漂移启发式用 transcript 的最新 user 正文（transcript 与锚点不同 → 以 transcript 判漂移）', async () => {
  // 现标题与**锚点**正文关键词重合（若仍读 messages.content → 判「未漂移」→ 不刷新），
  // 但 transcript 里的最新正文是全新话题 → 读 transcript 才判出漂移并刷新。
  const pool = titlePool({
    session: { title: '修复登录 bug', auto_title_seq: 5, last_seq: 6 },
    messages: [
      { role: 'user', content: '修复登录 bug', seq: 1 },
      { role: 'user', content: '登录页收尾', seq: 6 }, // 与标题重合（锚点侧）
    ],
    transcriptRows: [
      inputTranscriptRow({ sessionId: 's1', messageId: 'tu2', text: '数据库迁移脚本评审', round: 2 }),
    ],
  });
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', config: CFG, log: { warn() {}, info() {} },
  });
  assert.equal(title, '修复登录 bug', `刷新后降级标题 = 首条 transcript/锚点正文（got ${title}）`);
  assert.equal(pool.updates.length, 1, 'transcript 最新正文与标题零重合 → 判漂移 → 刷新（读锚点则不会刷新）');
});

// ---------------------------------------------------------------------------
// issue #322：自动改名的**生成者换到 portal 自己**（`generateAutoTitle` → `title-llm.js` → `llm-chat.js`）。
// 这一节钉的四件事：① 确实发了一次形状正确的对话请求（输入 = 会话最后一段助手文本）；
// ② 绑定缺失 / 网关失败（5xx / 网络错 / 超时）三种情形**一律静默退到降级链**，绝不抛错、绝不新增错误码；
// ③ 清洗与长度口径与手工改名同一个出口（同一个系统提示、同一个 `max_tokens`）；
// ④ 旧容器上报的 `title` 仍被接受（兼容面），但不再是生成来源。
// 隔离约定：注入假 fetch（`llm-chat.js` 的 `fetchImpl`），零网络；LLM 失败路径也不碰真模型。
// ---------------------------------------------------------------------------

/** 测试用上游 key（断言它绝不出现在日志/返回值里）。 */
const AUTO_KEY = 'sk-auto-secret-987654';
/** FDE 活绑定行（形态同 `llm.js` `getFdeLlmConfig` 读的那一行）。 */
const autoBinding = (over = {}) => ({
  fde_id: 'u1', api_key: AUTO_KEY, state: 'active', gateway: 'litellm',
  provider_id: 'deepseek', main_model_id: 'mi-deepseek', main_model_name: 'deepseek-flash',
  embedding_model_id: null, embedding_model_name: null, vision_model_id: null, vision_model_name: null,
  ...over,
});
/** 带网关地址的 config（生产里由 `loadConfig` 给出；这里手工注入，值与 `config.js` 缺省一致）。 */
const AUTO_CFG = { sessionAutoTitle: true, sessionAutoTitleMinNew: 3, llmGatewayAdminUrl: 'http://station-litellm:4000' };

/**
 * 假 fetch：只接对话请求，返回可编排的上游响应。
 * @param {object} [o] `content`=模型回的文本；`status`=HTTP 码；`reject`=网络错误；`hang`=永不 resolve（测超时）
 */
function fakeChatFetch({ content = '登录页白屏修复', status = 200, reject = null, hang = false } = {}) {
  const calls = [];
  const fetchImpl = (url, init) => {
    calls.push({ url, init, body: (() => { try { return JSON.parse(init.body); } catch { return null; } })() });
    if (reject) return Promise.reject(reject);
    if (hang) return new Promise(() => {});
    const ok = status >= 200 && status < 300;
    return Promise.resolve({
      ok,
      status,
      text: async () => (ok
        ? JSON.stringify({ choices: [{ message: { content } }] })
        : JSON.stringify({ error: { message: `upstream said no (key ${init.headers.Authorization})` } })),
    });
  };
  return { calls, fetchImpl };
}

/** 给 fake pool 装上「该 FDE 有活绑定」（#322 的生成路径要读 `fde_llm_bindings`）。 */
function withBinding(pool, binding = autoBinding()) {
  const orig = pool.query.bind(pool);
  pool.query = async (sql, params) => (sql.includes('FROM fde_llm_bindings') ? { rows: [binding] } : orig(sql, params));
  return pool;
}

/** 一条「跑完的 run」的最小会话：1 条 user 锚点 + 同 run 的 assistant 收尾（transcript 有正文）。 */
function finishedRunSession({ assistantAnchor = '锚点侧收尾旧文', assistantTranscript = '已完成：登录页白屏已修复，并补了回归用例', userText = '帮我修复登录页白屏' } = {}) {
  return titlePool({
    messages: [
      { role: 'user', content: userText, seq: 1, run_id: 'r1' },
      { role: 'assistant', content: assistantAnchor, seq: 2, run_id: 'r1' },
    ],
    transcriptRows: [engineTranscriptRow({ sessionId: 's1', runId: 'r1', round: 1, userText, assistantText: assistantTranscript })],
  });
}

test('#322 自动改名会生成：会话最后一段助手文本 → 一次 chat/completions → 清洗落库 + SSE', async () => {
  const pool = finishedRunSession({ ...{} });
  pool.query = ((orig) => async (sql, params) => {
    if (sql.includes('FROM fde_llm_bindings')) { pool.seenBinding = true; return { rows: [autoBinding()] }; }
    return orig(sql, params);
  })(pool.query.bind(pool));
  const f = fakeChatFetch({ content: '「登录页白屏修复」' });
  const notified = [];
  const logs = { warn: [], info: [] };
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', runId: 'r1', config: AUTO_CFG, fetchImpl: f.fetchImpl,
    notify: (sid, events) => notified.push(events),
    log: { warn: (m) => logs.warn.push(String(m)), info: (m) => logs.info.push(String(m)) },
  });

  assert.equal(f.calls.length, 1, '发了一次对话请求（生成者已是 portal，不再等 worker 上报）');
  assert.equal(f.calls[0].url, 'http://station-litellm:4000/v1/chat/completions', '走该 FDE 的网关（与手工改名同一个 admin/backend 地址）');
  assert.equal(f.calls[0].init.headers.Authorization, `Bearer ${AUTO_KEY}`, 'per-FDE 虚拟 key 只进 Authorization 头');
  const payload = f.calls[0].body;
  assert.equal(payload.model, 'deepseek-flash', '模型 = 活绑定的 data-plane model_name');
  assert.equal(payload.max_tokens, LLM_CHAT_DEFAULT_MAX_TOKENS, '#315 不变量：max_tokens 必发，且吃的就是 llm-chat 的默认 512');
  assert.equal(payload.temperature, 0.2, '与手工改名同一个温度（同一个出口）');
  assert.equal(payload.messages.length, 2);
  assert.equal(payload.messages[0].role, 'system');
  assert.equal(payload.messages[0].content, TITLE_SYSTEM_PROMPT, '系统提示 = title-llm.js 里那一份（两条路径共用）');
  assert.match(payload.messages[1].content, /已完成：登录页白屏已修复/, '输入 = 会话最后一段助手文本（transcript 投影）');
  assert.equal(payload.messages[1].content.includes('锚点侧收尾旧文'), false, '正文取自 transcript，不是 messages.content');

  assert.equal(title, '登录页白屏修复', '模型回的引号包裹被 sanitizeTitle 清洗');
  assert.equal(pool.updates.length, 1, '落库一次（WHERE title_source = auto 守卫不变）');
  assert.equal(notified.length, 1);
  assert.equal(notified[0][0].type, 'session_updated');
  assert.equal(logs.warn.length, 0, '成功路径不写 warn');
  assert.ok(logs.info.some((m) => m.includes('会话标题已更新')), '沿用既有 [auto-title] 日志口径');
});

test('#322 输入截断：助手正文进 prompt 前折叠空白并截 500 字（防超长输入白烧 token）', () => {
  const p = buildAutoTitlePrompt(`${'x'.repeat(600)} 尾部`);
  assert.equal(p.includes('尾部'), false, '超出 500 字的部分不进 prompt');
  assert.equal(p.split('\n').length, 4, '正文被折叠成一行（结构：抬头 / 正文 / 空行 / 「请只输出标题。」）');
  assert.equal(p.includes('助手在本次会话里的收尾回复'), true);
});

test('#322 降级①：该 FDE 没有活绑定 ⇒ 一次请求都不发、静默退到降级链、不抛错', async () => {
  const long = '帮我修复登录页面的白屏问题并补充单元测试覆盖边界情况尤其会话过期'.repeat(2);
  const pool = titlePool({ messages: [{ role: 'user', content: long, seq: 1, run_id: 'r1' }] });
  const f = fakeChatFetch();
  const logs = { warn: [], info: [] };
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', runId: 'r1', config: AUTO_CFG, fetchImpl: f.fetchImpl,
    log: { warn: (m) => logs.warn.push(String(m)), info: () => {} },
  });
  assert.equal(f.calls.length, 0, '无绑定 ⇒ 不发请求（也不该发：请求根本找不到 model/key）');
  assert.equal(title, Array.from(long.replace(/\s+/g, ' ').trim()).slice(0, AUTO_TITLE_MAX_LEN).join(''),
    '标题仍落得下来 = 首条用户消息截断（降级链一级没变）');
  assert.equal(pool.updates.length, 1);
  assert.equal(logs.warn.length, 0, '没配置是常态，不刷 warn');
});

test('#322 降级②：网关 5xx / 网络错误 / 超时 三种失败都静默退到降级链，绝不向上抛', async () => {
  const cases = [
    { name: '上游 500', fetch: fakeChatFetch({ status: 500 }), },
    { name: '网络错误', fetch: fakeChatFetch({ reject: new Error(`connect failed, key=${AUTO_KEY}`) }) },
    { name: '超时到点', fetch: fakeChatFetch({ hang: true }), timeoutMs: 40 },
  ];
  for (const c of cases) {
    const pool = finishedRunSession();
    const orig = pool.query.bind(pool);
    pool.query = async (sql, params) => (sql.includes('FROM fde_llm_bindings') ? { rows: [autoBinding()] } : orig(sql, params));
    const logs = { warn: [], info: [] };
    const title = await evaluateAutoTitle(pool, {
      sessionId: 's1', runId: 'r1', config: AUTO_CFG, fetchImpl: c.fetch.fetchImpl, timeoutMs: c.timeoutMs,
      log: { warn: (m) => logs.warn.push(String(m)), info: () => {} },
    });
    assert.equal(typeof title, 'string', `${c.name}：仍要落出一个标题（降级链接住）`);
    assert.ok(title.length > 0 && Array.from(title).length <= AUTO_TITLE_MAX_LEN, `${c.name}：标题非空且 ≤30 字`);
    assert.equal(pool.updates.length, 1, `${c.name}：落库一次，run 的终态处理不受影响`);
    assert.ok(logs.warn.some((m) => m.includes('[auto-title]')), `${c.name}：留一条可排障的 warn`);
    assert.equal(logs.warn.join('\n').includes(AUTO_KEY), false, `${c.name}：key 绝不进日志（连累上游回声也要脱敏）`);
  }
});

test('#322 生成清洗口径与手工改名完全一致（同一个出口，不是第二套语义）', async () => {
  // 与 `portal/test/session-ai-title.test.js` 钉的那条对齐：系统提示与输出预算在两条路径上是**同一个常量**。
  assert.equal(AI_TITLE_SYSTEM_PROMPT, TITLE_SYSTEM_PROMPT, 'sessions.js 的那个名字只是别名');
  assert.equal(AI_TITLE_MAX_TOKENS, LLM_CHAT_DEFAULT_MAX_TOKENS, '门户侧的预算就是 llm-chat 的默认（#315 的数只有一个定义点）');
  const pool = finishedRunSession();
  const orig = pool.query.bind(pool);
  pool.query = async (sql, params) => (sql.includes('FROM fde_llm_bindings') ? { rows: [autoBinding()] } : orig(sql, params));
  const f = fakeChatFetch({ content: `「${'长'.repeat(50)}」` });
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', runId: 'r1', config: AUTO_CFG, fetchImpl: f.fetchImpl, log: { warn() {}, info() {} },
  });
  assert.equal(title, '长'.repeat(AUTO_TITLE_MAX_LEN), '30 字上限由同一份 sanitizeTitle 兜住');
});

test('#322 上游回空文本 ⇒ 不写空标题，退到降级链（并留一条 warn）', async () => {
  const pool = finishedRunSession();
  const orig = pool.query.bind(pool);
  pool.query = async (sql, params) => (sql.includes('FROM fde_llm_bindings') ? { rows: [autoBinding()] } : orig(sql, params));
  const f = fakeChatFetch({ content: '   ' });
  const logs = [];
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', runId: 'r1', config: AUTO_CFG, fetchImpl: f.fetchImpl,
    log: { warn: (m) => logs.push(String(m)), info: () => {} },
  });
  assert.equal(f.calls.length, 1);
  assert.equal(title, '帮我修复登录页白屏', '退到降级链（首条用户消息）');
  assert.ok(logs.some((m) => m.includes('上游未返回可用标题')));
});

test('#322 title 字段兼容面：容器上报的 title 不再是生成来源（传了也不吃，标题走 portal 生成 → 降级链）', async () => {
  // `evaluateAutoTitle` 已不接 `agentTitle`；`internal.js` 收包侧只校类型不吃值（用例名见
  // `portal/test/internal.test.js`「U2 finish：`title` 字段兼容面」）。这里钉「传了也没用」。
  const pool = titlePool({ messages: [{ role: 'user', content: '随便聊聊', seq: 1, run_id: 'r1' }] });
  const f = fakeChatFetch();
  const title = await evaluateAutoTitle(pool, {
    sessionId: 's1', runId: 'r1', agentTitle: '「旧容器起的标题」', config: AUTO_CFG, fetchImpl: f.fetchImpl,
    log: { warn() {}, info() {} },
  });
  assert.equal(f.calls.length, 0, '没有活绑定 ⇒ 不发请求');
  assert.equal(title, '随便聊聊', '落库的是降级链标题，**不是**容器上报的那串（旧字段不再生成任何东西）');
  assert.equal(pool.updates.length, 1);
});

test('#322 结构锁：自动生成必须经 title-llm.js，不许在 session-title.js 里手搓 fetch/超时/max_tokens', () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../src/session-title.js'), 'utf8');
  assert.match(src, /from '\.\/title-llm\.js'/, '自动改名的生成必须走 portal 侧唯一生成入口 title-llm.js');
  assert.match(src, /generateTitle\(/, '生成调用点必须存在（删了就是「自动改名整个失效」，本条必须红）');
  assert.equal(/(?<![A-Za-z0-9_.])fetch\s*\(/.test(src), false, '本文件里不许自己拼 fetch（对话调用面归 llm-chat.js）');
  assert.equal(src.includes('new AbortController'), false, '超时归 llm-chat.js');
  assert.equal(/max_tokens\s*:/.test(src), false, '请求体（含 max_tokens 键）归 llm-chat.js 构造');
  assert.equal(src.includes('/chat/completions'), false, 'URL 拼接归 llm-chat.js');
});

test('#322 结构锁：portal 侧「发一次对话」只有一个构造点，标题生成只有一个入口', () => {
  const srcDir = path.resolve(import.meta.dirname, '../src');
  const read = (n) => fs.readFileSync(path.join(srcDir, n), 'utf8');
  // 只算**真调用**：llm-chat.js 里那个名字是定义（`export async function chatCompletion(`），不是调用。
  const callOf = (src) => (src.replace(/export\s+async\s+function\s+chatCompletion\s*\(/g, '')
    .match(/\bchatCompletion\s*\(/g) ?? []).length;
  const callers = fs.readdirSync(srcDir)
    .filter((n) => n.endsWith('.js'))
    .filter((n) => callOf(read(n)) > 0);
  // issue #974：教练判官（`coach-judge.js`）是**第二个**业务消费者。锁要守的不变式不是"只有一个消费者"，
  // 而是"**只有 `llm-chat.js` 一个构造点**"（URL / max_tokens / 超时 / key 头都在那里）⇒ 允许清单按名字列，
  // 新增消费者必须改这张清单（一次显式裁决），而不是让它悄悄多一处。`title-llm.js` 仍是标题的唯一入口。
  assert.deepEqual(callers, ['coach-judge.js', 'title-llm.js'],
    '`chatCompletion(` 的业务消费者只有这两个（标题生成 / 教练判官）；新增必须改这张清单');
  assert.equal(callOf(read('llm-chat.js')), 0, 'llm-chat.js 自己不再调用（它是出口，不是消费者）');

  const titleLlm = read('title-llm.js');
  assert.equal((titleLlm.match(/\bchatCompletion\s*\(/g) ?? []).length, 1,
    'title-llm.js 里只能有**一处** chatCompletion 调用（它就是那条唯一生成路径）；多一处 = 又起了第二条');
  for (const consumer of ['sessions.js', 'session-title.js']) {
    assert.match(read(consumer), /from '\.\/title-llm\.js'/, `${consumer} 必须从 title-llm.js 取生成能力（手工与自动同一条路径）`);
    assert.equal(/\bchatCompletion\s*\(/.test(read(consumer)), false, `${consumer} 不许绕过 title-llm.js 直接发对话`);
  }
});

test('#322 generateAutoTitle 单元面：没有 runId（拿不到「最后一段助手文本」）⇒ 直接 null，零次上游请求', async () => {
  const pool = titlePool({ binding: autoBinding(), messages: [{ role: 'user', content: '随便', seq: 1 }] });
  const f = fakeChatFetch();
  const logs = [];
  assert.equal(await generateAutoTitle(pool, {
    sessionId: 's1', userId: 'u1', config: AUTO_CFG, fetchImpl: f.fetchImpl, log: { warn: (m) => logs.push(String(m)) },
  }), null);
  assert.equal(f.calls.length, 0, '无 run ⇒ 无输入 ⇒ 不发请求（而不是发一个空 prompt 的请求）');
  assert.equal(logs.length, 0, '这条不是错误，不刷日志');
});
