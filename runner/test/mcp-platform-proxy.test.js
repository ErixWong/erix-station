// runner/test/mcp-platform-proxy.test.js —— 切片 3（docs/design/mcp-platform.md §5）
// agentd 侧的两个代理 + RUN_START 角色字段 + 旧 MCP 通道退役锁。
//
// 钉死的判据：
//   P1 `mcpCatalogResponse` 走 `GET /mcp/servers`（`internalRequest` 的 baseUrl=/api/internal），
//      把 `servers` 原样回给 worker；
//   P2 代取失败 ⇒ `{ok:false, servers:[]}` 回给 worker（**不抛**、不打死 run）；lease_lost 置 dropped；
//   P3 `mcpPlatformCallResponse` 走 `POST /mcp/call`，body **只**带 mark/tool/args；
//      成功/被拒/抛错三种回包形状，**不重试**（`retries: 0`）；
//   P4 `clampHubTimeoutMs` 等旧 hub 夹具已随旧 MCP 通道退役（源码锁）；
//   P5 `buildRoleStartFields`：非空才带，且 RUN_START 字面量真的展开了它；
//   P6 旧 MCP 消息常量/处理函数在 ipc.js 与 agentd.js 里彻底消失。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  mcpCatalogResponse,
  mcpPlatformCallResponse,
  buildRoleStartFields,
} from '../agentd.js';
import { MSG } from '../lib/ipc.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const agentdSrc = fs.readFileSync(path.join(HERE, '..', 'agentd.js'), 'utf8');
const ipcSrc = fs.readFileSync(path.join(HERE, '..', 'lib', 'ipc.js'), 'utf8');

/** 假 ctx：只带代理真正会碰的字段（worker 用一个假 send 收消息）。 */
function makeCtx({ runId = 'run-1' } = {}) {
  const sent = [];
  return {
    ctx: {
      runId,
      worker: { connected: true, send: (m) => sent.push(m) },
    },
    sent,
  };
}

test('P1 目录代理：GET /mcp/servers，servers 原样回给 worker', async () => {
  const { ctx, sent } = makeCtx();
  const seen = [];
  const servers = [{ id: 's1', mark: 'github', name: 'GitHub', description: '', tools: [] }];
  const out = await mcpCatalogResponse(ctx, { req_id: 7 }, {
    request: async (method, p, opts) => {
      seen.push({ method, p, opts });
      return { status: 200, data: { servers } };
    },
    logImpl: () => {},
  });
  assert.deepEqual(seen.map((s) => [s.method, s.p]), [['GET', '/mcp/servers']],
    '必须打 /mcp/servers（internalRequest 的 baseUrl 已带 /api/internal）');
  assert.equal(seen[0].opts.retries, 0, '目录代取不重试（失败就降级）');
  assert.deepEqual(out, { req_id: 7, ok: true, servers });
  assert.deepEqual(sent, [{ type: MSG.MCP_CATALOG_RESPONSE, req_id: 7, ok: true, servers }],
    '回给 worker 的必须是 mcp_catalog_response（req_id 要原样带回去）');
});

test('P2 目录代理失败：回 {ok:false} 不抛；lease_lost 置 dropped', async () => {
  const { ctx, sent } = makeCtx();
  const out = await mcpCatalogResponse(ctx, { req_id: 8 }, {
    request: async () => {
      const err = new Error('boom');
      err.code = 'network_error';
      throw err;
    },
    logImpl: () => {},
  });
  assert.equal(out.ok, false);
  assert.deepEqual(out.servers, []);
  assert.match(out.error, /network_error/);
  assert.equal(ctx.dropped, undefined, '非 lease_lost 不置 dropped');
  assert.equal(sent.length, 1, '失败也必须回一条消息（否则 worker 等满 10s 超时）');
  assert.equal(sent[0].type, MSG.MCP_CATALOG_RESPONSE);

  const { ctx: ctx2 } = makeCtx();
  await mcpCatalogResponse(ctx2, { req_id: 9 }, {
    request: async () => {
      const err = new Error('lease lost');
      err.code = 'lease_lost';
      throw err;
    },
    logImpl: () => {},
  });
  assert.equal(ctx2.dropped, true, 'lease_lost（claim 被抢）必须置 dropped（与其它内部调用同口径）');
  assert.equal(ctx2.dropReason, 'lease_lost', '#1314 Y1/Z1：dropReason 同步置 lease_lost（与 U2 跳过/重试判据一致）');
});

test('P3 调用代理：POST /mcp/call，body 只带 mark/tool/args；三种回包形状', async () => {
  const { ctx, sent } = makeCtx({ runId: 'run-2' });
  const seen = [];
  const result = { content: [{ type: 'text', text: 'ok' }] };
  const out = await mcpPlatformCallResponse(
    ctx,
    { req_id: 11, mark: 'github', tool: 'github_list', args: { a: 1 }, run_id: 'run-2', token: 'should-be-dropped' },
    {
      request: async (method, p, opts) => {
        seen.push({ method, p, opts });
        return { status: 200, data: { ok: true, result } };
      },
      logImpl: () => {},
    },
  );
  assert.deepEqual(seen.map((s) => [s.method, s.p]), [['POST', '/mcp/call']]);
  assert.deepEqual(seen[0].opts.body, { mark: 'github', tool: 'github_list', args: { a: 1 } },
    'body 只带 mark/tool/args——身份由 token 决定，body 不许夹带别的字段');
  assert.equal(seen[0].opts.retries, 0, '平台调用不重试（有副作用）');
  assert.deepEqual(out, { req_id: 11, ok: true, result });
  assert.deepEqual(sent, [{ type: MSG.MCP_PLATFORM_CALL_RESPONSE, req_id: 11, ok: true, result }]);

  // 非对象 args 归一成 {}
  await mcpPlatformCallResponse(ctx, { req_id: 12, mark: 'm', tool: 't', args: [1] }, {
    request: async (_m, _p, opts) => {
      assert.deepEqual(opts.body.args, {}, '数组 args 必须归一成 {}');
      return { status: 200, data: { ok: true, result } };
    },
    logImpl: () => {},
  });

  // 200 但 ok:false（平台侧拒绝）
  const rejected = await mcpPlatformCallResponse(ctx, { req_id: 13, mark: 'm', tool: 't', args: {} }, {
    request: async () => ({ status: 200, data: { ok: false, error: { code: 'mcp_policy_denied', message: 'no' } } }),
    logImpl: () => {},
  });
  assert.deepEqual(rejected.error, { code: 'mcp_policy_denied', message: 'no' });

  // 抛错（非 2xx 由 internalRequest 抛）⇒ ok:false，不打死 worker
  const { ctx: ctx2 } = makeCtx();
  const thrown = await mcpPlatformCallResponse(
    ctx2, { req_id: 14, mark: 'm', tool: 't' },
    {
      request: async () => {
        const err = new Error('denied');
        err.code = 'mcp_policy_denied';
        throw err;
      },
      logImpl: () => {},
    },
  );
  assert.equal(thrown.ok, false);
  assert.equal(thrown.error.code, 'mcp_policy_denied');
});

test('P3b 调用代理的 handler 走异步回包且不抛（源码锁）', () => {
  assert.match(agentdSrc, /case MSG\.MCP_CATALOG_REQUEST:[\s\S]{0,400}void mcpCatalogResponse\(ctx, msg\)/);
  assert.match(agentdSrc, /case MSG\.MCP_PLATFORM_CALL:[\s\S]{0,400}void mcpPlatformCallResponse\(ctx, msg\)/);
  assert.match(agentdSrc, /retries: 0/, '代理内部异步回包，失败必须内化成 ok:false（不卡消息循环）');
});

test('P5 RUN_START 角色字段：非空才带；字面量真的展开了 buildRoleStartFields', () => {
  assert.deepEqual(buildRoleStartFields({}), {});
  assert.deepEqual(buildRoleStartFields(null), {});
  assert.deepEqual(buildRoleStartFields({ role_name: '', role_description: '' }), {},
    '空串 ⇒ 键不出现（system prompt 逐字节不变）');
  assert.deepEqual(buildRoleStartFields({ role_name: 'dev' }), { role_name: 'dev' });
  assert.deepEqual(buildRoleStartFields({ role_name: 'dev', role_description: 'desc' }),
    { role_name: 'dev', role_description: 'desc' });
  assert.deepEqual(buildRoleStartFields({ role_name: 42, role_description: null }), {});
  const startAt = agentdSrc.indexOf('const runStart = {');
  const fieldsAt = agentdSrc.indexOf('...buildRoleStartFields(run),');
  assert.notEqual(startAt, -1, 'agentd.js 必须仍有 `const runStart = {…}` 字面量');
  assert.notEqual(fieldsAt, -1, 'RUN_START 字面量必须真的展开 buildRoleStartFields（否则字段永远下不去）');
  assert.ok(fieldsAt > startAt, 'buildRoleStartFields 必须在 runStart 字面量内展开');
  assert.ok(!agentdSrc.slice(startAt, fieldsAt).includes('type: MSG.'),
    '展开点必须在 runStart 字面量里（中间不得先出现另一条消息的字面量）');
  assert.match(agentdSrc, /type: MSG\.RUN_START, \.\.\.runStart \}/,
    'RUN_START 回包必须展开 runStart（否则 role_name/role_description 下不去）');
});

test('P6 旧 MCP 通道退役：常量/处理函数/测试入口全没了（源码锁）', () => {
  for (const legacy of ['MCP_PROCESS', 'MCP_CONFIG_REQUEST', 'MCP_CONFIG_RESPONSE',
    'MCP_TOOLS_CACHE', 'MCP_HUB_CALL', 'MCP_HUB_CALL_RESPONSE']) {
    assert.ok(!ipcSrc.includes(legacy), `ipc.js 不得再有旧常量 ${legacy}`);
    assert.ok(!agentdSrc.includes(legacy), `agentd.js 不得再有旧常量 ${legacy}`);
  }
  for (const symbol of ['mcpConfigResponse', 'mcpHubCallResponse', 'mcpToolsCacheAck',
    'clampHubTimeoutMs', 'killMcpChildGroups', 'applyMcpProcess', 'mcpPgids']) {
    assert.ok(!agentdSrc.includes(symbol), `agentd.js 不得残留 ${symbol}`);
  }
  // 新常量必须在位
  for (const key of ['MCP_CATALOG_REQUEST', 'MCP_CATALOG_RESPONSE', 'MCP_PLATFORM_CALL',
    'MCP_PLATFORM_CALL_RESPONSE']) {
    assert.equal(typeof MSG[key], 'string', `ipc.js 必须有 ${key}`);
  }
  // 旧模块文件已删
  for (const f of ['mcp-client.js', 'mcp-tool.js', 'mcp-servers.js']) {
    assert.ok(!fs.existsSync(path.join(HERE, '..', 'lib', f)), `runner/lib/${f} 应已删除`);
  }
});
