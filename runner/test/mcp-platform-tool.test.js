// runner/test/mcp-platform-tool.test.js —— 切片 3（docs/design/mcp-platform.md §4/§5）
//
// 钉死的四类判据：
//   A. 网关工具四个动作（list / tools / search / call）+ 未知 scenario/tool + 必填校验；
//   B. 失败语义：callPlatform 拒绝 / 抛错都转成 isError 结果（**不抛宿主异常**）且**不重试**；
//   C. 目录段（renderMcpCatalogSection）：只来自输入、按 mark 升序、压平截断、控制字符剥掉、
//      4 KiB 截尾记账、空 ⇒ 空串（前导 `\n\n` 与非空同形）；
//   D. 角色段（renderRoleSection）：有/无描述、空名、控制字符、截断。
// 隔离约定（docs/testing.md §2.1）：全纯函数 / 假 callPlatform，不连网、不起容器。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MCP_GATEWAY_TOOL,
  MCP_GATEWAY_SCHEMA,
  MCP_CATALOG_MAX_BYTES,
  MCP_RESULT_MAX_BYTES,
  MCP_RESULT_HEAD_BYTES,
  MCP_RESULT_TAIL_BYTES,
  MCP_STRUCTURED_MAX_BYTES,
  clipResultText,
  createMcpPlatformTool,
  renderMcpCatalogSection,
} from '../lib/mcp-platform-tool.js';
import { renderRoleSection, ROLE_DESC_CLIP_CHARS } from '../lib/role-context.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const workerSource = fs.readFileSync(path.join(HERE, '..', 'worker.js'), 'utf8');

const server = (mark, over = {}) => ({
  id: `id-${mark}`,
  mark,
  name: `服务器 ${mark}`,
  description: `描述 ${mark}`,
  tools: [
    { name: `${mark}_create_issue`, description: 'file an issue', inputSchema: { type: 'object', properties: { title: { type: 'string' } } } },
    { name: `${mark}_list`, description: 'list things', inputSchema: { type: 'object', properties: {} } },
  ],
  ...over,
});

const SERVERS = [server('github'), server('postgres')];

// ---------------------------------------------------------------------------
// A. 网关工具形状与四个动作
// ---------------------------------------------------------------------------
test('MPT-1 工具形状固定：只有一个 `mcp` 网关 schema，action enum 四值、required 只有 action', () => {
  assert.equal(MCP_GATEWAY_TOOL, 'mcp');
  assert.equal(MCP_GATEWAY_SCHEMA.name, 'mcp');
  assert.equal(MCP_GATEWAY_SCHEMA.inputSchema.required.length, 1);
  assert.deepEqual(MCP_GATEWAY_SCHEMA.inputSchema.required, ['action']);
  assert.deepEqual(MCP_GATEWAY_SCHEMA.inputSchema.properties.action.enum,
    ['list', 'tools', 'search', 'call']);
  for (const key of ['scenario', 'tool', 'args', 'query']) {
    assert.ok(MCP_GATEWAY_SCHEMA.inputSchema.properties[key],
      `schema 必须声明 ${key}（模型才知道字段名）`);
  }
  const tool = createMcpPlatformTool({ servers: SERVERS, callPlatform: async () => ({ ok: true }) });
  assert.deepEqual(tool.schemas.map((s) => s.name), ['mcp'], '无论几个服务器，工具面永远只多这一个');
});

test('MPT-2 list：列出分配的服务器（mark / name / 描述 / 工具数）；空目录给明确说明', async () => {
  const tool = createMcpPlatformTool({ servers: SERVERS, callPlatform: async () => ({ ok: true }) });
  const out = await tool.executeTool('mcp', { action: 'list' }, {});
  assert.match(out.content, /github/);
  assert.match(out.content, /postgres/);
  assert.match(out.content, /工具 2 个/);
  assert.equal(out.metadata.isError, undefined, '正常结果不带 isError');

  const empty = createMcpPlatformTool({ servers: [], callPlatform: async () => ({ ok: true }) });
  const none = await empty.executeTool('mcp', { action: 'list' }, {});
  assert.match(none.content, /没有可用的 MCP/);
});

test('MPT-3 tools：给工具清单 + 紧凑 inputSchema；缺 scenario / 未知 scenario 都是明确错误', async () => {
  const tool = createMcpPlatformTool({ servers: SERVERS, callPlatform: async () => ({ ok: true }) });
  const ok = await tool.executeTool('mcp', { action: 'tools', scenario: 'github' }, {});
  assert.ok(ok.content.includes('github_create_issue'), ok.content);
  assert.ok(ok.content.includes('inputSchema:'), '要带 inputSchema（否则模型只能猜参数）');
  assert.ok(ok.content.includes('"title"'), 'inputSchema 必须是紧凑 JSON 原文');
  assert.ok(!ok.content.includes('postgres_list'), '只列该 scenario 的工具');

  const missing = await tool.executeTool('mcp', { action: 'tools' }, {});
  assert.equal(missing.metadata.isError, true);
  assert.match(missing.content, /scenario/);

  const unknown = await tool.executeTool('mcp', { action: 'tools', scenario: 'nope' }, {});
  assert.equal(unknown.metadata.isError, true);
  assert.match(unknown.content, /nope/);
  assert.match(unknown.content, /github/, '未知 scenario 要列出可用的 mark');
});

test('MPT-4 search：大小写不敏感子串匹配 mark/name/描述/工具名/工具描述，最多 20 条', async () => {
  const tool = createMcpPlatformTool({ servers: SERVERS, callPlatform: async () => ({ ok: true }) });
  const byTool = await tool.executeTool('mcp', { action: 'search', query: 'CREATE_ISSUE' }, {});
  assert.ok(byTool.content.includes('github_create_issue'), '工具名必须大小写不敏感命中');
  assert.ok(byTool.content.includes('postgres_create_issue'));
  const byDesc = await tool.executeTool('mcp', { action: 'search', query: 'list things' }, {});
  assert.ok(byDesc.content.includes('github_list'));
  const byServer = await tool.executeTool('mcp', { action: 'search', query: 'postgres' }, {});
  assert.ok(byServer.content.includes('postgres_list'));

  const none = await tool.executeTool('mcp', { action: 'search', query: 'zzz-no-such' }, {});
  assert.match(none.content, /无命中/);
  assert.notEqual(none.metadata.isError, true, '搜不到不是错误（模型据此换词）');

  const missingQuery = await tool.executeTool('mcp', { action: 'search' }, {});
  assert.equal(missingQuery.metadata.isError, true);

  // 20 条上限
  const many = Array.from({ length: 30 }, (_, i) => server(`s${String(i).padStart(2, '0')}`, {
    tools: [{ name: `hit_${i}`, description: 'keyword match', inputSchema: { type: 'object' } }],
  }));
  const big = createMcpPlatformTool({ servers: many, callPlatform: async () => ({ ok: true }) });
  const capped = await big.executeTool('mcp', { action: 'search', query: 'keyword' }, {});
  assert.equal(capped.metadata.shown, 20);
  assert.equal(capped.metadata.hits, 30);
  assert.match(capped.content, /还有 10 个/);
});

test('MPT-5 call：args 原样透传、text 块拼接、非 text 块摘要、structuredContent 附 JSON', async () => {
  const calls = [];
  const tool = createMcpPlatformTool({
    servers: SERVERS,
    callPlatform: async (payload) => {
      calls.push(payload);
      return {
        ok: true,
        result: {
          content: [
            { type: 'text', text: 'first' },
            { type: 'image', data: 'AA==' },
            { type: 'text', text: 'second' },
          ],
          structuredContent: { count: 2 },
        },
      };
    },
  });
  const out = await tool.executeTool('mcp',
    { action: 'call', scenario: 'github', tool: 'github_create_issue', args: { title: 'x', n: 1 } },
    { signal: new AbortController().signal, runId: 'run-1' });
  assert.deepEqual(calls, [{
    mark: 'github', tool: 'github_create_issue', args: { title: 'x', n: 1 },
  }], 'args 必须原样透传（不许重排/丢字段）');
  assert.ok(out.content.includes('first') && out.content.includes('second'));
  assert.ok(out.content.includes('[image omitted]'), '非 text 块给摘要，不把 base64 灌进上下文');
  assert.ok(out.content.includes('"count":2'), 'structuredContent 附 JSON');
  assert.notEqual(out.metadata.isError, true);

  // args 非对象 ⇒ 按 {}（上游只接受 JSON 对象）
  await tool.executeTool('mcp', {
    action: 'call', scenario: 'github', tool: 'github_list', args: [1, 2, 3],
  }, {});
  assert.deepEqual(calls[1].args, {}, '数组/标量 args 必须归一成 {}');
});

test('MPT-6 call：上游 isError 语义保留；缺 scenario/tool、未知 tool 都在本地拦下', async () => {
  const calls = [];
  const tool = createMcpPlatformTool({
    servers: SERVERS,
    callPlatform: async (p) => {
      calls.push(p);
      return { ok: true, result: { content: [{ type: 'text', text: 'boom' }], isError: true } };
    },
  });
  const upstreamErr = await tool.executeTool('mcp',
    { action: 'call', scenario: 'github', tool: 'github_list' }, {});
  assert.equal(upstreamErr.metadata.isError, true, '上游 isError 必须保留成工具失败');
  assert.match(upstreamErr.content, /boom/, '但正文仍给模型看');

  const before = calls.length;
  const noScenario = await tool.executeTool('mcp', { action: 'call', tool: 'github_list' }, {});
  assert.equal(noScenario.metadata.isError, true);
  const noTool = await tool.executeTool('mcp', { action: 'call', scenario: 'github' }, {});
  assert.equal(noTool.metadata.isError, true);
  const unknownTool = await tool.executeTool('mcp',
    { action: 'call', scenario: 'github', tool: 'nope' }, {});
  assert.equal(unknownTool.metadata.isError, true);
  assert.match(unknownTool.content, /github_list/, '未知 tool 要列已知工具');
  const unknownScenario = await tool.executeTool('mcp',
    { action: 'call', scenario: 'nope', tool: 'x' }, {});
  assert.equal(unknownScenario.metadata.isError, true);
  assert.equal(calls.length, before, '本地能拦下的不许打到平台（省一次有副作用的往返）');
});

test('MPT-7 失败语义：callPlatform 拒/抛 ⇒ isError 结果、不抛宿主异常、不重试（调用次数 = 1）', async () => {
  let n = 0;
  const rejected = createMcpPlatformTool({
    servers: SERVERS,
    callPlatform: async () => {
      n += 1;
      return { ok: false, error: { code: 'mcp_policy_denied', message: 'role not allowed' } };
    },
  });
  const out = await rejected.executeTool('mcp',
    { action: 'call', scenario: 'github', tool: 'github_list', args: {} }, {});
  assert.equal(out.metadata.isError, true);
  assert.equal(out.metadata.mcpError, 'mcp_policy_denied', '错误码要原样给模型（据此判断能不能改道）');
  assert.match(out.content, /mcp_policy_denied/);
  assert.equal(n, 1, '**不重试**：一次 call 只调一次 callPlatform');

  let m = 0;
  const thrown = createMcpPlatformTool({
    servers: SERVERS,
    callPlatform: async () => {
      m += 1;
      const e = new Error('network down');
      e.code = 'network_error';
      throw e;
    },
  });
  const out2 = await thrown.executeTool('mcp',
    { action: 'call', scenario: 'github', tool: 'github_list' }, {});
  assert.equal(out2.metadata.isError, true);
  assert.equal(out2.metadata.mcpError, 'network_error');
  assert.match(out2.content, /network down/);
  assert.equal(m, 1, '抛错同样不重试');

  // 别的工具名 / 未知 action 也只成结果，不抛
  const other = await rejected.executeTool('not_mcp', {}, {});
  assert.equal(other.metadata.isError, true);
  const badAction = await rejected.executeTool('mcp', { action: 'wtf' }, {});
  assert.equal(badAction.metadata.isError, true);
  assert.match(badAction.content, /list/, '未知 action 要列允许值');
});

test('MPT-8 目录段：逐字格式 + mark 升序 + 压平截断 + 控制字符剥掉 + 空串不变', () => {
  assert.equal(renderMcpCatalogSection([]), '', '空目录 ⇒ 空串（system prompt 逐字节不变）');
  assert.equal(renderMcpCatalogSection(null), '');
  assert.equal(renderMcpCatalogSection(undefined), '');

  const section = renderMcpCatalogSection([
    server('zeta', { description: 'z desc' }),
    server('alpha', { description: 'a desc' }),
  ]);
  assert.ok(section.startsWith('\n\n## MCP 服务（平台分配）\n'), '前导 \\n\\n + 固定标题');
  const lines = section.trimStart().split('\n');
  assert.equal(lines[0], '## MCP 服务（平台分配）');
  assert.match(lines[2], /^- alpha — 服务器 alpha：a desc（工具 2 个；用法：mcp\(\{action:"tools", scenario:"alpha"\}\) 看工具，mcp\(\{action:"call", scenario, tool, args\}\) 调用）$/);
  assert.ok(section.indexOf('alpha') < section.indexOf('zeta'), '必须按 mark 升序');

  // 控制字符 + 换行压平 + 300 字截断；相邻两条不许拼成一行（行注入）
  const longDesc = `第一行\n第二行\u0000${'字'.repeat(400)}`;
  const dirty = renderMcpCatalogSection([server('dirty', { description: longDesc })]);
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(dirty), '控制字符必须剥掉');
  const dirtyLine = dirty.trimStart().split('\n').find((l) => l.startsWith('- dirty'));
  assert.ok(!dirtyLine.includes('\n'), '一个服务器必须只占一行');
  assert.ok(dirtyLine.includes('…'), '超长描述必须截断');
  assert.ok(dirtyLine.length < 700, `描述截断后行不该这么长：${dirtyLine.length}`);
});

test('MPT-9 目录段 ≤ 4 KiB：超限截尾并写「（还有 N 项未列出）」；只来自输入', () => {
  const many = Array.from({ length: 200 }, (_, i) => server(`s${String(i).padStart(3, '0')}`, {
    description: `很长的描述 ${'x'.repeat(280)}`,
  }));
  const section = renderMcpCatalogSection(many);
  assert.ok(Buffer.byteLength(section, 'utf8') <= MCP_CATALOG_MAX_BYTES,
    `整段 ${Buffer.byteLength(section, 'utf8')} 字节 > ${MCP_CATALOG_MAX_BYTES}`);
  assert.match(section, /（还有 \d+ 项未列出）/, '截尾必须记账（静默吞信息不可接受）');
  assert.ok(section.includes('- s000 —'), '按 mark 升序取前 N 条');
  assert.ok(!section.includes('- s199 —'), '超限后尾部条目不许出现');
  // 输入数组不许被就地排序污染
  const input = [server('bbb'), server('aaa')];
  const snapshot = input.map((s) => s.mark);
  renderMcpCatalogSection(input);
  assert.deepEqual(input.map((s) => s.mark), snapshot, '渲染器不许就地把调用方数组排序');
});

// ---------------------------------------------------------------------------
// D. 角色段
// ---------------------------------------------------------------------------
test('MPT-10 角色段：有描述 / 无描述 / 空名 / 控制字符 / 截断', () => {
  assert.equal(renderRoleSection({ roleName: '', roleDescription: 'x' }), '', '空名 ⇒ 空串');
  assert.equal(renderRoleSection({}), '');
  assert.equal(renderRoleSection(), '');
  assert.equal(renderRoleSection({ roleName: '   ', roleDescription: 'x' }), '', '全空白名也算空');

  assert.equal(renderRoleSection({ roleName: 'developer', roleDescription: '日常开发' }),
    '\n\n## 当前用户角色\n- developer：日常开发');
  assert.equal(renderRoleSection({ roleName: 'developer', roleDescription: '' }),
    '\n\n## 当前用户角色\n- developer', '描述为空只写 `- <roleName>`');

  const dirty = renderRoleSection({
    roleName: 'dev\nops',
    roleDescription: `第一行\n\t第二行\u0000${'字'.repeat(400)}`,
  });
  assert.ok(dirty.startsWith('\n\n## 当前用户角色\n- dev ops：'), '名字也要压平控制字符/换行');
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(dirty), '控制字符必须剥掉');
  assert.equal(dirty.split('\n').filter(Boolean).length, 2, '角色段固定头部 + 一行角色（一个角色只占一行）');
  const desc = dirty.trimStart().split('\n')[1].split('：').slice(1).join('：');
  assert.ok(desc.endsWith('…'), '超长描述必须截断');
  assert.ok(desc.length <= ROLE_DESC_CLIP_CHARS + 1, `描述宽度 ≤ ${ROLE_DESC_CLIP_CHARS}+省略号`);
});

// ---------------------------------------------------------------------------
// 接线锁（worker.js 源码级，与 system-prompt / agents-md 同一口径）
// ---------------------------------------------------------------------------
test('MPT-11 worker 接线锁：目录走 IPC 代理、只有 `mcp` 一个工具、失败只降级、reviewOnly 不给', () => {
  assert.match(workerSource, /ipcRequest\(MSG\.MCP_CATALOG_REQUEST, \{ run_id: runId \}\)/,
    '目录必须经 agentd 代取（worker 不持 token）');
  assert.match(workerSource, /MSG\.MCP_PLATFORM_CALL, \{ run_id: runId, \.\.\.payload \}/,
    '平台调用必须经 agentd 代发（body 只带 mark/tool/args）');
  assert.match(workerSource, /mcpLog\('warn', 'mcp catalog unavailable, run continues without it'/,
    '目录取不到只能降级 + warn，不许打死 run');
  assert.match(workerSource, /if \(!reviewOnly && mcpPlatformTool !== null && options\.name === MCP_GATEWAY_TOOL\)/,
    'executeTool 的 mcp 分支必须以 `!reviewOnly && mcpPlatformTool !== null` 为门');
  assert.ok(!/createMcpPool|createMcpTool|buildMcpScenes/.test(workerSource),
    '旧 MCP 装配（pool / direct 展开 / per-server 场景）不得残留');
  assert.match(workerSource, /renderRoleSection\(\{/);
  assert.match(workerSource, /renderMcpCatalogSection\(mcpServers\)/);
});

// ---------------------------------------------------------------------------
// E. 切片 6：call 结果裁剪（头 12 KiB + 尾 8 KiB + 标记；structuredContent 限 8 KiB）
// ---------------------------------------------------------------------------

test('切片 6：clipResultText 按字节裁（头 12 KiB + 尾 8 KiB + 标记），不切坏 UTF-8，未超限不动', () => {
  const small = 'x'.repeat(100);
  assert.deepEqual(clipResultText(small), { text: small, clipped: false, omittedBytes: 0 });
  assert.equal(MCP_RESULT_MAX_BYTES, 20 * 1024);
  assert.equal(MCP_RESULT_HEAD_BYTES + MCP_RESULT_TAIL_BYTES, MCP_RESULT_MAX_BYTES);

  const big = `HEAD${'x'.repeat(30000)}TAIL`;
  const out = clipResultText(big);
  assert.equal(out.clipped, true);
  assert.ok(out.text.startsWith('HEAD'), '保头');
  assert.ok(out.text.endsWith('TAIL'), '保尾');
  assert.match(out.text, /\[truncated: \d+ bytes omitted/);
  assert.equal(out.omittedBytes, Buffer.byteLength(big, 'utf8') - (MCP_RESULT_HEAD_BYTES + MCP_RESULT_TAIL_BYTES));
  assert.ok(Buffer.byteLength(out.text, 'utf8') < Buffer.byteLength(big, 'utf8'));

  // 中文（3 字节/字）：不得切出半个字符（结果仍是合法 UTF-8 且不含 U+FFFD）
  const cjk = '汉'.repeat(12000);
  const outCjk = clipResultText(cjk);
  assert.equal(outCjk.clipped, true);
  assert.ok(!outCjk.text.includes('\uFFFD'), '不得切坏多字节字符');
});

test('切片 6：call 超过 20 KiB ⇒ 给模型的是裁剪后的文本（metadata 带 truncated / omitted_bytes），不丢 isError', async () => {
  const tool = createMcpPlatformTool({
    servers: SERVERS,
    callPlatform: async () => ({
      ok: true,
      result: { content: [{ type: 'text', text: `HEAD${'y'.repeat(30000)}TAIL` }], isError: true },
    }),
  });
  const out = await tool.executeTool(MCP_GATEWAY_TOOL, {
    action: 'call', scenario: 'github', tool: 'github_list', args: {},
  });
  assert.equal(out.metadata.isError, true, 'isError 语义保留');
  assert.equal(out.metadata.truncated, true);
  assert.ok(Number(out.metadata.omitted_bytes) > 0);
  assert.match(out.content, /\[truncated: \d+ bytes omitted/);
  assert.ok(out.content.startsWith('HEAD'));
  assert.ok(out.content.endsWith('TAIL'));
});

test('切片 6：structuredContent > 8 KiB ⇒ 不整段塞给模型（只给一行省略说明 + metadata 记账）', async () => {
  const huge = { rows: Array.from({ length: 600 }, (_, i) => ({ i, v: 'z'.repeat(40) })) };
  const tool = createMcpPlatformTool({
    servers: SERVERS,
    callPlatform: async () => ({ ok: true, result: { content: [{ type: 'text', text: 'small' }], structuredContent: huge } }),
  });
  const out = await tool.executeTool(MCP_GATEWAY_TOOL, {
    action: 'call', scenario: 'github', tool: 'github_list', args: {},
  });
  assert.ok(!out.content.includes('z'.repeat(40)), '大 structuredContent 不得整段进上下文');
  assert.match(out.content, /structuredContent: \[omitted \d+ bytes/);
  assert.ok(Number(out.metadata.structured_omitted_bytes) > MCP_STRUCTURED_MAX_BYTES);
  // 小 structuredContent 仍然原样跟着（行为不变）
  const tool2 = createMcpPlatformTool({
    servers: SERVERS,
    callPlatform: async () => ({ ok: true, result: { content: [{ type: 'text', text: 'hi' }], structuredContent: { total: 3 } } }),
  });
  const out2 = await tool2.executeTool(MCP_GATEWAY_TOOL, {
    action: 'call', scenario: 'github', tool: 'github_list', args: {},
  });
  assert.match(out2.content, /structuredContent: \{"total":3\}/);
  assert.equal(out2.metadata.structured_omitted_bytes, undefined);
});
