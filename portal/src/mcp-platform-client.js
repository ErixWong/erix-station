// MCP 上游客户端（issue #1237 设计契约 §2 / §5；切片 2a-2）。
//
// 这一层只做「把一个已授权的 MCP 操作打到上游」：凭据头注入、协议协商、总 deadline、
// 完整报文捕获、错误码映射。**授权判据、落库、审计都不在这里**（见 `mcp-platform.js`）。
//
// 安全口径（§2 URL/Header policy、§11 红线）：
//   · 凭据值只进 HTTP 头，**绝不**进日志 / 审计 / 错误文案 / 返回值（错误里只出现槽名）。
//   · 只有 http/https、无 userinfo；重定向交给 SDK 的 `redirectPolicy: 'same-origin'`
//     —— 跨源（或换方法的）跳转直接让请求失败，注入的凭据头因此不可能被带到别的源。
//     （比设计里的「跨源丢弃注入头」更严：这里是**拒绝**而不是降级重放。）
//   · 捕获的完整报文只回给调用方（由它落 `mcp_call_logs`），本模块不打印任何报文。
//
// 单测纪律：`fetchImpl` 可注入（不连网）；业务层另可整体注入 `clientFactory`。

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

/** 上游失败的四类错误码（§5「Errors」；都是本层映射出来的，不带上游原文以外的值）。 */
export const UPSTREAM_ERRORS = Object.freeze({
  UNREACHABLE: 'mcp_unreachable',
  TIMEOUT: 'mcp_call_timeout',
  BAD_RESPONSE: 'mcp_bad_response',
  CREDENTIAL_MISSING: 'mcp_credential_missing',
});

/** 上游层的错误（code 取 `UPSTREAM_ERRORS`）。`message` 是中文原文，`en` 是可选英文对。 */
export class UpstreamError extends Error {
  constructor(code, message, { en, details } = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.code = code;
    this.en = en;
    this.details = details;
  }
}

/**
 * 传输层自己管、凭据头**不得占用**的头名（§2「Header policy」，小写、冻结）。
 * ⚠ 这一份是**单一真源**：`mcp-platform.js` 直接 re-export 它做写侧校验。
 */
export const RESERVED_HEADERS = Object.freeze([
  'host', 'content-length', 'content-type', 'accept', 'transfer-encoding', 'connection',
  'mcp-session-id', 'mcp-protocol-version', 'mcp-method', 'mcp-name',
]);
const RESERVED_HEADER_SET = new Set(RESERVED_HEADERS);

/** 合法 HTTP token（RFC 7230 tchar）。 */
const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** test / refresh 的固定 deadline（§6.5：两个动作都是 10 秒）。 */
export const CHECK_TIMEOUT_MS = 10000;
/** 单次捕获的方向上限（每方向最多这么多字节，超出截断并留标记）。 */
export const CAPTURE_LIMIT_BYTES = 512 * 1024;

const CLIENT_INFO = Object.freeze({ name: 'erix-station-mcp-platform', version: '1.0.0' });

// ---------------------------------------------------------------------------
// 纯函数（全部导出可单测）
// ---------------------------------------------------------------------------

/** `protocol` → SDK 的 `versionNegotiation`（§2）。未知值按 `auto` 处理。 */
export function versionNegotiationFor(protocol) {
  if (protocol === '2025-11-25') return { mode: 'legacy' };
  if (protocol === '2026-07-28') return { mode: { pin: '2026-07-28' } };
  return { mode: 'auto' };
}

/**
 * URL 政策（§2）：仅 `http` / `https`、**拒绝 userinfo**、拒绝空白与控制字符。
 * 返回 `URL` 对象；不合规 ⇒ `UpstreamError('mcp_unreachable')`（配置已坏，连不上）。
 */
export function validateUpstreamUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '' || CONTROL_RE.test(text) || /\s/.test(text)) {
    throw new UpstreamError(UPSTREAM_ERRORS.UNREACHABLE, 'MCP 服务器 URL 缺失或含非法字符', {
      en: 'the MCP server URL is missing or contains illegal characters',
    });
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new UpstreamError(UPSTREAM_ERRORS.UNREACHABLE, 'MCP 服务器 URL 不合法', {
      en: 'the MCP server URL is not a valid URL',
    });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UpstreamError(UPSTREAM_ERRORS.UNREACHABLE, 'MCP 服务器 URL 只允许 http/https', {
      en: 'only http/https MCP server URLs are allowed',
    });
  }
  if (url.username !== '' || url.password !== '') {
    throw new UpstreamError(UPSTREAM_ERRORS.UNREACHABLE, 'MCP 服务器 URL 不得包含 userinfo', {
      en: 'the MCP server URL must not carry userinfo',
    });
  }
  return url;
}

/**
 * 凭据行（`mcp_server_credentials` 的 `{name, target, required, value_plain}`）→ 注入头。
 * - 只有 `value_plain` 非空的槽才注入；
 * - `required` 但没值 ⇒ `mcp_credential_missing`（**不发起上游请求**），`details.slots` 只带槽名；
 * - 头名非法 / 撞保留头 / 同目标重复大小写不敏感 ⇒ `mcp_bad_response`（配置坏了，不是网络错）。
 * ⚠ 任何错误文案都**不含**凭据值（`details.slots` 只有槽名）。
 */
export function buildCredentialHeaders(credentials = []) {
  const headers = {};
  const seen = new Map(); // 小写头名 → 槽名
  const missing = [];
  for (const raw of Array.isArray(credentials) ? credentials : []) {
    if (!raw || typeof raw !== 'object') continue;
    const slot = typeof raw.name === 'string' && raw.name !== '' ? raw.name : String(raw.target ?? '');
    const target = typeof raw.target === 'string' ? raw.target.trim() : '';
    const value = typeof raw.value_plain === 'string' && raw.value_plain !== '' ? raw.value_plain : null;
    if (value === null) {
      if (raw.required === true) missing.push(slot);
      continue;
    }
    if (!HEADER_TOKEN_RE.test(target) || RESERVED_HEADER_SET.has(target.toLowerCase())) {
      throw new UpstreamError(UPSTREAM_ERRORS.BAD_RESPONSE, `凭据槽 ${slot} 的头部名不合法（非法 token 或撞传输层保留头）`, {
        en: `the header name of credential slot ${slot} is not usable`,
        details: { slot },
      });
    }
    if (CONTROL_RE.test(value)) {
      throw new UpstreamError(UPSTREAM_ERRORS.BAD_RESPONSE, `凭据槽 ${slot} 的值含控制字符，拒绝注入`, {
        en: `the value of credential slot ${slot} contains control characters`,
        details: { slot },
      });
    }
    const key = target.toLowerCase();
    if (seen.has(key)) {
      throw new UpstreamError(UPSTREAM_ERRORS.BAD_RESPONSE, `凭据槽 ${slot} 与 ${seen.get(key)} 注入到同一个头部`, {
        en: `credential slots ${slot} and ${seen.get(key)} inject the same header`,
        details: { slot },
      });
    }
    seen.set(key, slot);
    headers[target] = value;
  }
  if (missing.length > 0) {
    throw new UpstreamError(UPSTREAM_ERRORS.CREDENTIAL_MISSING, `缺少必需凭据：${missing.join('、')}`, {
      en: `required credentials are missing: ${missing.join(', ')}`,
      details: { slots: missing },
    });
  }
  return headers;
}

/** 归一化上游 `tools/list` 结果 → `[{name, description, inputSchema}]`（§6.5；上限 500、描述截 1000）。 */
export const TOOLS_MAX = 500;
export const TOOL_DESCRIPTION_MAX = 1000;
export function normalizeToolList(result) {
  const list = Array.isArray(result?.tools) ? result.tools : [];
  const out = [];
  for (const tool of list) {
    if (!tool || typeof tool !== 'object') continue;
    const name = typeof tool.name === 'string' ? tool.name.trim() : '';
    if (name === '') continue;
    const description = typeof tool.description === 'string' ? tool.description.slice(0, TOOL_DESCRIPTION_MAX) : '';
    const inputSchema = tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
      ? tool.inputSchema
      : { type: 'object' };
    out.push({ name, description, inputSchema });
    if (out.length >= TOOLS_MAX) break;
  }
  return out;
}

/**
 * 归一化上游 `tools/call` 结果（§2「Result shape」）：`content:[{type:'text',text}]`，
 * 保留 `isError` / `structuredContent`；非 text 块给一行摘要（`[image omitted]` 等）。
 */
export function normalizeToolResult(result) {
  const raw = result && typeof result === 'object' ? result : {};
  const blocks = Array.isArray(raw.content) ? raw.content : [];
  const content = [];
  for (const block of blocks) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      content.push({ type: 'text', text: block.text });
      continue;
    }
    const type = block && typeof block === 'object' && typeof block.type === 'string' ? block.type : 'unknown';
    content.push({ type: 'text', text: `[${type} omitted]` });
  }
  const out = { content };
  if (raw.isError === true) out.isError = true;
  if (raw.structuredContent !== undefined && raw.structuredContent !== null) out.structuredContent = raw.structuredContent;
  return out;
}

// ---------------------------------------------------------------------------
// 报文捕获用的 fetch 包装
// ---------------------------------------------------------------------------

function bodyToText(body) {
  if (body === undefined || body === null) return '';
  if (typeof body === 'string') return body;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(body)) return body.toString('utf8');
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  if (typeof body === 'object' && typeof body.getReader === 'function') return '[stream body not captured]';
  try { return JSON.stringify(body); } catch { return '[uncapturable body]'; }
}

const truncateText = (text, limit) => {
  if (typeof text !== 'string') return '';
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n[truncated: ${text.length - limit} chars]`;
};

/** 两个 AbortSignal 合成一个（任意一个中止即中止）。 */
function combineSignals(a, b) {
  if (!a) return b;
  if (!b) return a;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (a.aborted || b.aborted) controller.abort();
  else {
    a.addEventListener('abort', onAbort, { once: true });
    b.addEventListener('abort', onAbort, { once: true });
  }
  return controller.signal;
}

/** 从克隆出来的 Response 上读文本（**流式安全**：读满上限就停，绝不阻塞调用方）。 */
async function drainClone(clone, rec, limit) {
  const reader = clone.body?.getReader?.();
  if (!reader) {
    rec.chunks.push(await clone.text());
    return;
  }
  const decoder = new TextDecoder();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      rec.chunks.push(decoder.decode(value, { stream: true }));
    }
    if (total >= limit) { rec.truncated = true; break; }
  }
  if (!rec.truncated) rec.chunks.push(decoder.decode());
  try { await reader.cancel(); } catch { /* 已结束/已取消 */ }
}

// ---------------------------------------------------------------------------
// 错误映射
// ---------------------------------------------------------------------------

/**
 * 任意上游异常 → `UpstreamError`（§5 四类码）。
 * 口径：超时 `mcp_call_timeout`；网络 / HTTP / 连接期协商失败 `mcp_unreachable`；
 * 协议或响应形状错 `mcp_bad_response`。`message` 截断到 300 字符、**不含**凭据值
 * （值只在 HTTP 头里，从不进 Error）。
 */
export function mapUpstreamError(err, { timedOut = false } = {}) {
  if (err instanceof UpstreamError) return err;
  const code = typeof err?.code === 'string' ? err.code : '';
  const name = typeof err?.name === 'string' ? err.name : '';
  const text = truncateText(String(err?.message ?? err ?? 'unknown error'), 300);
  const causeCode = String(err?.cause?.code ?? '');
  if (timedOut || name === 'AbortError' || name === 'TimeoutError' || code === 'REQUEST_TIMEOUT' || /timed? ?out/i.test(text)) {
    return new UpstreamError(UPSTREAM_ERRORS.TIMEOUT, `上游调用超时：${text}`, {
      en: `upstream call timed out: ${text}`, details: { cause: code || name || 'timeout' },
    });
  }
  if (
    code === 'ERA_NEGOTIATION_FAILED' || code === 'SEND_FAILED' || code === 'CONNECTION_CLOSED'
    || code === 'NOT_CONNECTED' || code === 'CLIENT_HTTP_NOT_IMPLEMENTED'
    || code === 'CLIENT_HTTP_FAILED_TO_OPEN_STREAM'
    || err instanceof TypeError || /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|EPIPE|fetch failed/i.test(causeCode || text)
  ) {
    return new UpstreamError(UPSTREAM_ERRORS.UNREACHABLE, `无法连接上游 MCP 服务器：${text}`, {
      en: `cannot reach the upstream MCP server: ${text}`, details: { cause: code || causeCode || 'network' },
    });
  }
  return new UpstreamError(UPSTREAM_ERRORS.BAD_RESPONSE, `上游返回了无法识别的响应：${text}`, {
    en: `the upstream returned an unusable response: ${text}`, details: { cause: code || name || 'protocol' },
  });
}

// ---------------------------------------------------------------------------
// 客户端
// ---------------------------------------------------------------------------

/**
 * 建一个**一次性**的上游客户端（一次操作 = 一个 client：connect → 一个动作 → close）。
 *
 * @param {object} opts
 * @param {{url: string, protocol?: string, timeout_ms?: number}} opts.server 服务器配置行
 * @param {Array<{name: string, target: string, required?: boolean, value_plain?: string|null}>} [opts.credentials]
 * @param {Function} [opts.fetchImpl] 可注入的 fetch（单测不连网）
 * @param {number} [opts.timeoutMs] 本操作的总 deadline（覆盖 `server.timeout_ms`）
 * @param {number} [opts.captureLimitBytes] 每方向捕获上限
 * @returns {{listTools: Function, callTool: Function, close: Function, exchanges: Function}}
 */
export function createUpstreamClient({
  server = {}, credentials = [], fetchImpl, timeoutMs, captureLimitBytes = CAPTURE_LIMIT_BYTES,
} = {}) {
  const url = validateUpstreamUrl(server?.url);
  const headers = buildCredentialHeaders(credentials);
  const httpFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof httpFetch !== 'function') {
    throw new UpstreamError(UPSTREAM_ERRORS.UNREACHABLE, '当前运行时没有可用的 fetch 实现');
  }
  const rawTimeout = timeoutMs ?? server?.timeout_ms;
  const budget = Number.isFinite(Number(rawTimeout)) && Number(rawTimeout) > 0 ? Math.trunc(Number(rawTimeout)) : 60000;
  const deadlineAt = Date.now() + budget;
  const remaining = () => Math.max(1, deadlineAt - Date.now());

  /** @type {Array<{url: string, method: string, status: number|null, contentType: string, requestText: string, chunks: string[], truncated?: boolean, error?: string}>} */
  const exchanges = [];
  const pending = [];
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  const capturedFetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : (input?.url ?? String(input));
    // 每跳再校一次 URL（真正发出去的地址）：非 http/https、带 userinfo 的请求一律不发。
    validateUpstreamUrl(rawUrl);
    const rec = {
      url: rawUrl,
      method: String(init?.method ?? input?.method ?? 'GET'),
      status: null,
      contentType: '',
      requestText: truncateText(bodyToText(init?.body ?? input?.body), captureLimitBytes),
      chunks: [],
    };
    exchanges.push(rec);
    const signal = combineSignals(init?.signal ?? input?.signal, controller.signal);
    let res;
    try {
      res = await httpFetch(input, { ...init, signal });
    } catch (err) {
      rec.error = truncateText(String(err?.message ?? err), 300);
      throw err;
    }
    rec.status = Number(res?.status ?? 0) || null;
    rec.contentType = res?.headers?.get?.('content-type') ?? '';
    // 捕获响应原文：克隆后流式读（SSE 也是一样读，读满上限即停，不阻塞原流）。
    try {
      const clone = res.clone();
      pending.push(drainClone(clone, rec, captureLimitBytes).catch(() => {}));
    } catch {
      rec.chunks.push('[response body not capturable]');
    }
    return res;
  };

  const sdkClient = new Client(
    { ...CLIENT_INFO },
    { versionNegotiation: versionNegotiationFor(server?.protocol) },
  );
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
    fetch: capturedFetch,
    redirectPolicy: 'same-origin',
  });

  const armDeadline = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timedOut = true;
      try { controller.abort(); } catch { /* noop */ }
    }, budget);
    if (typeof timer.unref === 'function') timer.unref();
  };

  const collected = async () => {
    // 给克隆流的收尾一点点时间（不等太久：流没结束时用已到手的片段），再拼文本。
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => { const t = setTimeout(resolve, 50); if (typeof t.unref === 'function') t.unref(); }),
    ]);
    const requestText = exchanges.map((e) => e.requestText).filter((t) => t !== '').join('\n');
    const responseText = exchanges.map((e) => {
      const body = e.chunks.join('');
      return e.error && body === '' ? `[request failed] ${e.error}` : body;
    }).filter((t) => t !== '').join('\n');
    return { requestText, responseText, exchanges: exchanges.map((e) => ({ ...e, chunks: undefined })) };
  };

  const run = async (work) => {
    armDeadline();
    try {
      await sdkClient.connect(transport, { timeout: remaining() });
      const result = await work();
      const texts = await collected();
      return { result, ...texts };
    } catch (err) {
      throw mapUpstreamError(err, { timedOut });
    }
  };

  return {
    /** 连接 + `tools/list`（分页自动聚合由 SDK 负责，上限 64 页）。 */
    async listTools() {
      return run(() => sdkClient.listTools(undefined, { timeout: remaining() }));
    },
    /** 连接 + 单次 `tools/call`。**永不重试**（副作用可能已经发生）。 */
    async callTool(name, args = {}) {
      return run(() => sdkClient.callTool({ name, arguments: args ?? {} }, { timeout: remaining() }));
    },
    /** 释放连接与定时器（不抛）。 */
    async close() {
      if (timer) { clearTimeout(timer); timer = null; }
      try { await sdkClient.close(); } catch { /* 已断/未连 */ }
      try { controller.abort(); } catch { /* noop */ }
    },
  };
}

export default createUpstreamClient;
