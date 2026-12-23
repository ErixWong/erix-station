// MCP 平台管理面（issue #1237 切片 4）的纯函数与 DTO 类型。
//
// 后端契约：`docs/api/portal.md` §4.26（`portal/src/mcp-platform.js` + `http.js` 的 /api/admin/mcp/*）。
// 这里只放**可单测的纯东西**（路径拼接、人类可读字节、DTO 收窄）；请求与状态在 `stores/adminMcp.ts`，
// 界面在 `views/AdminMcpView.vue` / `views/AdminRolesView.vue`。

/** `docs/api/portal.md` §4.26：`POST /api/admin/mcp/servers/:id/enabled` 的闸门理由（固定三值）。 */
export const MCP_GATE_REASONS = ['missing_credentials', 'not_tested', 'tools_not_refreshed'] as const;
export type McpGateReason = (typeof MCP_GATE_REASONS)[number];

/** `POST /api/admin/mcp/servers/:id/{test,refresh-tools}` 的失败码（上游失败不是 500，是 200 + ok:false）。 */
export const MCP_ERROR_CODES = [
  'mcp_unreachable', 'mcp_call_timeout', 'mcp_bad_response', 'mcp_credential_missing',
] as const;

/** 协议版本下拉的取值（后端 `PROTOCOLS` 同表）。 */
export const MCP_PROTOCOLS = ['auto', '2025-11-25', '2026-07-28'] as const;
export type McpProtocol = (typeof MCP_PROTOCOLS)[number];

/** 表单里的凭据槽声明（保存时的 `credentials[]`，issue #1248：不再有手填槽名）。 */
export interface McpCredentialDecl {
  /** 已有槽的不可变 id（编辑时带上以保留值）；新增槽无 id，由后端生成。 */
  id?: string;
  target: string;
  required: boolean;
  description: string;
  /** 凭据值（只写）：空串表示不提交（不修改）。保存前会剔掉空串。 */
  value?: string;
}

/** `GET /api/admin/mcp/servers` 的行 DTO（无凭据值）。 */
export interface McpServer {
  id: string;
  mark: string;
  name: string;
  description: string;
  url: string;
  protocol: string;
  timeout_ms: number;
  enabled: boolean;
  last_check_at: string | null;
  last_check_ok: boolean;
  last_error_code: string | null;
  tools_cache_at: string | null;
  tool_count: number;
  granted_role_count: number;
  history_bytes: number;
  updated_at?: string | null;
  created_at?: string | null;
}

/** 凭据（**只有 `has_value`，永远没有值**；issue #1248：主键是后端生成的不透明 `id`，不再是槽名）。 */
export interface McpCredential {
  id: string;
  target: string;
  required: boolean;
  description: string;
  has_value: boolean;
  updated_at?: string | null;
}

/** 缓存的工具项（`refresh-tools` 归一化后的形状）。 */
export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/** `GET /api/admin/mcp/servers/:id` 的详情 DTO。 */
export interface McpServerDetail extends McpServer {
  credentials: McpCredential[];
  /** 缓存的工具清单（`tools_cache`）；后端未下发时前端按「未知」处理（不拿 0 冒充）。 */
  tools?: McpTool[];
}

/** 授权矩阵数据（`GET /api/admin/mcp/grants`）。 */
export interface McpGrantMatrix {
  roles: Array<{ id: string; name: string; display_name: string; is_admin: boolean }>;
  servers: Array<{ id: string; mark: string; name: string; enabled: boolean }>;
  grants: Array<{ role_id: string; server_id: string; tools: unknown }>;
}

/** 调用历史行（列表不带 request/response 全文）。 */
export interface McpCallLog {
  id: string;
  server_id: string | null;
  server_mark: string | null;
  role_id: string | null;
  role_name: string | null;
  user_id: string | null;
  user_login: string | null;
  kind: string;
  tool: string | null;
  outcome: string;
  error_code: string | null;
  duration_ms: number | null;
  bytes: number;
  created_at: string | null;
}

/** `GET /api/admin/mcp/logs/:id`：多了 request/response 原文。 */
export interface McpCallLogDetail extends McpCallLog {
  request: string | null;
  response: string | null;
}

/** `GET/POST .../servers/:id/test` 的响应。 */
export interface McpTestResult {
  ok: boolean;
  latencyMs: number;
  toolCount: number;
  errorCode?: string;
}

/** `POST .../servers/:id/refresh-tools` 的响应。 */
export interface McpRefreshResult {
  ok: boolean;
  tools: McpTool[];
  count: number;
  errorCode?: string;
}

// ---- 路径（一个地方拼，避免视图里散落模板串）-------------------------------------------

const enc = (value: string): string => encodeURIComponent(value);
export const MCP_SERVERS_PATH = '/api/admin/mcp/servers';
export const MCP_GRANTS_PATH = '/api/admin/mcp/grants';
export const MCP_LOGS_PATH = '/api/admin/mcp/logs';
export const mcpServerPath = (id: string): string => `${MCP_SERVERS_PATH}/${enc(id)}`;
export const mcpServerEnabledPath = (id: string): string => `${mcpServerPath(id)}/enabled`;
export const mcpServerTestPath = (id: string): string => `${mcpServerPath(id)}/test`;
export const mcpServerRefreshPath = (id: string): string => `${mcpServerPath(id)}/refresh-tools`;
export const mcpServerCredentialsPath = (id: string): string => `${mcpServerPath(id)}/credentials`;
export const mcpServerCredentialPath = (id: string, slot: string): string =>
  `${mcpServerCredentialsPath(id)}/${enc(slot)}`;
export const mcpServerLogsClearPath = (id: string): string => `${mcpServerPath(id)}/logs/clear`;
export const mcpLogsClearPath = (): string => `${MCP_LOGS_PATH}/clear`;
export const mcpLogPath = (id: string): string => `${MCP_LOGS_PATH}/${enc(id)}`;

/** `GET /api/admin/mcp/logs` 的筛选参数（只有非空项才进 query）。 */
export interface McpLogFilter {
  server_id?: string;
  role_id?: string;
  user_id?: string;
  kind?: string;
  outcome?: string;
  before?: string;
  limit?: number;
}

export function mcpLogsQuery(filter: McpLogFilter): string {
  const q = new URLSearchParams();
  const put = (key: string, value: string | number | undefined | null): void => {
    if (value === undefined || value === null) return;
    const text = String(value).trim();
    if (text === '') return;
    q.set(key, text);
  };
  put('server', filter.server_id);
  put('role', filter.role_id);
  put('user', filter.user_id);
  put('kind', filter.kind);
  put('outcome', filter.outcome);
  put('before', filter.before);
  put('limit', filter.limit);
  const text = q.toString();
  return text === '' ? '' : `?${text}`;
}

// ---- 展示格式化 ------------------------------------------------------------------------

/** 人类可读字节（KB / MB；用 1024 进制，界面把数字标为「逻辑数据大小」不是磁盘占用）。 */
export function humanBytes(bytes: number | null | undefined): string {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
  if (value >= 1024 * 1024) {
    const mb = value / (1024 * 1024);
    return `${Math.round(mb * 10) / 10} MB`;
  }
  if (value >= 1024) {
    const kb = value / 1024;
    return `${Math.round(kb * 10) / 10} KB`;
  }
  return `${Math.round(value)} B`;
}

/** 时间戳 → 可读（不可解析 ⇒ `—`，不显示 `Invalid Date`）。 */
export function formatStamp(value: string | null | undefined): string {
  if (typeof value !== 'string' || value.trim() === '') return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

/** 启用闸还缺什么（纯函数：详情/列表都能用；后端 409 的 `details.reasons` 也按同一张表解释）。 */
export function gateReasonsOf(server: Pick<McpServer, 'last_check_ok' | 'tool_count'> & {
  credentials?: McpCredential[];
}): McpGateReason[] {
  const reasons: McpGateReason[] = [];
  if ((server.credentials ?? []).some((c) => c.required && !c.has_value)) reasons.push('missing_credentials');
  if (server.last_check_ok !== true) reasons.push('not_tested');
  if (!(server.tool_count > 0)) reasons.push('tools_not_refreshed');
  return reasons;
}

/** 授权键（矩阵里一格的身份）。 */
export const grantKey = (roleId: string, serverId: string): string => `${roleId}\u0000${serverId}`;

/** 把矩阵的 `grants` 收成可查的键集合。 */
export function grantKeySet(grants: Array<{ role_id: string; server_id: string }>): Set<string> {
  return new Set(grants.map((g) => grantKey(g.role_id, g.server_id)));
}

/** 收窄一个网络来的日志行（脏值退化，不造数字）。 */
export function normalizeCallLog(raw: unknown): McpCallLog {
  const v = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const text = (value: unknown): string | null =>
    (typeof value === 'string' && value !== '' ? value : null);
  const num = (value: unknown): number | null =>
    (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return {
    id: typeof v.id === 'string' ? v.id : '',
    server_id: text(v.server_id),
    server_mark: text(v.server_mark),
    role_id: text(v.role_id),
    role_name: text(v.role_name),
    user_id: text(v.user_id),
    user_login: text(v.user_login),
    kind: typeof v.kind === 'string' ? v.kind : '',
    tool: text(v.tool),
    outcome: typeof v.outcome === 'string' ? v.outcome : '',
    error_code: text(v.error_code),
    duration_ms: num(v.duration_ms),
    bytes: num(v.bytes) ?? 0,
    created_at: text(v.created_at),
  };
}

/** 详情节：在 {@link normalizeCallLog} 上补 request/response 原文（缺席 ⇒ null）。 */
export function normalizeCallLogDetail(raw: unknown): McpCallLogDetail {
  const v = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    ...normalizeCallLog(raw),
    request: typeof v.request === 'string' ? v.request : null,
    response: typeof v.response === 'string' ? v.response : null,
  };
}

/** 大文本折叠阈值（超过这个字节数的 request/response 默认折叠）。 */
export const LARGE_TEXT_BYTES = 2048;

export function isLargeText(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false;
  return new Blob([text]).size > LARGE_TEXT_BYTES;
}

/** 表单合法性（空 → 可提交；前端不做服务端语义校验，只挡「连形状都没有」的输入）。 */
export function credentialDeclsOf(server: McpServerDetail | null): McpCredentialDecl[] {
  // 只映射声明形状（id/target/required/description）；**不映射 value**（只写不读，值不回显）。
  return (server?.credentials ?? []).map((c) => ({
    id: c.id,
    target: c.target,
    required: c.required === true,
    description: c.description ?? '',
  }));
}
