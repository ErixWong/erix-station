// runner/lib/port-tools.js —— 端口 claim 的 **runner 工具面**（application-shelf 切片 8，§10.1/§11）。
//
// 设计口径（§11「平台能力对 agent 是 runner 工具，不是 MCP」）：三个工具 `port.list` / `port.claim` /
// `port.revoke` 调 portal 的 internal API（`GET/POST /api/internal/port-claims*`），凭证是 agentd 手里的
// **per-container token**——worker 不持 token（`buildWorkerEnv` 删掉 `ERIX_STATION_TOKEN`），所以一次调用
// 走 IPC（`MSG.PORT_TOOLS_CALL`）由 agentd 代发；portal 侧身份 = 容器属主（user.id），**body 从不提供身份**，
// 「能动谁」由 port-claims 模块的跨表一致性/归属判据 fail-closed。
//
// 失败口径（与 `mcp-platform-tool.js` 同一族约定）：**一切失败包成工具结果**（`metadata.isError`），
// 不抛宿主异常——claim 被拒（409 reserved / 400 参数）是模型要读懂并据此改道的信息，不是 worker 崩的理由。

/** 三个工具名（§10.1 逐字；注册处按此集合路由）。 */
export const PORT_TOOL_NAMES = Object.freeze(['port.list', 'port.claim', 'port.revoke']);

/** claim 命令参数上限（与 portal `PORT_CLAIM_LAUNCH_COMMAND_MAX` 同值；超限本地先挡，省一次往返）。 */
export const PORT_LAUNCH_COMMAND_MAX = 512;

/** 号池范围（S4/PR #1408：与 portal `previewpool.js` 的 `PREVIEW_PORT_POOL_START/END` 同值；本地预校验收窄，
 * 越界号在 worker 侧先挡省一次往返；portal 侧 `assertClaimInput` 仍是唯一真门禁）。
 * ⚠ **这是抄来的一份**（runner 是另一个部署物，容器里没有 portal 源码，import 不到 `previewpool.js`），
 * 漂了会被 `portal/test/port-claim-wiring.test.js` ⑧ 当场钉红（值与源码字面量两层各钉一次，S-3）。 */
export const PORT_CLAIM_PORT_POOL = Object.freeze({ min: 22000, max: 29999 });

/** 工具 schemas（registry/baseToolSchemas 注册用）。 */
export const PORT_TOOL_SCHEMAS = Object.freeze([
  {
    name: 'port.list',
    description: '列出本 FDE 已登记的端口 claim（active+pending：端口、状态、应用、app_dir、launch_command）。'
      + '登记即预留——active+pending 的 (FDE, 端口) 别的进程不能占（§10.1）。',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'port.claim',
    description: '为一个注册应用登记端口（body 三键：application_id / port / launch_command）。'
      + `port 必须落在安全高端号池（22000-29999）；launch_command 是清扫执法判据（非空、≤${PORT_LAUNCH_COMMAND_MAX} 字，`
      + 'cmdline 要匹配它）。同 FDE active claim ≤10 自动通过，超额落 pending 等管理员审批。'
      + '同应用重登同端口幂等；换启动方式须先 port.revoke 再重新 claim。',
    inputSchema: {
      type: 'object',
      properties: {
        application_id: { type: 'string', description: '注册应用 id（app_…）；claim 的 fde 必须等于该应用的 owner' },
        port: { type: 'integer', description: '要预留的端口（安全高端号池内的整数）' },
        launch_command: { type: 'string', description: '启动命令（清扫按 cmdline 匹配它执法）' },
      },
      required: ['application_id', 'port', 'launch_command'],
    },
  },
  {
    name: 'port.revoke',
    description: '撤销一个 claim（active|pending 均可；只能撤本容器的，撤销即释放预留，号码可再 claim）。',
    inputSchema: {
      type: 'object',
      properties: {
        claim_id: { type: 'string', description: 'claim id（apc_…，port.list 返回里的 claim_id）' },
        reason: { type: 'string', description: '撤销理由（可选，落 decision_note）' },
      },
      required: ['claim_id'],
    },
  },
]);

function toolError(code, message, extra = {}) {
  const tail = Object.keys(extra).length > 0 ? ` ${JSON.stringify(extra)}` : '';
  return {
    content: `端口 claim 失败：${code} — ${message}${tail}`,
    metadata: { isError: true, portClaimError: code, ...extra },
  };
}

function ok(payload) {
  let text;
  try { text = JSON.stringify(payload ?? {}); } catch { text = '{}'; }
  return { content: text, metadata: { isError: false } };
}

/**
 * 组装三个端口工具（引擎 `executeTool(name, input)` 形态）。
 * @param {{ callInternal: (tool: string, args: object) => Promise<{ok?: boolean, data?: any, status?: number, error?: {code?: string, message?: string}}> , log?: Function|null}} options
 *   `callInternal` 由注册处注入（worker：`ipcRequest(MSG.PORT_TOOLS_CALL, {run_id, tool, args})` 的响应；
 *   agentd 侧转成 `GET/POST /api/internal/port-claims*`）。返回值约定：成功 `{ok:true, data}`；
 *   失败 `{ok:false, error:{code,message}}`（agentd 已把 InternalError 内化成这个形状）。
 */
export function createPortTools({ callInternal, log = null } = {}) {
  async function call(tool, args) {
    if (typeof callInternal !== 'function') {
      return toolError('port_channel_unavailable', '平台调用通道未装配（callInternal 缺失）', { tool });
    }
    let resp;
    try {
      resp = await callInternal(tool, args);
    } catch (err) {
      const code = typeof err?.code === 'string' && err.code !== '' ? err.code : 'port_channel_error';
      if (log) log('warn', 'port tool call threw', { tool, code });
      return toolError(code, String(err?.message ?? err).replace(/\s+/g, ' ').trim().slice(0, 300), { tool });
    }
    if (resp && resp.ok === true) return ok(resp.data ?? {});
    const code = typeof resp?.error?.code === 'string' && resp.error.code !== ''
      ? resp.error.code : 'port_claim_failed';
    const message = String(resp?.error?.message ?? '端口 claim 调用失败').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (log) log('warn', 'port tool call rejected', { tool, code });
    return toolError(code, message, { tool });
  }

  return {
    schemas: PORT_TOOL_SCHEMAS,
    /** @returns {Promise<{content: string, metadata: object}>} 永远返回工具结果，不抛。 */
    async executeTool(name, input = {}) {
      try {
        if (name === 'port.list') return await call('port.list', {});
        if (name === 'port.claim') {
          const applicationId = typeof input?.application_id === 'string' ? input.application_id.trim() : '';
          const port = Number(input?.port);
          const cmd = typeof input?.launch_command === 'string' ? input.launch_command.trim() : '';
          if (applicationId === '') return toolError('port_claim_invalid_args', 'application_id 必填', { tool: name });
          if (!Number.isInteger(port)) return toolError('port_claim_invalid_args', 'port 必须是整数', { tool: name });
          // S4（PR #1408）：本地预校验补号池范围（22000–29999）——越界号不必白跑一趟 internal 往返。
          if (port < PORT_CLAIM_PORT_POOL.min || port > PORT_CLAIM_PORT_POOL.max) {
            return toolError('port_claim_invalid_args',
              `port 必须落在安全高端号池 ${PORT_CLAIM_PORT_POOL.min}-${PORT_CLAIM_PORT_POOL.max}`, { tool: name });
          }
          if (cmd === '' || cmd.length > PORT_LAUNCH_COMMAND_MAX) {
            return toolError('port_claim_invalid_args', `launch_command 必填且 ≤${PORT_LAUNCH_COMMAND_MAX} 字符`, { tool: name });
          }
          return await call('port.claim', { application_id: applicationId, port, launch_command: cmd });
        }
        if (name === 'port.revoke') {
          const claimId = typeof input?.claim_id === 'string' ? input.claim_id.trim() : '';
          if (claimId === '') return toolError('port_claim_invalid_args', 'claim_id 必填', { tool: name });
          const reason = typeof input?.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
          return await call('port.revoke', { claim_id: claimId, reason });
        }
        return toolError('port_tool_unknown', `不是端口工具：${String(name)}`, { tools: [...PORT_TOOL_NAMES] });
      } catch (err) {
        // 兜底：本模块的约定是「失败只成结果、不抛宿主异常」。
        return toolError('port_internal_error', String(err?.message ?? err).slice(0, 300));
      }
    },
  };
}
