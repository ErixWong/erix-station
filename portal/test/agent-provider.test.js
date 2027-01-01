// portal/test/agent-provider.test.js —— provider 构造的单测（issue #1362 切片 3a，§5.4/§5.7）。
//
// 只测两件事（不起真 LLM、不连库）：
//   ① `createAgentProvider` 把 init 形态喂给（可注入的）createProvider，且**不把 apiKey 写进日志**；
//   ② `resolveAgentProviderConfig` 从 `getFdeLlmConfig`（经 fake pool）拼 init，缺 key/模型 ⇒ null。
// 另钉一条：本模块镜像的阶段超时默认与 `runner/lib/llm-timeouts.js` 逐项相等（跨部署镜像不失配）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAgentProvider, resolveAgentProviderConfig, DEFAULT_AGENT_LLM_TIMEOUTS } from '../src/agent-provider.js';

test('createAgentProvider 注入 fake：透传 endpoint/apiKey/model + 显式阶段超时', () => {
  let seen = null;
  const fake = (cfg) => { seen = cfg; return { chat() {} }; };
  const prov = createAgentProvider({ baseUrl: 'http://gw:4000', apiKey: 'sk-topsecret', model: 'gpt-main' }, { createProvider: fake });
  assert.ok(prov && typeof prov.chat === 'function');
  assert.equal(seen.endpoint, 'http://gw:4000');
  assert.equal(seen.apiKey, 'sk-topsecret');
  assert.equal(seen.model, 'gpt-main');
  // 四项阶段超时都带上（绕开引擎 120s legacy 总闸）。
  assert.equal(typeof seen.timeouts.firstByteTimeoutMs, 'number');
  assert.equal(typeof seen.timeouts.streamIdleTimeoutMs, 'number');
  assert.equal(typeof seen.timeouts.streamTotalTimeoutMs, 'number');
  assert.equal(typeof seen.timeouts.requestTimeoutMs, 'number');
});

test('createAgentProvider：缺 endpoint/模型 ⇒ createProvider 抛（不吞）', () => {
  const throwing = (cfg) => {
    for (const [k, v] of [['endpoint', cfg.endpoint], ['apiKey', cfg.apiKey], ['model', cfg.model]]) {
      if (typeof v !== 'string' || v.trim() === '') throw new Error(`${k} must be non-empty`);
    }
    return { chat() {} };
  };
  assert.throws(() => createAgentProvider({ baseUrl: '', apiKey: 'k', model: 'm' }, { createProvider: throwing }));
  assert.throws(() => createAgentProvider({ baseUrl: 'http://g', apiKey: 'k', model: '' }, { createProvider: throwing }));
});

test('createAgentProvider：不向 console 记 apiKey', () => {
  const logs = [];
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  console.log = (...a) => logs.push(a);
  console.info = (...a) => logs.push(a);
  console.warn = (...a) => logs.push(a);
  console.error = (...a) => logs.push(a);
  try {
    createAgentProvider({ baseUrl: 'http://gw', apiKey: 'sk-DO-NOT-LEAK', model: 'm' }, { createProvider: () => ({ chat() {} }) });
  } finally {
    Object.assign(console, orig);
  }
  assert.ok(!logs.some((a) => a.some((x) => typeof x === 'string' && x.includes('sk-DO-NOT-LEAK'))), 'apiKey 不该进日志');
});

test('镜像的阶段超时默认逐项等于 runner/lib/llm-timeouts.js', async () => {
  const runner = await import('../../runner/lib/llm-timeouts.js');
  assert.deepEqual(DEFAULT_AGENT_LLM_TIMEOUTS, {
    firstByteTimeoutMs: runner.DEFAULT_LLM_TIMEOUTS.firstByteTimeoutMs,
    streamIdleTimeoutMs: runner.DEFAULT_LLM_TIMEOUTS.streamIdleTimeoutMs,
    streamTotalTimeoutMs: runner.DEFAULT_LLM_TIMEOUTS.streamTotalTimeoutMs,
    requestTimeoutMs: runner.DEFAULT_LLM_TIMEOUTS.requestTimeoutMs,
  });
});

/** 只服务 getFdeLlmConfig 那条 SELECT 的 fake pool。 */
function bindingPool(row) {
  return {
    query: async (sql) => {
      if (String(sql).includes('FROM fde_llm_bindings')) return { rows: row ? [row] : [] };
      return { rows: [] };
    },
  };
}
const bindingRow = (over = {}) => ({
  provider_id: 'litellm-cred', api_key: 'sk-vk', gateway: 'litellm', gateway_user_id: null, key_id: null, key_alias: 'a',
  state: 'active', main_model_id: 'm1', main_model_name: 'gpt-main', embedding_model_id: null, embedding_model_name: null,
  vision_model_id: null, vision_model_name: null, budget_usd: null, budget_period: null, ...over,
});

test('resolveAgentProviderConfig：活绑定 ⇒ {baseUrl,apiKey,model}，baseUrl 用注入的 gatewayUrl', async () => {
  const cfg = await resolveAgentProviderConfig(bindingPool(bindingRow()), 'user-1', { gatewayUrl: 'http://litellm-data:4000' });
  assert.deepEqual(cfg, { baseUrl: 'http://litellm-data:4000', apiKey: 'sk-vk', model: 'gpt-main' });
});

test('resolveAgentProviderConfig：缺 api_key ⇒ null', async () => {
  const cfg = await resolveAgentProviderConfig(bindingPool(bindingRow({ api_key: null })), 'user-1', { gatewayUrl: 'http://gw' });
  assert.equal(cfg, null);
});

test('resolveAgentProviderConfig：缺主模型名 ⇒ null', async () => {
  const cfg = await resolveAgentProviderConfig(bindingPool(bindingRow({ main_model_name: '' })), 'user-1', { gatewayUrl: 'http://gw' });
  assert.equal(cfg, null);
});

test('resolveAgentProviderConfig：无绑定行 ⇒ null', async () => {
  const cfg = await resolveAgentProviderConfig(bindingPool(null), 'user-1', { gatewayUrl: 'http://gw' });
  assert.equal(cfg, null);
});

test('resolveAgentProviderConfig：DB/查询异常 ⇒ 抛出（不吞成 null，不伪装未配置）', async () => {
  const dbErr = Object.assign(new Error('connection terminated'), { code: '08006' });
  const pool = { query: async () => { throw dbErr; } };
  await assert.rejects(() => resolveAgentProviderConfig(pool, 'user-1', { gatewayUrl: 'http://gw' }), (err) => err === dbErr);
});
