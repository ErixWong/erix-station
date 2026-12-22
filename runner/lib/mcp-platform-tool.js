// runner/lib/mcp-platform-tool.js —— MCP 平台的**唯一工具面**（切片 3，docs/design/mcp-platform.md §4/§5）。
//
// 与旧 `mcp-tool.js`（已随旧 MCP 通道退役，见 §10）的根本差别：
//   · 只有**一个**网关工具 `mcp`，形状固定（不随 server 数变化、不做 direct 展开、不进场景）；
//   · 服务器的 mark / 工具清单来自**平台分配的目录**（`GET /api/internal/mcp/servers`），
//     worker 永远看不到 URL 与凭据值；
//   · 一次 `call` 由 agentd 代发 `POST /api/internal/mcp/call`，**授权判据在平台侧再查一遍**
//     （禁用服务器或撤销授权在下次调用即生效）。
//
// 安全/健壮口径：
//   · 一切失败都包成 `{content, metadata:{isError:true}}`（**不抛宿主异常**）——MCP 的失败是
//     模型要读懂并据此改道的信息，不是 worker 崩的理由；
//   · **不重试**：一次 call 只调一次 `callPlatform`（重试会把有副作用的调用放大）。
/** 网关工具名（固定，§5）。 */
export const MCP_GATEWAY_TOOL = 'mcp';

/** 目录段（system prompt）整段字节上限（与能力索引段同口径的 4 KiB 预算）。 */
export const MCP_CATALOG_MAX_BYTES = 4 * 1024;
/** 目录段 / 角色段里描述的最大字符数（§4：压平并截断到 300 字）。 */
export const MCP_DESC_CLIP_CHARS = 300;
/** `search` 一次最多回多少条（宽泛关键词不许把上下文灌满）。 */
export const SEARCH_RESULT_LIMIT = 20;
/** `search` 命中行里描述的截断宽度。 */
export const SEARCH_LINE_CLIP_CHARS = 120;
/** 目录段单工具 schema 的紧凑 JSON 截断宽度（`tools` 动作）。 */
export const TOOL_SCHEMA_CLIP_CHARS = 600;
/** 一次 `call` 交给模型的文本总字节上限（§2 Result shape：超了裁成头 12 KiB + 尾 8 KiB + 标记）。 */
export const MCP_RESULT_MAX_BYTES = 20 * 1024;
/** 裁剪时保留的头部字节数。 */
export const MCP_RESULT_HEAD_BYTES = 12 * 1024;
/** 裁剪时保留的尾部字节数（8 KiB）。 */
export const MCP_RESULT_TAIL_BYTES = 8 * 1024;
/** `structuredContent` 序列化后的字节上限（超过就不整段塞给模型，只给一行省略说明）。 */
export const MCP_STRUCTURED_MAX_BYTES = 8 * 1024;

/** 网关工具 schema（§5：字段名、enum、required 固定）。 */
export const MCP_GATEWAY_SCHEMA = Object.freeze({
  name: MCP_GATEWAY_TOOL,
  description: '调用平台分配的 MCP 服务器（平台在回收凭据并复查授权，你只按 mark 寻址）。'
    + '四个动作：'
    + 'action="list" 看分配给你的服务器（mark / name / description / 工具数）；'
    + 'action="tools" 需要 scenario（= 服务器 mark）看该服务器的工具清单与 inputSchema；'
    + 'action="search" 需要 query，在所有服务器缓存的工具上做大小写不敏感子串匹配；'
    + 'action="call" 需要 scenario（= mark）+ tool，args 为该工具的参数对象（原样透传）。'
    + '典型流程：list → tools/scenario → call({action:"call", scenario:"<mark>", tool:"<tool>", args:{…}})。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'tools', 'search', 'call'],
        description: '动作：list | tools | search | call',
      },
      scenario: { type: 'string', description: '服务器 mark（tools / call 时必填）' },
      tool: { type: 'string', description: '上游工具名（call 时必填）' },
      args: { type: 'object', description: '工具参数对象，原样透传给上游' },
      query: { type: 'string', description: 'search 关键词（大小写不敏感子串）' },
    },
    required: ['action'],
  },
});

/** 控制字符（C0/C1 + DEL）一律剥掉——目录段/角色段都是给提示词的，控制字符会打断版面。 */
function stripControl(text) {
  // eslint-disable-next-line no-control-regex
  return String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
}

/** 压成一行（换行/多空白折叠）并剥控制字符。 */
function oneLine(text, maxChars = MCP_DESC_CLIP_CHARS) {
  const flat = stripControl(text).replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars)}…`;
}

/** 失败包成工具结果（**不抛**：模型要读得到错误码与下一步）。 */
function toolError(code, message, details = {}) {
  const extra = Object.keys(details).length > 0 ? ` ${JSON.stringify(details)}` : '';
  return {
    content: `MCP 失败：${code} — ${message}${extra}`,
    metadata: { isError: true, mcpError: code, ...details },
  };
}

/** 归一化平台目录里的服务器条目（缺 mark 的条目丢弃：mark 是唯一寻址键）。 */
function normalizeServers(servers) {
  const out = [];
  for (const raw of Array.isArray(servers) ? servers : []) {
    const mark = typeof raw?.mark === 'string' ? raw.mark.trim() : '';
    if (mark === '') continue;
    const tools = [];
    for (const t of Array.isArray(raw?.tools) ? raw.tools : []) {
      const name = typeof t?.name === 'string' ? t.name.trim() : '';
      if (name === '') continue;
      tools.push({
        name,
        description: typeof t?.description === 'string' ? t.description : '',
        inputSchema: t?.inputSchema && typeof t.inputSchema === 'object'
          ? t.inputSchema
          : { type: 'object', properties: {} },
      });
    }
    out.push({
      mark,
      name: typeof raw?.name === 'string' ? raw.name : mark,
      description: typeof raw?.description === 'string' ? raw.description : '',
      tools,
    });
  }
  // 按 mark 升序：目录/输出必须逐字节确定（同一份目录任何时候渲染都一样）。
  return out.sort((a, b) => (a.mark < b.mark ? -1 : a.mark > b.mark ? 1 : 0));
}

/** 字节安全地取 utf8 字符串的前 N 字节（不切坏多字节字符）。 */
function headOfBytes(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

/** 字节安全地取 utf8 字符串的后 N 字节（不切坏多字节字符）。 */
function tailOfBytes(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8');
}

/**
 * 模型侧结果裁剪（§2 Result shape）：拼接后的文本 > 20 KiB ⇒ 头 12 KiB + 尾 8 KiB + 截断标记
 * （按字节安全裁剪，不切坏 UTF-8；标记里写省略的字节数）。历史里仍保留完整（脱敏后）原文。
 */
export function clipResultText(text) {
  const raw = typeof text === 'string' ? text : '';
  const total = Buffer.byteLength(raw, 'utf8');
  if (total <= MCP_RESULT_MAX_BYTES) return { text: raw, clipped: false, omittedBytes: 0 };
  const head = headOfBytes(raw, MCP_RESULT_HEAD_BYTES);
  const tail = tailOfBytes(raw, MCP_RESULT_TAIL_BYTES);
  const kept = Buffer.byteLength(head, 'utf8') + Buffer.byteLength(tail, 'utf8');
  const omittedBytes = Math.max(0, total - kept);
  const marker = `\n…[truncated: ${omittedBytes} bytes omitted；完整原文见调用历史]…\n`;
  return { text: `${head}${marker}${tail}`, clipped: true, omittedBytes };
}

/** 把一次 `call` 的 `result.content` 块整形为文本（非 text 块给摘要，不把二进制灌进上下文）。 */
function shapeCallResult(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const parts = [];
  for (const block of blocks) {
    const type = typeof block?.type === 'string' ? block.type : '';
    if (type === 'text' || typeof block?.text === 'string') {
      parts.push(String(block?.text ?? ''));
      continue;
    }
    if (type === 'image') {
      parts.push('[image omitted]');
      continue;
    }
    if (type === 'audio') {
      parts.push('[audio omitted]');
      continue;
    }
    if (type === 'resource' || block?.resource) {
      const uri = typeof block?.resource?.uri === 'string' ? block.resource.uri : '';
      parts.push(`[resource${uri ? `: ${uri}` : ''} omitted]`);
      continue;
    }
    parts.push(`[${type || 'content'} omitted]`);
  }
  let content = parts.join('\n');
  let structuredOmitted = 0;
  if (result?.structuredContent !== undefined && result.structuredContent !== null) {
    let dump;
    try {
      dump = JSON.stringify(result.structuredContent);
    } catch {
      dump = String(result.structuredContent);
    }
    const dumpBytes = Buffer.byteLength(dump, 'utf8');
    if (dumpBytes > MCP_STRUCTURED_MAX_BYTES) {
      // 不整段塞给模型：只给一行省略说明（完整内容在调用历史里）。
      structuredOmitted = dumpBytes;
      const note = `structuredContent: [omitted ${dumpBytes} bytes；完整内容见调用历史]`;
      content = content === '' ? note : `${content}\n${note}`;
    } else {
      content = content === ''
        ? `structuredContent: ${dump}`
        : `${content}\nstructuredContent: ${dump}`;
    }
  }
  if (content === '' && blocks.length === 0) content = '（上游返回空内容）';
  const clipped = clipResultText(content);
  return {
    content: clipped.text,
    isError: result?.isError === true,
    clipped: clipped.clipped,
    omittedBytes: clipped.omittedBytes,
    structuredOmitted,
  };
}

/**
 * 组装平台 MCP 网关工具（引擎 `executeTool(name, input, ctx)` 形态）。
 * @param {{servers?: Array<object>, callPlatform: (payload: {mark: string, tool: string, args: object}) => Promise<any>, log?: Function|null}} options
 * @returns {{schemas: Array<object>, executeTool: Function, servers: Array<object>}}
 */
export function createMcpPlatformTool({ servers = [], callPlatform, log = null } = {}) {
  const catalog = normalizeServers(servers);
  const byMark = new Map(catalog.map((s) => [s.mark, s]));
  const marks = catalog.map((s) => s.mark);

  function actList() {
    if (catalog.length === 0) {
      return {
        content: '没有可用的 MCP 服务：平台本次没有为你分配任何 MCP 服务器'
          + '（未授权、未启用或未通过启用闸）。',
        metadata: { servers: 0 },
      };
    }
    const lines = catalog.map((s) => {
      const desc = oneLine(s.description, SEARCH_LINE_CLIP_CHARS);
      return `- ${s.mark} — ${s.name}${desc ? `：${desc}` : ''}（工具 ${s.tools.length} 个）`;
    });
    return {
      content: `平台分配的 MCP 服务 ${catalog.length} 个：\n${lines.join('\n')}`
        + '\n看某个服务器的工具：mcp({action:"tools", scenario:"<mark>"})',
      metadata: { servers: catalog.length },
    };
  }

  function actTools(input) {
    const scenario = typeof input?.scenario === 'string' ? input.scenario.trim() : '';
    if (scenario === '') {
      return toolError('mcp_bad_request', 'tools 需要 scenario（= 服务器 mark）', { marks });
    }
    const server = byMark.get(scenario);
    if (!server) {
      return toolError('mcp_tool_unknown', `未知的 scenario：${scenario}`, { marks });
    }
    if (server.tools.length === 0) {
      return {
        content: `服务器 ${server.mark}（${server.name}）当前没有可用工具`
          + '（平台未缓存到工具清单或你的角色未被授权任何工具）。',
        metadata: { scenario: server.mark, tools: 0 },
      };
    }
    const lines = server.tools.map((t) => {
      const desc = oneLine(t.description, SEARCH_LINE_CLIP_CHARS) || '（无描述）';
      let schema;
      try {
        schema = JSON.stringify(t.inputSchema);
      } catch {
        schema = '{}';
      }
      if (schema.length > TOOL_SCHEMA_CLIP_CHARS) {
        schema = `${schema.slice(0, TOOL_SCHEMA_CLIP_CHARS)}…（schema 已截断）`;
      }
      return `- ${t.name} — ${desc}\n  inputSchema: ${schema}`;
    });
    return {
      content: `服务器 ${server.mark}（${server.name}）的工具 ${server.tools.length} 个：\n`
        + `${lines.join('\n')}\n`
        + `调用：mcp({action:"call", scenario:"${server.mark}", tool:"<tool>", args:{…}})`,
      metadata: { scenario: server.mark, tools: server.tools.length },
    };
  }

  function actSearch(input) {
    const query = typeof input?.query === 'string' ? input.query.trim().toLowerCase() : '';
    if (query === '') {
      return toolError('mcp_bad_request', 'search 需要 query', { marks });
    }
    const hits = [];
    for (const s of catalog) {
      const serverHit = s.mark.toLowerCase().includes(query)
        || s.name.toLowerCase().includes(query)
        || s.description.toLowerCase().includes(query);
      for (const t of s.tools) {
        const desc = t.description.toLowerCase();
        if (!(serverHit || t.name.toLowerCase().includes(query) || desc.includes(query))) continue;
        hits.push(`- ${s.mark}.${t.name} — ${oneLine(t.description, SEARCH_LINE_CLIP_CHARS) || '（无描述）'}`);
      }
    }
    if (hits.length === 0) {
      return {
        content: `无命中（关键词：${query}）。用 mcp({action:"list"}) 看有哪些服务器、`
          + 'mcp({action:"tools", scenario:"<mark>"}) 看某台服务器的全部工具。',
        metadata: { hits: 0 },
      };
    }
    const shown = hits.slice(0, SEARCH_RESULT_LIMIT);
    const more = hits.length - shown.length;
    const head = `命中 ${hits.length} 个工具`
      + (more > 0 ? `（只列前 ${SEARCH_RESULT_LIMIT} 个，还有 ${more} 个）` : '')
      + '：\n';
    return {
      content: head + shown.join('\n')
        + '\n调用：mcp({action:"call", scenario:"<mark>", tool:"<tool>", args:{…}})',
      metadata: { hits: hits.length, shown: shown.length },
    };
  }

  async function actCall(input) {
    const scenario = typeof input?.scenario === 'string' ? input.scenario.trim() : '';
    const tool = typeof input?.tool === 'string' ? input.tool.trim() : '';
    if (scenario === '') {
      return toolError('mcp_bad_request', 'call 需要 scenario（= 服务器 mark）', { marks, tool });
    }
    if (tool === '') {
      return toolError('mcp_bad_request', 'call 需要 tool', { marks, scenario });
    }
    const server = byMark.get(scenario);
    if (!server) {
      return toolError('mcp_tool_unknown', `未知的 scenario：${scenario}`, { marks, tool });
    }
    if (!server.tools.some((t) => t.name === tool)) {
      return toolError('mcp_tool_unknown',
        `服务器 ${scenario} 的目录里没有工具 ${tool}`,
        { scenario, tool, known: server.tools.map((t) => t.name) });
    }
    if (typeof callPlatform !== 'function') {
      return toolError('mcp_unreachable', '平台调用通道不可用（callPlatform 未装配）', { scenario, tool });
    }
    // args 原样透传；非对象（数组/标量/null）按 {} 处理——上游只接受 JSON 对象。
    const args = input?.args && typeof input.args === 'object' && !Array.isArray(input.args)
      ? input.args : {};
    let resp;
    try {
      resp = await callPlatform({ mark: scenario, tool, args });
    } catch (err) {
      // **不重试**（有副作用的调用放大是 P0）+ 不抛宿主异常。
      const code = typeof err?.code === 'string' && err.code !== '' ? err.code : 'mcp_unreachable';
      if (log) log('warn', 'mcp platform call failed', { scenario, tool, code });
      return toolError(code, oneLine(err?.message ?? err, 300), { scenario, tool });
    }
    if (resp && resp.ok === true) {
      const shaped = shapeCallResult(resp.result);
      // `isError:true` 是**上游工具自己**报的失败（模型可读的正文仍在 content 里），语义保留。
      return {
        content: shaped.content,
        metadata: {
          scenario,
          tool,
          ...(shaped.isError ? { isError: true } : {}),
          ...(shaped.clipped ? { truncated: true, omitted_bytes: shaped.omittedBytes } : {}),
          ...(shaped.structuredOmitted > 0 ? { structured_omitted_bytes: shaped.structuredOmitted } : {}),
        },
      };
    }
    const err = resp?.error ?? {};
    const code = typeof err.code === 'string' && err.code !== '' ? err.code : 'mcp_bad_response';
    const message = typeof err.message === 'string' && err.message !== ''
      ? err.message : '平台调用失败';
    if (log) log('warn', 'mcp platform call rejected', { scenario, tool, code });
    return toolError(code, oneLine(message, 300), { scenario, tool });
  }

  async function executeTool(name, input = {}, ctx = {}) {
    // ctx.signal / ctx.runId 目前只做透传占位：真正的取消由平台侧超时与 run 终止兜住。
    void ctx;
    if (name !== MCP_GATEWAY_TOOL) {
      return toolError('mcp_tool_unknown', `不是 MCP 网关工具：${String(name)}`, { tool: MCP_GATEWAY_TOOL });
    }
    const action = typeof input?.action === 'string' ? input.action.trim() : '';
    try {
      if (action === 'list') return actList();
      if (action === 'tools') return actTools(input);
      if (action === 'search') return actSearch(input);
      if (action === 'call') return await actCall(input);
      return toolError('mcp_bad_request', `action 未知：${action || '(空)'}`,
        { allowed: ['list', 'tools', 'search', 'call'] });
    } catch (err) {
      // 兜底：本模块的约定是「失败只成结果、不抛宿主异常」。
      return toolError('mcp_internal_error', oneLine(err?.message ?? err, 300));
    }
  }

  return {
    schemas: [MCP_GATEWAY_SCHEMA],
    executeTool,
    servers: catalog,
  };
}

/**
 * 渲染 system prompt 的 MCP 目录段（切片 3 §4）。
 * 格式固定：
 *   `## MCP 服务（平台分配）`
 *   `- <mark> — <name>：<description>（工具 N 个；用法：mcp({action:"tools", scenario:"<mark>"}) 看工具，mcp({action:"call", scenario, tool, args}) 调用）`
 *
 * 契约：只来自输入、按 mark 升序、描述压平并截断 300 字、控制字符剥掉、整段 ≤ 4 KiB
 * （超限截尾并写「（还有 N 项未列出）」）、空数组返回 `''`（非空前导 `\n\n`，与 capability-index 同形）。
 * @param {Array<object>} servers
 * @returns {string}
 */
export function renderMcpCatalogSection(servers) {
  const list = normalizeServers(servers);
  if (list.length === 0) return '';
  const head = ['## MCP 服务（平台分配）', ''];
  const lines = [...head];
  let used = 2 + Buffer.byteLength(head.join('\n'), 'utf8');   // 2 = 前导 `\n\n`
  let shown = 0;
  for (const s of list) {
    const desc = oneLine(s.description, MCP_DESC_CLIP_CHARS) || '（无描述）';
    const mark = oneLine(s.mark, 120);
    const name = oneLine(s.name, 120) || mark;
    const line = `- ${mark} — ${name}：${desc}（工具 ${s.tools.length} 个；`
      + `用法：mcp({action:"tools", scenario:"${mark}"}) 看工具，`
      + 'mcp({action:"call", scenario, tool, args}) 调用）';
    const cost = Buffer.byteLength(`${line}\n`, 'utf8');
    // 预留余量给「还有 N 项未列出」那两行：宁可少列一条也不越上限（与 capability-index 同口径）。
    if (used + cost + 96 > MCP_CATALOG_MAX_BYTES) break;
    lines.push(line);
    used += cost;
    shown += 1;
  }
  const omitted = list.length - shown;
  if (omitted > 0) {
    lines.push('');
    lines.push(`（还有 ${omitted} 项未列出）`);
  }
  return `\n\n${lines.join('\n')}`;
}
