// MCP 平台管理面 store（issue #1237 切片 4）。
//
// 后端契约：`docs/api/portal.md` §4.26；路径拼接/格式化在 `lib/mcpPlatform.ts`（纯函数）。
// 本文件只做「一次调用 = 一次请求」+ 错误收口。照 `stores/admin.ts` 既有口径：
//   - 失败**不吞**：已知错误码（mark_taken / mcp_not_ready / role_in_use / last_admin …）给可读的
//     本地化文案，其余回落 `admin.errorPrefix` + 服务端 `error.message` 原文（服务端文案不译）；
//   - 403/404/400 的 `details` 该露就露（启用闸的 `reasons`、role_in_use 的 `user_count`）。
import { defineStore } from 'pinia';
import { api, ApiError, toDisplayText } from '../api';
import { i18n } from '../i18n';
import {
  grantKey,
  grantKeySet,
  mcpLogPath,
  mcpLogsClearPath,
  mcpLogsQuery,
  mcpServerCredentialPath,
  mcpServerCredentialsPath,
  mcpServerEnabledPath,
  mcpServerLogsClearPath,
  mcpServerPath,
  mcpServerRefreshPath,
  mcpServerTestPath,
  MCP_GRANTS_PATH,
  MCP_LOGS_PATH,
  MCP_SERVERS_PATH,
  normalizeCallLog,
  normalizeCallLogDetail,
  type McpCallLog,
  type McpCallLogDetail,
  type McpCredentialDecl,
  type McpGrantMatrix,
  type McpLogFilter,
  type McpRefreshResult,
  type McpServer,
  type McpServerDetail,
  type McpTestResult,
} from '../lib/mcpPlatform';

const t = i18n.global.t;

/** `POST/PUT /api/admin/mcp/servers` 的请求体（`credentials` 只在带了声明时出现）。 */
export interface McpServerInput {
  mark?: string;
  name?: string;
  description?: string;
  url?: string;
  protocol?: string;
  timeout_ms?: number;
  credentials?: McpCredentialDecl[];
}

const emptyMatrix = (): McpGrantMatrix => ({ roles: [], servers: [], grants: [] });

export const useAdminMcpStore = defineStore('adminMcp', {
  state: () => ({
    // ── 服务器 ────────────────────────────────────────────────────────────────
    servers: [] as McpServer[],
    serversLoaded: false,
    serversLoading: false,
    serversErr: null as string | null,
    detail: null as McpServerDetail | null,
    detailLoading: false,
    detailErr: null as string | null,
    // 最近一次 test / refresh 的结果（按 server id 存；界面在行内与详情都显示）。
    testResults: {} as Record<string, McpTestResult>,
    refreshResults: {} as Record<string, McpRefreshResult>,
    // 正在飞的写动作（'<动作>:<id>'），界面据此禁用按钮、防连点。
    busy: null as string | null,
    // ── 授权矩阵 ──────────────────────────────────────────────────────────────
    matrix: emptyMatrix(),
    grantsLoaded: false,
    grantsLoading: false,
    grantsErr: null as string | null,
    // ── 调用历史 ──────────────────────────────────────────────────────────────
    logs: [] as McpCallLog[],
    logsLoading: false,
    logsErr: null as string | null,
    logsLimit: 50,
    // 详情区那段「该服务器最近 N 条」
    serverLogs: [] as McpCallLog[],
    serverLogsLoading: false,
    serverLogsErr: null as string | null,
    logDetail: null as McpCallLogDetail | null,
    logDetailLoading: false,
    logDetailErr: null as string | null,
    // 清理类动作的回报（'x 条' 由界面按 i18n 拼）
    lastCleared: null as number | null,
  }),

  actions: {
    /** 服务端错误信封 → 可读文案（已知码走本地化，未知码回落服务端原文）。 */
    mcpError(err: unknown): string {
      if (err instanceof ApiError) {
        const code = err.code ?? '';
        if (code === 'mark_taken') return t('admin.mcp.errors.markTaken');
        if (code === 'mcp_not_ready') {
          const raw = (err.details as { reasons?: unknown } | undefined)?.reasons;
          const reasons = Array.isArray(raw) ? raw.map((r) => String(r)) : [];
          if (reasons.length > 0) {
            const list = reasons
              .map((r) => (i18n.global.te(`admin.mcp.gateReason.${r}`)
                ? t(`admin.mcp.gateReason.${r}`)
                : r))
              .join(t('admin.mcp.listSeparator'));
            return t('admin.mcp.errors.notReady', { reasons: list });
          }
          return t('admin.mcp.errors.notReadyGeneric');
        }
        if (code === 'role_name_conflict') return t('admin.roles.errors.nameConflict');
        if (code === 'role_in_use') {
          const count = Number((err.details as { user_count?: unknown } | undefined)?.user_count ?? 0);
          return t('admin.roles.errors.roleInUse', { count: Number.isFinite(count) ? count : 0 });
        }
        if (code === 'last_admin') return t('admin.roles.errors.lastAdmin');
      }
      return t('admin.errorPrefix') + toDisplayText(err instanceof Error ? err.message : err);
    },

    // ── 服务器 CRUD ────────────────────────────────────────────────────────────
    async loadServers(): Promise<string | null> {
      this.serversErr = null;
      this.serversLoading = true;
      try {
        const data = await api<{ items?: McpServer[] }>(MCP_SERVERS_PATH);
        this.servers = Array.isArray(data.items) ? data.items : [];
        this.serversLoaded = true;
        return null;
      } catch (e) {
        this.serversErr = this.mcpError(e);
        return this.serversErr;
      } finally {
        this.serversLoading = false;
      }
    },

    async loadServerDetail(id: string): Promise<string | null> {
      this.detailErr = null;
      this.detailLoading = true;
      try {
        const data = await api<McpServerDetail>(mcpServerPath(id));
        this.detail = data;
        return null;
      } catch (e) {
        this.detailErr = this.mcpError(e);
        return this.detailErr;
      } finally {
        this.detailLoading = false;
      }
    },

    async createServer(input: McpServerInput): Promise<string | null> {
      this.busy = 'create';
      try {
        const created = await api<McpServerDetail>(MCP_SERVERS_PATH, {
          method: 'POST',
          body: JSON.stringify(input),
        });
        await this.loadServers();
        if (created?.id) {
          this.detail = created;
        }
        return null;
      } catch (e) {
        this.serversErr = this.mcpError(e);
        return this.serversErr;
      } finally {
        this.busy = null;
      }
    },

    async updateServer(id: string, input: McpServerInput): Promise<string | null> {
      this.busy = `update:${id}`;
      try {
        const updated = await api<McpServerDetail>(mcpServerPath(id), {
          method: 'PUT',
          body: JSON.stringify(input),
        });
        await this.loadServers();
        if (this.detail?.id === id || updated?.id === id) this.detail = updated;
        return null;
      } catch (e) {
        this.detailErr = this.mcpError(e);
        return this.detailErr;
      } finally {
        this.busy = null;
      }
    },

    async deleteServer(id: string): Promise<string | null> {
      this.busy = `delete:${id}`;
      try {
        await api(mcpServerPath(id), { method: 'DELETE' });
        if (this.detail?.id === id) this.detail = null;
        delete this.testResults[id];
        delete this.refreshResults[id];
        await this.loadServers();
        return null;
      } catch (e) {
        this.serversErr = this.mcpError(e);
        return this.serversErr;
      } finally {
        this.busy = null;
      }
    },

    async setEnabled(id: string, enabled: boolean): Promise<string | null> {
      this.busy = `enabled:${id}`;
      this.serversErr = null;
      try {
        const updated = await api<McpServerDetail>(mcpServerEnabledPath(id), {
          method: 'POST',
          body: JSON.stringify({ enabled }),
        });
        const idx = this.servers.findIndex((s) => s.id === id);
        if (idx >= 0) this.servers[idx] = { ...this.servers[idx], ...updated };
        if (this.detail?.id === id) this.detail = { ...this.detail, ...updated };
        return null;
      } catch (e) {
        this.serversErr = this.mcpError(e);
        return this.serversErr;
      } finally {
        this.busy = null;
      }
    },

    async testServer(id: string): Promise<string | null> {
      this.busy = `test:${id}`;
      this.serversErr = null;
      try {
        const res = await api<McpTestResult>(mcpServerTestPath(id), { method: 'POST', body: '{}' });
        this.testResults = { ...this.testResults, [id]: res };
        // 测试会写 last_check_*（闸门状态变了）⇒ 列表与详情都要刷新。
        await this.loadServers();
        if (this.detail?.id === id) await this.loadServerDetail(id);
        return null;
      } catch (e) {
        this.serversErr = this.mcpError(e);
        return this.serversErr;
      } finally {
        this.busy = null;
      }
    },

    async refreshTools(id: string): Promise<string | null> {
      this.busy = `refresh:${id}`;
      this.serversErr = null;
      try {
        const res = await api<McpRefreshResult>(mcpServerRefreshPath(id), { method: 'POST', body: '{}' });
        this.refreshResults = { ...this.refreshResults, [id]: res };
        await this.loadServers();
        if (this.detail?.id === id) await this.loadServerDetail(id);
        return null;
      } catch (e) {
        this.serversErr = this.mcpError(e);
        return this.serversErr;
      } finally {
        this.busy = null;
      }
    },

    // ── 凭据（只写不读）────────────────────────────────────────────────────────
    async setCredential(serverId: string, slot: string, value: string): Promise<string | null> {
      this.busy = `cred:${serverId}:${slot}`;
      this.detailErr = null;
      try {
        // ⚠ 值只走这一次请求体，**不进 state、不进日志**；调用方提交后清空输入框。
        await api(mcpServerCredentialPath(serverId, slot), {
          method: 'PUT',
          body: JSON.stringify({ value }),
        });
        await this.loadServerDetail(serverId);
        await this.loadServers();
        return null;
      } catch (e) {
        this.detailErr = this.mcpError(e);
        return this.detailErr;
      } finally {
        this.busy = null;
      }
    },

    async clearCredential(serverId: string, slot: string): Promise<string | null> {
      this.busy = `cred:${serverId}:${slot}`;
      this.detailErr = null;
      try {
        await api(mcpServerCredentialPath(serverId, slot), { method: 'DELETE' });
        await this.loadServerDetail(serverId);
        await this.loadServers();
        return null;
      } catch (e) {
        this.detailErr = this.mcpError(e);
        return this.detailErr;
      } finally {
        this.busy = null;
      }
    },

    /** 只拉凭据面（详情接口已带 credentials；这个走 `GET .../credentials`，供独立刷新用）。 */
    async loadCredentials(serverId: string): Promise<string | null> {
      try {
        const data = await api<{ items?: McpServerDetail['credentials'] }>(mcpServerCredentialsPath(serverId));
        if (this.detail?.id === serverId) {
          this.detail = { ...this.detail, credentials: Array.isArray(data.items) ? data.items : [] };
        }
        return null;
      } catch (e) {
        this.detailErr = this.mcpError(e);
        return this.detailErr;
      }
    },

    // ── 授权矩阵 ──────────────────────────────────────────────────────────────
    async loadGrants(): Promise<string | null> {
      this.grantsErr = null;
      this.grantsLoading = true;
      try {
        const data = await api<Partial<McpGrantMatrix>>(MCP_GRANTS_PATH);
        this.matrix = {
          roles: Array.isArray(data.roles) ? data.roles : [],
          servers: Array.isArray(data.servers) ? data.servers : [],
          grants: Array.isArray(data.grants) ? data.grants : [],
        };
        this.grantsLoaded = true;
        return null;
      } catch (e) {
        this.grantsErr = this.mcpError(e);
        return this.grantsErr;
      } finally {
        this.grantsLoading = false;
      }
    },

    /** 开关一格：先记旧态 → 调 PUT → 成功改本地；失败回滚并把错误留给调用方显示。 */
    async setGrant(roleId: string, serverId: string, allowed: boolean): Promise<string | null> {
      this.grantsErr = null;
      const before = this.matrix.grants.slice();
      const has = grantKeySet(before).has(grantKey(roleId, serverId));
      if (allowed && !has) {
        this.matrix.grants = [...before, { role_id: roleId, server_id: serverId, tools: null }];
      } else if (!allowed && has) {
        this.matrix.grants = before.filter((g) => !(g.role_id === roleId && g.server_id === serverId));
      }
      try {
        await api(MCP_GRANTS_PATH, {
          method: 'PUT',
          body: JSON.stringify({ role_id: roleId, server_id: serverId, allowed }),
        });
        return null;
      } catch (e) {
        this.matrix.grants = before; // 回滚到点击前
        this.grantsErr = this.mcpError(e);
        return this.grantsErr;
      }
    },

    // ── 调用历史 ──────────────────────────────────────────────────────────────
    async loadLogs(filter: McpLogFilter = {}, opts: { append?: boolean; limit?: number } = {}): Promise<string | null> {
      this.logsErr = null;
      this.logsLoading = true;
      try {
        const limit = opts.limit ?? this.logsLimit;
        const query = mcpLogsQuery({ ...filter, limit });
        const data = await api<{ items?: unknown[] }>(`${MCP_LOGS_PATH}${query}`);
        const rows = (Array.isArray(data.items) ? data.items : []).map(normalizeCallLog);
        this.logs = opts.append ? [...this.logs, ...rows] : rows;
        this.logsLimit = limit;
        return null;
      } catch (e) {
        this.logsErr = this.mcpError(e);
        return this.logsErr;
      } finally {
        this.logsLoading = false;
      }
    },

    async loadServerLogs(serverId: string, limit = 10): Promise<string | null> {
      this.serverLogsErr = null;
      this.serverLogsLoading = true;
      try {
        const query = mcpLogsQuery({ server_id: serverId, limit });
        const data = await api<{ items?: unknown[] }>(`${MCP_LOGS_PATH}${query}`);
        this.serverLogs = (Array.isArray(data.items) ? data.items : []).map(normalizeCallLog);
        return null;
      } catch (e) {
        this.serverLogsErr = this.mcpError(e);
        return this.serverLogsErr;
      } finally {
        this.serverLogsLoading = false;
      }
    },

    async loadLogDetail(id: string): Promise<string | null> {
      this.logDetailErr = null;
      this.logDetailLoading = true;
      try {
        const data = await api<unknown>(mcpLogPath(id));
        this.logDetail = normalizeCallLogDetail(data);
        return null;
      } catch (e) {
        this.logDetailErr = this.mcpError(e);
        return this.logDetailErr;
      } finally {
        this.logDetailLoading = false;
      }
    },

    clearLogDetail(): void {
      this.logDetail = null;
      this.logDetailErr = null;
    },

    /** 清理历史：`serverId === null` ⇒ 全局清理。成功返回删除条数，失败返回 null（错误进对应 err）。 */
    async clearLogs(serverId: string | null, opts: { onHistoryTab?: boolean } = {}): Promise<number | null> {
      const path = serverId ? mcpServerLogsClearPath(serverId) : mcpLogsClearPath();
      try {
        // 后端这两个清理端点不读请求体（也不 `requireJson`）⇒ 不发 body，省一次无意义的序列化。
        const res = await api<{ deleted?: number }>(path, { method: 'POST' });
        const deleted = Number(res?.deleted ?? 0);
        this.lastCleared = Number.isFinite(deleted) ? deleted : 0;
        if (serverId) {
          this.serverLogs = [];
        } else {
          this.serverLogs = [];
        }
        if (opts.onHistoryTab) this.logs = [];
        await this.loadServers();
        if (this.detail) await this.loadServerDetail(this.detail.id);
        return this.lastCleared;
      } catch (e) {
        const message = this.mcpError(e);
        if (opts.onHistoryTab) this.logsErr = message;
        else this.detailErr = message;
        return null;
      }
    },
  },
});
