// issue #1204：coach 判官的 LLM 网关地址接线判据。
//
// portal 容器在桥接网络里：只有 `config.llmGatewayAdminUrl`（默认 http://station-litellm:4000）可达；
// `config.llmGatewayUrl` = LLM_GATEWAY_HOST = http://127.0.0.1:4100 是给 host 网络 Traefik 用的宿主
// 回环地址，容器内 ECONNREFUSED。标题链路已用 `llmGatewayAdminUrl ?? llmGatewayUrl`
// （session-title.js），判官此前漏了同一刀 ⇒ 判定永远拿不到 binding 或请求打向不可达地址。
//
// 这里钉四件事：a) 有 admin 地址时请求逐字打到它；b) 没有 admin 地址时退回 llmGatewayUrl（`??` 语义）；
// c) coach-loop.js 源码级锁住 `llmGatewayAdminUrl ?? llmGatewayUrl` 这个形态、不许再直传；d) 判官失败
// 日志前缀是 `[coach-judge]`（不再混在默认 `[llm-chat]` 里）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { makeDefaultDeps } from '../src/coach-loop.js';
import { judgeOnce } from '../src/coach-judge.js';

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

const ADMIN_URL = 'http://station-litellm:4000';
const LOOPBACK_URL = 'http://127.0.0.1:4100';
const MODEL_REPLY = '下一步：把 runner 的单测补上\n\nCOACH_VERDICT: CONTINUE';

const QUIET_LOG = { debug() {}, info() {}, warn() {}, error() {} };

/** 只喂判官路径需要的三类查询：绑定 / 管理台覆写提示词 / 属主 locale。 */
function makePool() {
  const seen = [];
  return {
    seen,
    async query(sql) {
      seen.push(sql);
      if (sql.includes('FROM fde_llm_bindings')) {
        return {
          rowCount: 1,
          rows: [{
            provider_id: 'p1', api_key: 'sk-test-key-012345', gateway: 'litellm', state: 'active',
            gateway_user_id: null, key_id: null, key_alias: 'k',
            main_model_id: 'm1', main_model_name: 'gpt-x',
            embedding_model_id: null, embedding_model_name: null,
            vision_model_id: null, vision_model_name: null,
            budget_usd: null, budget_period: null,
          }],
        };
      }
      if (sql.includes('FROM platform_prompts')) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('SELECT locale FROM users')) {
        return { rowCount: 1, rows: [{ locale: 'zh-CN' }] };
      }
      throw new Error(`测试没准备的 SQL：${sql.slice(0, 80)}`);
    },
  };
}

/** 记录 URL + 请求体的假 fetch（零网络）；必须 finally 还原 `globalThis.fetch`。 */
function withStubbedFetch(content) {
  const urls = [];
  const sent = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    urls.push(String(url));
    sent.push(JSON.parse(init.body));
    return {
      ok: true, status: 200, url,
      text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
    };
  };
  return { urls, sent, restore: () => { globalThis.fetch = original; } };
}

async function runDefaultJudge(cfg) {
  // 桩门：judgeOnce 读的是 process.env，被桩劫持就看不到真的请求。
  const savedStub = process.env.COACH_JUDGE_STUB;
  const savedAllow = process.env.ERIX_COACH_ALLOW_STUB;
  delete process.env.COACH_JUDGE_STUB;
  delete process.env.ERIX_COACH_ALLOW_STUB;
  const pool = makePool();
  const stub = withStubbedFetch(MODEL_REPLY);
  try {
    const deps = makeDefaultDeps(pool, cfg, QUIET_LOG, () => Date.now());
    const result = await deps.judge({
      candidate: { user_id: 'user-1', session_id: 's-1' },
      evidence: '事实：改动未提交',
    });
    return { pool, result, urls: stub.urls };
  } finally {
    stub.restore();
    if (savedStub === undefined) delete process.env.COACH_JUDGE_STUB; else process.env.COACH_JUDGE_STUB = savedStub;
    if (savedAllow === undefined) delete process.env.ERIX_COACH_ALLOW_STUB; else process.env.ERIX_COACH_ALLOW_STUB = savedAllow;
  }
}

test('#1204 a) 两个地址都在时，判官请求打到 llmGatewayAdminUrl（容器内可达的那个）', async () => {
  const { urls, result } = await runDefaultJudge({
    llmGatewayUrl: LOOPBACK_URL,
    llmGatewayAdminUrl: ADMIN_URL,
  });
  assert.equal(urls.length, 1, '应当恰好发一次 chat/completions 请求');
  assert.equal(urls[0], 'http://station-litellm:4000/v1/chat/completions');
  assert.equal(result.verdict, 'continue');
});

test('#1204 b) 没有 llmGatewayAdminUrl 时退回 llmGatewayUrl（钉 `??` 语义）', async () => {
  const { urls } = await runDefaultJudge({ llmGatewayUrl: LOOPBACK_URL });
  assert.equal(urls.length, 1);
  assert.equal(urls[0], 'http://127.0.0.1:4100/v1/chat/completions');
});

test('#1204 c) 源码锁：coach-loop.js 的判官必须走 llmGatewayAdminUrl ?? llmGatewayUrl', () => {
  const src = read('../src/coach-loop.js');
  assert.ok(
    src.includes('resolveTitleLlmProvider(pool, candidate.user_id, { gatewayUrl: cfg.llmGatewayAdminUrl ?? cfg.llmGatewayUrl })'),
    '判官解析 provider 时必须写成 { gatewayUrl: cfg.llmGatewayAdminUrl ?? cfg.llmGatewayUrl }',
  );
  const occurrences = src.split('gatewayUrl: cfg.llmGatewayUrl }').length - 1;
  assert.equal(occurrences, 0,
    'coach-loop.js 里不许再出现直传 cfg.llmGatewayUrl 的写法（容器内 ECONNREFUSED）');
});

test('#1204 d) 判官失败日志前缀是 [coach-judge]，且返回 llm_upstream_failed', async () => {
  const warns = [];
  const log = { debug() {}, info() {}, error() {}, warn: (m) => warns.push(String(m)) };
  const result = await judgeOnce({
    provider: { base_url: ADMIN_URL, api_key: 'sk-test-key-012345', model: 'gpt-x' },
    evidence: '事实：改动未提交',
    timeoutMs: 500,
    log,
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:4100'); },
  });
  assert.deepEqual(result, { verdict: null, advice: '', raw: '', error: 'llm_upstream_failed' });
  assert.ok(warns.length >= 1, '失败必须至少记一条 warn 日志');
  assert.match(warns[0], /^\[coach-judge\]/);
});
