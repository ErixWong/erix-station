// MCP 上游客户端（issue #1237 设计契约 §2 / §5；切片 2a-2）。
//
// 这一层只做「把一个已授权的 MCP 操作打到上游」：凭据头注入、协议协商、总 deadline、
// 完整报文捕获、错误码映射。**授权判据、落库、审计都不在这里**（见 `mcp-platform.js`）。
//
// 安全口径（§2 URL/Header policy、§11 红线）：
//   · 凭据值只进 HTTP 头；**上游可能把值回显进响应文本 / structuredContent / 错误文案**，
//     所以本层持有本次注入的值列表（`secretValues`），对所有出口统一脱敏（值 → `***`）：
//     归一化结果、错误文案、以及捕获的请求/响应原文（落 `mcp_call_logs` 的就是脱敏后原文）。
//   · 只有 http/https、无 userinfo；重定向**逐跳**处理（最多 3 跳）：每跳重新校验 URL，
//     跨源（scheme+host+port 变化）时丢掉注入的凭据头（同源保留）。
//   · 捕获的完整报文只回给调用方（由它落 `mcp_call_logs`），本模块不打印任何报文；
//     **不设截断上限**——历史存的是完整原文（截断只发生在模型侧，见 runner 的网关工具）。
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
/** 逐跳重定向的最大跳数（§2：跨源时丢弃注入的凭据头）。 */
export const MAX_REDIRECTS = 3;
/** 脱敏掩码（§11：凭据值永不外泄）。 */
export const REDACT_MASK = '***';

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
 * 凭据行（`mcp_server_credentials` 的 `{id, target, required, value_plain}`；`id` 为后端生成的不透明 ID）→ 注入头。
 * - 只有 `value_plain` 非空的凭据才注入；
 * - `required` 但没值 ⇒ `mcp_credential_missing`（**不发起上游请求**），`details.slots` 只带凭据 id（兼容旧 fixture 的 `name`，再退到 target）；
 * - 头名非法 / 撞保留头 / 同目标重复大小写不敏感 ⇒ `mcp_bad_response`（配置坏了，不是网络错）。
 * ⚠ 任何错误文案都**不含**凭据值（`details.slots` 只有 id/target）。
 */
export function buildCredentialHeaders(credentials = []) {
  const headers = {};
  const seen = new Map(); // 小写头名 → 凭据 id
  const missing = [];
  for (const raw of Array.isArray(credentials) ? credentials : []) {
    if (!raw || typeof raw !== 'object') continue;
    // 标签优先用不可变 id（issue #1248）；兼容旧测试 fixture 的 `name`；再退到 target。绝不泄值。
    const slot = (typeof raw.id === 'string' && raw.id !== '') ? raw.id
      : (typeof raw.name === 'string' && raw.name !== '' ? raw.name : String(raw.target ?? ''));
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
 * 凭据值脱敏（§11 红线）：把文本里出现的每个凭据值按**字符串字面**替换成 `***`。
 * 值可能含正则元字符 / 引号 / 反斜杠 ⇒ 绝不用正则，只 `split/join`（等价于不可变替换）；
 * 空值（`''` / 非字符串）跳过；长值优先替换（避免短值是长值子串时先被切碎）。
 * @param {unknown} text
 * @param {Array<string>} values
 * @returns {string}
 */
/** 凭据值在 JSON 报文里的转义形态（`a"b\c` ⇒ `a\"b\\c`）。 */
function jsonEscaped(value) {
  try {
    const s = JSON.stringify(value);
    return typeof s === 'string' ? s.slice(1, -1) : value;
  } catch {
    return value;
  }
}

/**
 * 脱敏用的「针」列表：每个凭据值同时给出原始字面与 JSON 转义后的字面
 * （上游把凭据回显在 JSON 响应里时是转义形态，只替换原始值会漏），去重、长值优先。
 */
export function redactionNeedles(values = []) {
  const list = Array.isArray(values) ? values : [values];
  const set = new Set();
  for (const value of list) {
    if (typeof value !== 'string' || value === '' || value === REDACT_MASK) continue;
    set.add(value);
    const escaped = jsonEscaped(value);
    if (typeof escaped === 'string' && escaped !== '' && escaped !== value) set.add(escaped);
  }
  return [...set].sort((a, b) => b.length - a.length);
}

export function redactSecrets(text, values = []) {
  if (typeof text !== 'string' || text === '') return typeof text === 'string' ? text : '';
  let out = text;
  for (const needle of redactionNeedles(values)) {
    out = out.split(needle).join(REDACT_MASK);
  }
  return out;
}

/**
 * 递归脱敏（对象/数组/字符串/键）：`structuredContent` 之类的结构化出口用它，
 * 这样**字符串值与对象键逐个脱敏**（含 JSON 转义形态），且保留非字符串类型。
 * 不设深度上限（旧实现 >32 层原样返回 ⇒ 深处凭据会漏），只靠 `WeakSet` 防环；
 * 上游 JSON 本身无环，遇环返回 `[Circular]` 占位（绝不把原对象引用漏出去）。
 */
export function redactDeep(value, values = [], { depth = 0, seen = new WeakSet() } = {}) {
  if (typeof value === 'string') return redactSecrets(value, values);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, values, { depth: depth + 1, seen }));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[redactSecrets(k, values)] = redactDeep(v, values, { depth: depth + 1, seen });
  }
  return out;
}

/**
 * 归一化上游 `tools/call` 结果（§2「Result shape」）：`content:[{type:'text',text}]`，
 * 保留 `isError` / `structuredContent`；非 text 块给一行摘要（`[image omitted]` 等）。
 * `secrets` 非空时，`content[].text` 与 `structuredContent` 一律脱敏（上游可能回显注入的凭据值）。
 */
export function normalizeToolResult(result, { secrets = [] } = {}) {
  const raw = result && typeof result === 'object' ? result : {};
  const blocks = Array.isArray(raw.content) ? raw.content : [];
  const content = [];
  for (const block of blocks) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      content.push({ type: 'text', text: redactSecrets(block.text, secrets) });
      continue;
    }
    const type = block && typeof block === 'object' && typeof block.type === 'string' ? block.type : 'unknown';
    content.push({ type: 'text', text: `[${type} omitted]` });
  }
  const out = { content };
  if (raw.isError === true) out.isError = true;
  if (raw.structuredContent !== undefined && raw.structuredContent !== null) {
    out.structuredContent = secrets.length > 0 ? redactDeep(raw.structuredContent, secrets) : raw.structuredContent;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 报文捕获用的 fetch 包装（完整捕获 + 逐跳重定向）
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

/** 重定向状态码（301/302/303 会把 POST 降成 GET；307/308 保留方法与 body）。 */
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
/** 跟随重定向时一并丢弃的头（跨源）：注入的凭据头 + 标准鉴权头。 */
const AUTH_HEADER_NAMES = new Set(['authorization', 'proxy-authorization']);

const headerEntries = (headers) => {
  if (!headers) return [];
  if (typeof headers.entries === 'function') return [...headers.entries()];
  if (Array.isArray(headers)) return headers;
  return Object.entries(headers);
};

/** 重新构造头对象（丢掉 `drop` 里的头名 —— 小写比对）。 */
function filterHeaders(headers, drop = new Set()) {
  const out = new Headers();
  for (const [k, v] of headerEntries(headers)) {
    const lower = String(k).toLowerCase();
    if (AUTH_HEADER_NAMES.has(lower) || drop.has(lower)) continue;
    out.set(k, String(v));
  }
  return out;
}

/**
 * 从一个 Response 的克隆上把**完整**文本读完（不设字节上限、不设固定等待）。
 * 流被中止（超时 / 连接断）时保留已到手的片段（`rec.chunks` 不完整但不会报错）。
 */
async function drainClone(clone, rec) {
  try {
    const reader = clone.body?.getReader?.();
    if (!reader) {
      rec.chunks.push(await clone.text());
      return;
    }
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) rec.chunks.push(decoder.decode(value, { stream: true }));
    }
    rec.chunks.push(decoder.decode());
  } catch { /* 超时 / 已取消：保留已有片段 */ }
}

// ---------------------------------------------------------------------------
// 错误映射
// ---------------------------------------------------------------------------

/**
 * 任意上游异常 → `UpstreamError`（§5 四类码）。
 * 口径：超时 `mcp_call_timeout`；网络 / HTTP / 连接期协商失败 `mcp_unreachable`；
 * 协议或响应形状错 `mcp_bad_response`。`message` 截断到 300 字符、`secrets` 非空时脱敏
 * （上游可能把凭据值回显进错误文本）。
 */
export function mapUpstreamError(err, { timedOut = false, secrets = [] } = {}) {
  if (err instanceof UpstreamError) return err;
  const code = typeof err?.code === 'string' ? err.code : '';
  const name = typeof err?.name === 'string' ? err.name : '';
  const text = truncateText(redactSecrets(String(err?.message ?? err ?? 'unknown error'), secrets), 300);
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
 * @returns {{listTools: Function, callTool: Function, captured: Function, close: Function}}
 */
export function createUpstreamClient({
  server = {}, credentials = [], fetchImpl, timeoutMs,
} = {}) {
  const url = validateUpstreamUrl(server?.url);
  const headers = buildCredentialHeaders(credentials);
  // 本次注入的凭据值列表（脱敏真源，所有出口都用它；值含特殊字符 ⇒ 只按字符串字面替换）。
  const secretValues = Object.values(headers).filter((v) => typeof v === 'string' && v !== '');
  const credentialHeaderNames = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
  const httpFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof httpFetch !== 'function') {
    throw new UpstreamError(UPSTREAM_ERRORS.UNREACHABLE, '当前运行时没有可用的 fetch 实现');
  }
  const rawTimeout = timeoutMs ?? server?.timeout_ms;
  const budget = Number.isFinite(Number(rawTimeout)) && Number(rawTimeout) > 0 ? Math.trunc(Number(rawTimeout)) : 60000;
  const deadlineAt = Date.now() + budget;
  const remaining = () => Math.max(1, deadlineAt - Date.now());

  /** @type {Array<{url: string, method: string, status: number|null, contentType: string, requestText: string, chunks: string[], error?: string}>} */
  const exchanges = [];
  const pending = [];
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  /** 把一个 Response 的副本丢给后台完整读取（不阻塞原流、不设上限）。 */
  const captureResponse = (res, rec) => {
    try {
      const clone = res.clone();
      pending.push(drainClone(clone, rec));
    } catch {
      rec.chunks.push('[response body not capturable]');
    }
  };

  /** 逐跳重定向：返回下一跳的 `{url, init}`；不应跟随时返回 null。 */
  const nextHop = (res, currentUrl, currentInit) => {
    if (!REDIRECT_STATUS.has(Number(res?.status ?? 0))) return null;
    const location = res?.headers?.get?.('location');
    if (!location) return null;
    const target = validateUpstreamUrl(new URL(location, currentUrl).href);
    const from = validateUpstreamUrl(currentUrl);
    const crossOrigin = target.origin !== from.origin;
    const status = Number(res.status);
    const method = String(currentInit?.method ?? 'GET').toUpperCase();
    // 303 一律降 GET；301/302 上的 POST 也降 GET（fetch 语义）；307/308 保留方法与 body。
    const downgrades = status === 303 || ((status === 301 || status === 302) && method === 'POST');
    const next = { ...currentInit, headers: currentInit?.headers };
    // 跨源：注入的凭据头 + authorization/proxy-authorization + 会话头（mcp-session-id）一律不带过去，
    // 否则本平台的会话 ID 会被转发到别的源（会话固定 / 侧信道）。
    if (crossOrigin) {
      next.headers = filterHeaders(currentInit?.headers, new Set([...credentialHeaderNames, 'mcp-session-id']));
    }
    if (downgrades) {
      next.method = method === 'HEAD' ? 'HEAD' : 'GET';
      delete next.body;
      next.headers = filterHeaders(next.headers ?? currentInit?.headers, new Set(['content-type', 'content-length']));
    }
    return { url: target.href, init: next, crossOrigin };
  };

  const capturedFetch = async (input, init = {}) => {
    let currentUrl = typeof input === 'string' ? input : (input?.url ?? String(input));
    let currentInit = { ...init };
    for (let hop = 0; ; hop += 1) {
      // 每跳再校一次 URL（真正发出去的地址）：非 http/https、带 userinfo 的请求一律不发。
      validateUpstreamUrl(currentUrl);
      const rec = {
        url: currentUrl,
        method: String(currentInit?.method ?? 'GET'),
        status: null,
        contentType: '',
        requestText: redactSecrets(bodyToText(currentInit?.body), secretValues),
        chunks: [],
      };
      exchanges.push(rec);
      const signal = combineSignals(currentInit?.signal, controller.signal);
      let res;
      try {
        // `redirect: 'manual'`：重定向由本层逐跳处理（才能跨源丢凭据头 + 每跳校 URL）。
        res = await httpFetch(currentUrl, { ...currentInit, signal, redirect: 'manual' });
      } catch (err) {
        rec.error = truncateText(redactSecrets(String(err?.message ?? err), secretValues), 300);
        throw err;
      }
      rec.status = Number(res?.status ?? 0) || null;
      rec.contentType = res?.headers?.get?.('content-type') ?? '';
      // 捕获响应原文：克隆后完整读完（不截断，不设固定等待）。
      captureResponse(res, rec);
      const hopNext = nextHop(res, currentUrl, currentInit);
      if (!hopNext) return res;
      if (hop + 1 > MAX_REDIRECTS) {
        throw new UpstreamError(
          UPSTREAM_ERRORS.UNREACHABLE,
          `上游重定向次数超过上限（${MAX_REDIRECTS} 跳）`,
          { en: `upstream redirects exceed the limit of ${MAX_REDIRECTS} hops`, details: { hops: MAX_REDIRECTS } },
        );
      }
      currentUrl = hopNext.url;
      currentInit = hopNext.init;
    }
  };

  const sdkClient = new Client(
    { ...CLIENT_INFO },
    { versionNegotiation: versionNegotiationFor(server?.protocol) },
  );
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
    fetch: capturedFetch,
    // `follow` ⇒ 重定向交给 `fetch`（即我们的 `capturedFetch`）逐跳处理，SDK 不再自己跟。
    redirectPolicy: 'follow',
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
    // 完整等待（不设 50ms 收集窗，否则大报文的捕获会被截掉）；流被中止时保留已到手片段。
    await Promise.allSettled(pending);
    const requestText = redactSecrets(
      exchanges.map((e) => e.requestText).filter((t) => t !== '').join('\n'), secretValues);
    const responseText = redactSecrets(exchanges.map((e) => {
      const body = e.chunks.join('');
      return e.error && body === '' ? `[request failed] ${e.error}` : body;
    }).filter((t) => t !== '').join('\n'), secretValues);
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
      throw mapUpstreamError(err, { timedOut, secrets: secretValues });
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
    /** 失败路径也能取到已捕获的（脱敏后）报文文本。 */
    async captured() {
      return collected();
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
