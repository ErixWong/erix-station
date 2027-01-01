// portal/src/agent-tools.js —— **caller 工具中继**（issue #1362 切片 3b，`docs/design/agent-api.md` §6.1–§6.4/§6.6）。
//
// 一句话：模型在 Worker 里点了一个 caller 声明的工具 ⇒ portal 主线程把它落成**持久的一行中继账**
// （`agent_tool_calls` + 同 seq 的 `agent_tool_call` 事件 + 审计），等属主 token 经 §2.18.7 的结果端点
// 回带，再把结果原路送回 Worker 继续 `runToolLoop`。Worker 不碰 DB（§5.7 单写者 = portal 主线程）。
//
// 三条承重口径：
//   ① **先落账再等**（§6.6）：pending 行 + `agent_tool_call` 事件在**同一事务**里写（同 seq——事件行的
//      `seq` 就是工具调用行的 `seq`，`http.js` 的 SSE pending 补发靠这个约定不重复发同一事件），
//      提交后才推 SSE。崩溃后 pending 行还在，恢复路径把它收敛成 `cancelled`（§6.6）。
//   ② **等得到、也等得起**（§6.3）：结果端点（`agent-api.js#submitToolCallResult`）与中继**同进程**
//      ⇒ 提交后调 `notifyToolResultSettled(callId)` 直接唤醒；另加**轮询兜底**（丢唤醒不能让 run 悬死）。
//      超时默认 60s ⇒ CAS `pending → timeout` + `agent_tool_result` 事件 + 审计，并回给模型一条
//      **工具错误结果**（run 不因工具超时失败）；迟到的结果由结果端点判 409 `tool_call_expired`。
//   ③ **审计不放正文**（§6.4）：`agent_api.tool_call` 的 details 只有 id 与工具名——args 与结果正文
//      可能带用户数据，而审计是管理员可读的长期留存面。
//
// 依赖方向：agent-tools → { seq, id, auth(audit), internal(notifySessionEvents), shared/audit-actions }。
// **不 import agent-api.js**（结果端点反过来 import 本模块的 `notifyToolResultSettled` ⇒ 单向无环）。

import { allocSeq } from './seq.js';
import { newId } from './id.js';
import * as auth from './auth.js';
import { notifySessionEvents } from './internal.js';
import { ACTIONS } from '../shared/audit-actions.js';

// ── 常量（§6.3 / §6.4）────────────────────────────────────────────────────────────
// 声明裁剪（§6.4）：入口（`agent-api.js#validateTools`）**只校类型不裁长度**，`tool_snapshot` 存的是
// 原声明；裁剪发生在**执行器构造模型面前那一份工具面**时（这里），因为「300/600」是 prompt 体积治理，
// 不是调用方的错误。字符数按 JS 字符计（与 §6.4 的「字符」口径一致；字节口径是结果正文那把尺，见下）。
export const TOOL_DECL_DESCRIPTION_MAX_CHARS = 300;
export const TOOL_DECL_SCHEMA_MAX_CHARS = 600;
// 单次工具调用等结果的默认上限（§6.3「默认 60s，可配置」）。
// ⚠ **不新增 env 旋钮**（env-knob 台账零改动）：可注入性走 `createToolRelay({ toolTimeoutMs })`。
export const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
// 等结果时的兜底轮询间隔：进程内唤醒是主路径，轮询只兜「唤醒丢了 / 结果由别的连接写入」。
export const DEFAULT_RESULT_POLL_MS = 500;

// 调用方没给 `input_schema` 时的中立 schema：「任意对象」。
// 为什么不是 `{}`：provider 侧 `parameters` 直接取 `inputSchema`（引擎 `canonicalToolsToOpenAI`），
// 给一个显式 `type: 'object'` 比让上游猜更稳，也不要把 `additionalProperties: false` 那种「禁一切参数」
// 的语义误加给「没声明 schema」的工具。
const OPEN_OBJECT_SCHEMA = Object.freeze({ type: 'object', additionalProperties: true });

/** §6.4：description 截到 300 字符（超长只截，不报错——原声明已在 `tool_snapshot` 里）。 */
export function clipToolDescription(value) {
  if (typeof value !== 'string' || value === '') return null;
  return value.length > TOOL_DECL_DESCRIPTION_MAX_CHARS
    ? value.slice(0, TOOL_DECL_DESCRIPTION_MAX_CHARS)
    : value;
}

/**
 * §6.4：input_schema 截到 600 字符——**序列化后**按字符裁。
 *
 * 为什么降级成「合法 schema + 原文头部」而不是硬截 JSON 串：引擎把 `inputSchema` 原样交给 provider
 * 当 `parameters`（`canonicalToolsToOpenAI`），半个 JSON 会让整次请求 400；所以超长时保留一个合法
 * schema（任意对象）并把原文前 600 字符放进 `description`（JSON Schema 标准注解键，provider 不会拒），
 * 让模型至少看得见原 schema 的形状。宁可有损，不可让 run 因声明过大而起不来。
 */
export function clipToolInputSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { ...OPEN_OBJECT_SCHEMA };
  let serialized;
  try { serialized = JSON.stringify(schema); } catch { return { ...OPEN_OBJECT_SCHEMA }; }
  if (typeof serialized !== 'string' || serialized === '') return { ...OPEN_OBJECT_SCHEMA };
  if (serialized.length <= TOOL_DECL_SCHEMA_MAX_CHARS) return schema;
  return {
    type: 'object',
    additionalProperties: true,
    description: serialized.slice(0, TOOL_DECL_SCHEMA_MAX_CHARS),
  };
}

/**
 * `runs.tool_snapshot` → 引擎 `tools` 声明（§6.1 白名单 / §6.4 裁剪）。
 *
 * 引擎形状是 `{ name, description, inputSchema, replay? }`（键名 `inputSchema`，**不是** `input_schema`
 * ——快照里存的是调用方的 `input_schema`，这里是两套名字的翻译点）。
 * `replay` **不接受调用方提供**：重放语义是宿主事实（引擎侧 `replay` 只认 `safe|unsafe`），caller 塞
 * `safe` 就等于让不可信的远端副作用免重放检查 ⇒ 一律不透传，缺省即引擎的 `unsafe`。
 * 非法项（非对象 / 无名 / 重名）跳过而不是抛：快照是**历史事实**，执行期不许因为一条脏声明弄死整个 run。
 * 空快照（`null` / `[]` / 非数组）⇒ 空数组（工具面为空，模型只能出正文）。
 */
export function sanitizeToolDeclarations(snapshot) {
  if (!Array.isArray(snapshot)) return [];
  const out = [];
  const seen = new Set();
  for (const item of snapshot) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (name === '' || seen.has(name)) continue;
    seen.add(name);
    const decl = { name, inputSchema: clipToolInputSchema(item.input_schema) };
    const description = clipToolDescription(item.description);
    if (description !== null) decl.description = description;
    out.push(decl);
  }
  return out;
}

// ── 进程内唤醒登记表（§6.3：结果端点提交后直接叫醒等待者）───────────────────────────
// key = `call_id`（对外凭据，也是结果端点手上唯一的把手）。Set 而非单值：同一 call 只有一个等待者，
// 但用 Set 让「注册/注销」与「遍历唤醒」互不踩踏（唤醒时等待者可能同时注销）。
const resultWaiters = new Map();

/** 结果端点（或取消/超时路径）在 **COMMIT 之后**调用：叫醒这个 call 的等待者。 */
export function notifyToolResultSettled(callId) {
  const set = resultWaiters.get(callId);
  if (!set || set.size === 0) return;
  for (const wake of [...set]) {
    try { wake(); } catch { /* 一个等待者炸了不能拖累其它等待者（真实判决下一轮读 DB） */ }
  }
}

/** 全量唤醒（run 终态/取消时用：不必逐条知道 call_id，等待者醒来后自读 DB 裁决）。 */
export function wakeAllToolResultWaiters() {
  for (const callId of [...resultWaiters.keys()]) notifyToolResultSettled(callId);
}

function addResultWaiter(callId, wake) {
  let set = resultWaiters.get(callId);
  if (!set) { set = new Set(); resultWaiters.set(callId, set); }
  set.add(wake);
  return () => {
    const s = resultWaiters.get(callId);
    if (!s) return;
    s.delete(wake);
    if (s.size === 0) resultWaiters.delete(callId);
  };
}

/** 当前在等的 call_id 列表（测试/内省用）。 */
export function pendingResultSettlerKeys() {
  return [...resultWaiters.keys()];
}

// ── 事务内写账（三个终态点共用：中继超时 / run 取消 / offboard 收敛）──────────────────

/**
 * `agent_tool_call` 事件 + `agent_api.tool_call` 审计（**必须在 pending 行同一事务**，§6.6）。
 * seq 由调用方用 `allocSeq` 发好后传入——**同一个号**也写进 `agent_tool_calls.seq`（§6.6 的同 seq 约定）。
 * @returns {Promise<{seq:number, ts:*, payload:object}>} 提交后推 SSE 用的三件
 */
export async function insertToolCallLedgerTx(client, { sessionId, runId, callId, toolName, args, seq, actorId = null }) {
  const payload = { call_id: callId, tool: toolName, args: args ?? null };
  const ins = await client.query(
    `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
     VALUES ($1, $2, $3, $4, 'agent_tool_call', $5, now())
     ON CONFLICT (run_id, client_event_id) DO NOTHING
     RETURNING ts`,
    [runId, sessionId, seq, `${callId}:call`, JSON.stringify(payload)],
  );
  // details 只放 id 与工具名（§6.4）：**args 正文绝不进审计**。
  await auth.audit(client, {
    actorId,
    action: ACTIONS.AGENT_API_TOOL_CALL,
    target: callId,
    details: { session_id: sessionId, run_id: runId, call_id: callId, tool: toolName },
  });
  return { seq, ts: ins.rows?.[0]?.ts ?? new Date().toISOString(), payload };
}

/**
 * 一条 `agent_tool_result` 事件 + `agent_api.tool_result` 审计（portal 自己裁决的终态：timeout / cancelled）。
 * 形状与结果端点写的那条**同尺**（payload 三键、client_event_id `${call_id}:result`）：同一个 call
 * 只能有一个终态赢家（CAS 保证），所以这个稳定键不会与 caller 写的那条相撞。
 */
export async function insertToolResultLedgerTx(client, { sessionId, runId, callId, status, ok, actorId = null, audit = true }) {
  const seq = await allocSeq(client, sessionId);
  const payload = { call_id: callId, status, ok };
  const ins = await client.query(
    `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
     VALUES ($1, $2, $3, $4, 'agent_tool_result', $5, now())
     ON CONFLICT (run_id, client_event_id) DO NOTHING
     RETURNING ts`,
    [runId, sessionId, seq, `${callId}:result`, JSON.stringify(payload)],
  );
  // 审计跟着**行变更**走（站内口径：业务事务内同事务记账）。取消路径的账已在
  // `markPendingCallsCancelledTx` 里记过（那里才是状态变更发生的地方）⇒ 这里 `audit:false` 不重记，
  // 否则一次取消会在 `audit_log` 里留两条同形同质的 `agent_api.tool_result`。
  if (audit) {
    await auth.audit(client, {
      actorId,
      action: ACTIONS.AGENT_API_TOOL_RESULT,
      target: callId,
      details: { session_id: sessionId, run_id: runId, call_id: callId, status, ok },
    });
  }
  return { seq, ts: ins.rows?.[0]?.ts ?? new Date().toISOString(), payload };
}

/**
 * 把该 run 的 pending 中继**一律** CAS 成 `cancelled`（§6.3 取消 / §6.6 崩溃恢复）。
 *
 * **不做 seq 分配**：调用方可以把它放进「只锁 runs、不碰 chat_sessions」的事务里（provisioner 的
 * offboard 事务 A 就是这个形状）；需要事件时再在**别的事务**里对返回的每一行调
 * `insertToolResultLedgerTx`。这样「锁 runs → 锁 chat_sessions」的顺序不会漂。
 * @returns {Promise<Array<{call_id:string, tool_name:string}>>} 被本调用真正取消的行
 */
export async function markPendingCallsCancelledTx(client, { sessionId, runId, detail = 'run terminated before the caller answered', actorId = null }) {
  const err = JSON.stringify({ name: 'ToolCancelled', message: detail, code: 'tool_cancelled', retryable: false });
  const upd = await client.query(
    `UPDATE agent_tool_calls
        SET status = 'cancelled', completed_at = now(), error = $3
      WHERE run_id = $1 AND session_id = $2 AND status = 'pending'
      RETURNING call_id, tool_name`,
    [runId, sessionId, err],
  );
  const rows = upd.rows ?? [];
  for (const row of rows) {
    await auth.audit(client, {
      actorId,
      action: ACTIONS.AGENT_API_TOOL_RESULT,
      target: row.call_id,
      details: { session_id: sessionId, run_id: runId, call_id: row.call_id, status: 'cancelled', ok: false },
    });
  }
  return rows;
}

// ── 中继（每执行器一个实例；状态只有「配置」，等待态住在模块级登记表里）───────────────
/**
 * @param {object} opts
 * @param {{query:Function,connect:Function}} opts.pool
 * @param {{warn?:Function}} [opts.log]
 * @param {number} [opts.toolTimeoutMs] 单调用等结果上限（默认 60_000，§6.3）
 * @param {number} [opts.pollMs] 兜底轮询间隔（默认 500ms）
 * @param {(sessionId:string, events:Array)=>void} [opts.notify] SSE 推送（默认 `notifySessionEvents`）
 * @param {object} [opts.timers] setTimeout/clearTimeout 注入（测试用假时钟）
 */
export function createToolRelay(opts = {}) {
  const pool = opts.pool;
  const log = opts.log ?? console;
  const notify = typeof opts.notify === 'function' ? opts.notify : notifySessionEvents;
  const timers = opts.timers ?? { setTimeout: (...a) => setTimeout(...a), clearTimeout: (...a) => clearTimeout(...a) };
  const timeoutMs = Number.isFinite(opts.toolTimeoutMs) && opts.toolTimeoutMs > 0 ? Number(opts.toolTimeoutMs) : DEFAULT_TOOL_TIMEOUT_MS;
  const pollMs = Number.isFinite(opts.pollMs) && opts.pollMs > 0 ? Number(opts.pollMs) : DEFAULT_RESULT_POLL_MS;

  function pushNotify(sessionId, event) {
    // 推送 best-effort（口径同结果端点）：持久事件已落库，推不动由重连补发兜。
    try { notify(sessionId, [event]); } catch { /* 在线连接断开等 */ }
  }

  /**
   * ① 落账：先锁 run 行判活跃态 → pending 行 + 同 seq 事件 + 审计（一事务），COMMIT 后推 SSE。
   * @returns {Promise<{callId:string|null, seq:number|null, outcome:object|null}>}
   *   run 不在 `queued`/`running` ⇒ `{callId:null, outcome:结构化工具错误}`（什么都不写，不用去等）。
   */
  async function beginCall({ sessionId, runId, toolName, args, actorId = null }) {
    const callId = newId('atc');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // **先锁 run 行**（与 `finalizeTerminal` / `terminateActiveRuns` 同锁序：runs → … → chat_sessions）。
      // 这一步把「插 pending」与「终态化 + 扫 pending」在数据库里做成二选一：
      //   · 我们先到 ⇒ 提交后终态事务拿不到 runs 锁时会等我们，随后它的 `pending → cancelled` 一定扫到这一行；
      //   · 它先到 ⇒ 我们拿到锁时看见的已是终态 ⇒ 不插行、不写事件/审计（直接拒）。
      // 不锁就会漏：fire-and-forget 的中继可能在 run_end 之后才提交 pending ⇒ 行永久 pending、
      // SSE 每次重连都补发一条死调用、迟到结果还能被接走。
      const runRow = await client.query(`SELECT status FROM runs WHERE id = $1 FOR UPDATE`, [runId]);
      const runStatus = runRow.rows?.[0]?.status ?? null;
      if (!ACTIVE_RUN_STATUSES.has(runStatus)) {
        await client.query('COMMIT');
        return { callId: null, seq: null, outcome: refusedOutcome(runStatus) };
      }
      const seq = await allocSeq(client, sessionId);
      await client.query(
        `INSERT INTO agent_tool_calls (id, call_id, session_id, run_id, seq, tool_name, args, status, created_at)
         VALUES ($1, $1, $2, $3, $4, $5, $6, 'pending', now())`,
        [callId, sessionId, runId, seq, toolName, JSON.stringify(args ?? null)],
      );
      const ledger = await insertToolCallLedgerTx(client, { sessionId, runId, callId, toolName, args, seq, actorId });
      await client.query('COMMIT');
      pushNotify(sessionId, { seq: ledger.seq, ts: ledger.ts, run_id: runId, type: 'agent_tool_call', payload: ledger.payload });
      return { callId, seq, outcome: null };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release?.();
    }
  }

  async function readCallRow(callId) {
    const res = await pool.query(
      `SELECT call_id, run_id, session_id, status, result, error FROM agent_tool_calls WHERE call_id = $1`,
      [callId],
    );
    return res.rows?.[0] ?? null;
  }

  /** ② 超时：CAS pending→timeout；赢了就补事件+审计，输了说明 caller 抢先答了 ⇒ 用真结果。 */
  async function resolveTimeout({ sessionId, runId, callId }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const upd = await client.query(
        `UPDATE agent_tool_calls
            SET status = 'timeout', completed_at = now(), error = $3
          WHERE call_id = $1 AND session_id = $2 AND status = 'pending'
          RETURNING run_id`,
        [callId, sessionId, JSON.stringify({ name: 'ToolTimeout', message: 'tool timed out', code: 'tool_timeout', retryable: false })],
      );
      if (upd.rows?.[0]) {
        const ledger = await insertToolResultLedgerTx(client, { sessionId, runId, callId, status: 'timeout', ok: false });
        await client.query('COMMIT');
        pushNotify(sessionId, { seq: ledger.seq, ts: ledger.ts, run_id: runId, type: 'agent_tool_result', payload: ledger.payload });
        notifyToolResultSettled(callId);
        return toolErrorResult('tool timed out', 'tool_timeout');
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release?.();
    }
    const row = await readCallRow(callId); // 输给了结果端点：拿真实终态回给模型（别把已答的调用报成超时）
    return row ? outcomeFromRow(row) : toolErrorResult('tool call not found', 'tool_call_not_found');
  }

  /** ③ abort：只 CAS 这一个 call（Worker 侧 abort 只说明这一次调用不要了，run 上别的调用各有归宿）。 */
  async function resolveAbort({ sessionId, runId, callId }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const upd = await client.query(
        `UPDATE agent_tool_calls
            SET status = 'cancelled', completed_at = now(), error = $3
          WHERE call_id = $1 AND session_id = $2 AND status = 'pending'
          RETURNING run_id`,
        [callId, sessionId, JSON.stringify({ name: 'ToolAborted', message: 'tool call aborted', code: 'tool_cancelled', retryable: false })],
      );
      if (upd.rows?.[0]) {
        const ledger = await insertToolResultLedgerTx(client, { sessionId, runId, callId, status: 'cancelled', ok: false });
        await client.query('COMMIT');
        pushNotify(sessionId, { seq: ledger.seq, ts: ledger.ts, run_id: runId, type: 'agent_tool_result', payload: ledger.payload });
      } else {
        await client.query('COMMIT');
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release?.();
    }
    return toolErrorResult('tool call aborted', 'tool_cancelled');
  }

  /**
   * ④ 等结果：唤醒/轮询/超时三路竞走，**每轮都重读 DB**（DB 是真相，唤醒只是加速器）。
   * @returns {Promise<{ok:boolean, content?:any, error?:object, status:string}>}
   */
  async function waitForResult({ sessionId, runId, callId, signal }) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (signal?.aborted) return await resolveAbort({ sessionId, runId, callId });
      const row = await readCallRow(callId);
      if (!row) return toolErrorResult('tool call not found', 'tool_call_not_found');
      if (row.status !== 'pending') return outcomeFromRow(row);
      const remain = deadline - Date.now();
      if (remain <= 0) return await resolveTimeout({ sessionId, runId, callId });
      // `sleepUntilWake` 自管唤醒登记/定时器/abort 监听（进出都不留尾巴），所以这里不必再注销什么。
      await sleepUntilWake({ callId, ms: Math.min(pollMs, remain), signal });
    }
  }

  function sleepUntilWake({ callId, ms, signal }) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        timers.clearTimeout(timer);
        removeWaiter?.();
        if (signal) signal.removeEventListener?.('abort', onAbort);
        resolve();
      };
      const wake = () => finish();
      const onAbort = () => finish();
      const removeWaiter = addResultWaiter(callId, wake);
      // **不 unref**：等结果本身就是要紧事（unref 后「只剩这个定时器」的进程会直接退出，等待永远输）。
      // 悬挂风险由上层的有界超时（deadline）与 finally 里的 clearTimeout/removeEventListener 负责，不靠 unref。
      const timer = timers.setTimeout(finish, ms);
      if (signal) {
        if (signal.aborted) return finish();
        signal.addEventListener?.('abort', onAbort, { once: true });
      }
    });
  }

  /**
   * 一次 caller 工具调用的完整中继：落账 → 等结果。返回值直接交给 Worker 的 `tool_result` 消息。
   * @returns {Promise<{ok:boolean, content?:any, error?:object, status:string}>}
   */
  async function relayCall({ sessionId, runId, actorId = null, name, args, signal }) {
    const begun = await beginCall({ sessionId, runId, toolName: name, args, actorId });
    // run 已不在活跃态 ⇒ beginCall 一律不写，直接拿它的结构化结果（不去等一个不存在的行）。
    if (begun.outcome) return begun.outcome;
    return await waitForResult({ sessionId, runId, callId: begun.callId, signal });
  }

  /**
   * run 终态/取消：把该 run 的 pending 中继收敛成 cancelled（一事务写行+事件+审计），并叫醒等待者。
   * @returns {Promise<number>} 取消条数
   */
  async function cancelPending({ sessionId, runId, actorId = null, detail }) {
    const client = await pool.connect();
    let cancelled = [];
    const events = [];
    try {
      await client.query('BEGIN');
      cancelled = await markPendingCallsCancelledTx(client, { sessionId, runId, detail, actorId });
      for (const row of cancelled) {
        // `audit:false`：取消的账已由 `markPendingCallsCancelledTx` 在同一事务记过，这里只补事件。
        const ledger = await insertToolResultLedgerTx(client, { sessionId, runId, callId: row.call_id, status: 'cancelled', ok: false, actorId, audit: false });
        events.push({ seq: ledger.seq, ts: ledger.ts, run_id: runId, type: 'agent_tool_result', payload: ledger.payload });
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      log.warn?.(`[agent-tools] cancel pending tool calls failed (run ${runId}): ${err?.message ?? err}`);
      return 0;
    } finally {
      client.release?.();
    }
    for (const ev of events) pushNotify(sessionId, ev);
    for (const row of cancelled) notifyToolResultSettled(row.call_id);
    return cancelled.length;
  }

  return { relayCall, cancelPending, beginCall, waitForResult, timeoutMs, pollMs };
}

/** 失败结果的 `status`：跟 `agent_tool_calls.status` 同一套词表（timeout | cancelled | error，§5.7）。 */
export function statusForToolError(code) {
  if (code === 'tool_timeout') return 'timeout';
  if (code === 'tool_cancelled') return 'cancelled';
  return 'error';
}

/** 引擎侧的「工具错误结果」：`{content, success:false}` 是规范形状（`is_error` 由引擎推导），run 继续。**任何**失败结果都带 `status`（Worker/文档都按它判成因，不留 `undefined`）。 */
function toolErrorResult(message, code, status = statusForToolError(code)) {
  return {
    ok: false,
    error: { name: code === 'tool_cancelled' ? 'ToolCancelled' : 'ToolError', message, code, retryable: code === 'tool_timeout' },
    status,
  };
}

// 只有这两种状态可以插 pending（`cancelling` 不算：abort 已发出，再插一行只是多一个要收的尾）。
const ACTIVE_RUN_STATUSES = new Set(['queued', 'running']);

/**
 * run 不在活跃态时 `beginCall` 的拒收结果（不插行、不写事件/审计）。
 * `status`：cancelling → `cancelled`；已终态/run 不在 → `error`（按上面的词表：既不是超时也不是本次被取消）。
 */
function refusedOutcome(runStatus) {
  if (runStatus === 'cancelling') return toolErrorResult('run is being cancelled', 'tool_cancelled');
  return toolErrorResult(`run is no longer active (status: ${runStatus ?? 'not found'})`, 'tool_run_finished');
}

/** DB 行 → 回给 Worker 的结果（`result`/`error` 已被结果端点按 §6.4 裁到 20KiB，这里不再裁）。 */
function outcomeFromRow(row) {
  if (row.status === 'done') return { ok: true, content: row.result ?? null, status: row.status };
  if (row.status === 'error') return { ok: false, error: row.error ?? { name: 'ToolError', message: 'caller tool reported an error', code: 'tool_error', retryable: false }, status: row.status };
  if (row.status === 'timeout') return { ok: false, error: row.error ?? { name: 'ToolTimeout', message: 'tool timed out', code: 'tool_timeout', retryable: false }, status: row.status };
  return { ok: false, error: row.error ?? { name: 'ToolCancelled', message: 'tool call cancelled', code: 'tool_cancelled', retryable: false }, status: row.status };
}
