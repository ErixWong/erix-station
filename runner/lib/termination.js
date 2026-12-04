// issue #212：run 失败/中止终态信封构造（worker catch 专用；纯函数，可单测 runner/test/termination.test.js）。
//
// 背景：erix-agent 0.18.0 的失败/中止走 `fail()` **抛异常**，并把完整 termination 挂在上抛的错误上
//   （`erix-agent/src/loop/orchestrator.js:950-1008` 定 reason + 挂落盘细节，
//     `erix-agent/src/loop/termination.js:74-91` `annotateTermination` 把对象塞进 `error.termination`）。
//   于是：
//     * `reason` 可能是 `persistence_failed`（**transcript 账本 / run-state 写失败**；run snapshot 已于
//       2026-11-17 随 #640 退役、不再是它的成因），**不是** `failed`；
//     * 该 reason 还额外携带 `operation` / `phase` / `sideEffect`（哪一步没写、副作用是否可能已发生）。
//   station 此前在 worker 里把它拍平成 `{reason:'failed'}`，前端既看不见「快照没落盘」也看不见 phase，
//   崩溃恢复可能重复副作用这一最重的语义被降级成一条普通失败。
//
// retryable 判据同样与上游对齐（此前是手写半截清单：只有 `checkpoint_failed` 与 `rate_limited`）：
//   上游 `erix-agent/src/providers/errors.js:1` `RETRYABLE_CODES` = `timeout` / `rate_limited` /
//   `server` / `disconnect`，再加 `checkpoint_failed`（`src/loop/run-snapshot-executor.js` 抛的
//   KitError，已对外文档化为可重试，见 docs/api/portal.md §6.2/§6.4）。
//
// ⚠ **`checkpoint_failed` 自 erix-agent 0.33.0（上游 #838 S2，本站 #530）已不再产出**：run snapshot
//   退役 ⇒ 抛它的 `checkpoint_before_tool` / `checkpoint_after_tool` 两个 phase 一起退役（0.33.0
//   `src/loop/termination.js` 的注释已自己写明「`checkpoint_failed` 已退役」；本站 261115 现查两份
//   `npm pack` 解包的 diff 确认）。但下面集合里那一项**故意保留**，不是没打扫干净：
//   旧档案（0.33 之前写的 run）的 `runs.error_code` / `termination.errorCode` 里已经写着这个码，
//   而重试判定是**读旧账时做的** ⇒ 摘掉它会把历史上本该重试的失败run 改判成不可重试（语义变更，
//   不是卫生问题）。⇒ **值域不动**，本单只改这段注释；前端 `RUN_RETRYABLE_ERROR_CODES` 同步不动
//   （`portal/test/termination-contract.test.js` 钉两边逐项一致，改一处必改另一处）。
//   旧 transcript 行被归档之后可以再评删除（与 #303 同一条触发条件），本单不动。
//
// ⚠️ 单一真相：可重试码集的权威常量在前端 `portal/frontend/src/lib/terminationReasons.ts`
//   （`RUN_RETRYABLE_ERROR_CODES`，理由见该文件头注）。本文件是它的**运行时镜像**——FDE 镜像只
//   `COPY runner/*`（runner/Dockerfile），运行时拿不到前端文件，所以必须自带一份；两者的逐项一致
//   由 `portal/test/termination-contract.test.js` 钉死（改一处必改另一处，否则根 npm test 挂）。
//   `termination.reason` 全集则不在本文件重复：runner 只做透传，不校验取值（§5.3 向后兼容）。
//
// ⚠ 0.19.0 起 `termination.errorCode` / 本文件 `error.code` 的**值域新增三值**（上游 #179，见
//   host-upgrade-guide-0.19.0 §3）：`invalid_request`（400/422）、`not_found`（404）、`conflict`（409）。
//   它们以前一律是 `unknown`，所以「第一次看见 conflict」不是新 bug，也不需要往下面集合里加：
//   三个新码上游都给 `retryable: false`，我们的集合也不加它们（逐条钉住见
//   `portal/test/engine-error-code-contract.test.js`）。`error.code` 的值域由**引擎定义**，
//   runner 不枚举、不校验（additive 口径同 §5.3）；`unknown` 那一支只是变窄，**没消失**。

/** 上游判定「可重试」的 run 级错误码（与前端 RUN_RETRYABLE_ERROR_CODES 逐项一致）。 */
export const RETRYABLE_ERROR_CODES = new Set([
  'timeout',
  'rate_limited',
  'server',
  'disconnect',
  'checkpoint_failed',
]);

/** 错误码是否属上游可重试码集（`err.retryable` 显式为 true 时另算，见 buildFailureEnvelope）。 */
export function isRetryableErrorCode(code) {
  return typeof code === 'string' && RETRYABLE_ERROR_CODES.has(code);
}

/**
 * 取引擎挂在错误上的 termination（优先），没有才回退拍平口径。
 * 透传时保留全部上游键（reason/detail/operation/phase/sideEffect 及未来 additive 新增键）。
 *
 * @param {{ termination?: unknown, aborted?: boolean }} input
 * @returns {Record<string, unknown>}
 */
/**
 * #370：`steered` = 本次 abort 是**转向**（用户在轮边界装填了「用这句话继续」），不是按了停止。
 * 只补 `detail`、**绝不改 reason**（reason 值域由引擎定义，§5.3 红线），也**不覆盖**引擎已给的 detail。
 * 前端据此把终态行刷成中性并抑制「重试上一条」（用户已经转向了，重试是倒退）；portal 的出队判定
 * 则不看这里——它看 `queued_inputs.interrupted_run_id`（DB 是真相）。
 *
 * issue #802：`noLlmBinding` = 该 FDE **没有 active LLM binding**（心跳下行的 `models` 为 `null`）。
 * 同一口径：**只补 `detail: 'no_llm_binding'`、绝不改 reason、也不覆盖引擎已给的 detail**。
 * 存在的理由：没有 binding 时 endpoint / apiKey 仍取占位 config（`runner/worker.js` 的装配），run
 * 照跑照炸，用户看到的 `error.message` 是**上游裸 404 的响应体**（`404 page not found`），既不说
 * 「没配模型」也不指到该看的那一格 ⇒ 这一个 detail 是它唯一的可 grep 锚点（另一处是 worker 的
 * `no_llm_binding:` 告警）。**只补可诊断性，不改行为**：不升格成建 run 时的硬 409（issue 明写那条
 * 是产品判据，不在本单）。
 * ⚠ 与 `steered` 同时成立时 **`steered` 优先**（下面那条 return 先命中就短路）：steered 描述的是
 * 「这次 run 为什么被中止」（用户主动转向，前端要刷中性并抑制重试），比「这个账号没配模型」更贴近
 * 用户此刻的意图；而「没配模型」在 worker 日志里仍然有一条 warn 记账，不会因此丢失。
 *
 * @param {{ termination?: unknown, aborted?: boolean, steered?: boolean, noLlmBinding?: boolean }} input
 */
export function buildRunTermination({ termination, aborted = false, steered = false, noLlmBinding = false } = {}) {
  const reason = typeof termination?.reason === 'string' && termination.reason.length > 0
    ? termination.reason
    : null;
  // 引擎没给（非 runToolLoop 抛出的错误、或旧版本引擎）→ 回退历史口径。
  if (reason === null) return { reason: aborted ? 'aborted' : 'failed' };
  // 竞态兜底：引擎的 fail() 用自己的 signal 快照定 reason，若它在 abort 落地前就判成兜底值
  // `failed`，而 worker 自己的 signal 已 aborted，仍以「用户主动停止」呈现——agentd 据此把
  // run 收敛为 finished（runner/agentd.js:929），与本次改动前的行为一致（「停止」不会变红成失败）。
  // 只覆盖兜底值 `failed`：引擎给出的其它 reason（含 persistence_failed）一律以引擎为准。
  if (aborted && reason === 'failed') return { ...termination, reason: 'aborted' };
  const out = /** @type {Record<string, unknown>} */ (termination);
  if (steered && out.reason === 'aborted' && out.detail == null) return { ...out, detail: 'steered' };
  // issue #802：位置在 steered **之后** ⇒ 两者同时成立时 steered 赢（理由见上面的函数注：steered 描述
  // 「为什么被中止」，更贴近用户意图）。`out.detail == null` 与 steered 同口径：引擎的 detail 是一手
  // 信息，宿主一行都不许覆盖。**不动 reason**（§5.3 值域红线）。
  if (noLlmBinding && out.detail == null) return { ...out, detail: 'no_llm_binding' };
  return out;
}

/**
 * issue #1074（工单 261204-04 / S3b）：失败信封的**根因面**（additive，只在探到时给键）。
 *
 * 引擎的折叠摘要器失败是**两层码**（`erix-agent/src/compact/fold-llm.js` 的 `summarizerFailure()`：
 * 先 `new KitError("summarizer_failed", …)` 作**包装层**，再 `Object.assign(failure, { errorCode:
 * terminationErrorCodeForError(error), details: { kind, droppedMessages?, droppedRounds?, attempts?,
 * budgetExhausted? } })` 挂**根因层**）。异常一路上抛到 worker 的 catch，于是两层挂在
 * **同一个错误对象**上：
 *   · `termination.errorCode` 与这里 `error.code` = **包装码**（如 `summarizer_failed`）；
 *   · `error.rootErrorCode` = **根因码**（如 `summarizer_timeout`）。
 * ⚠ 两个码**同名不同层**，所以新键另起名：**不改 `termination.errorCode`**——宿主（portal）已按它
 * 分流，改名 = breaking。
 *
 * 背景（上游 issue #1074）：这两个键缺席时，宿主只能去解析 `message` 文案里的毫秒才能知道「是
 * 超时」，根因进不了结构化面。
 *
 * 口径（与 `final_text_fallback` 同）：探不到就**不写这个键**——不发明 `'unknown'`、不写 `undefined`，
 * 「引擎没给」和「给了个空值」都表现为键缺席，宿主一句 `'rootErrorCode' in error` 就能判。
 *
 * @param {any} err worker catch 到的错误（引擎错误 / 非引擎错误 / undefined 都要能吞）
 * @returns {{ rootErrorCode?: string, details?: object }} 直接展开进 `error` 子对象
 */
function rootCauseFieldsForError(err) {
  const rootErrorCode = err?.errorCode;
  const details = err?.details;
  return {
    ...(typeof rootErrorCode === 'string' && rootErrorCode.trim() !== '' ? { rootErrorCode } : {}),
    // 原样透传（**同一引用**，不拷贝、不挑字段）：`details.kind` 的取值是引擎四类原值，本层不解释语义。
    ...(typeof details === 'object' && details !== null && !Array.isArray(details) ? { details } : {}),
  };
}

/**
 * 构造 `run_finished`（IPC）的失败终态片段：`termination` + `error` + `usage` + `rounds`。
 * `noLlmBinding`（issue #802）原样透传给 buildRunTermination（只补 detail，见那里的口径）。
 * issue #1074：`error` 子对象**新增两个 additive 键** `rootErrorCode` / `details`（见上面的
 * `rootCauseFieldsForError`）；既有键（`code` / `message` / `retryable`）的语义与形状一字未改。
 * @param {{ err: any, aborted?: boolean, steered?: boolean, noLlmBinding?: boolean }} input
 * @returns {{ termination: Record<string, unknown>, error: { code: string, message: string, retryable: boolean, rootErrorCode?: string, details?: object }, usage: Record<string, unknown>, rounds: number }}
 */
export function buildFailureEnvelope({ err, aborted = false, steered = false, noLlmBinding = false } = {}) {
  const code = aborted ? 'aborted' : (err?.code ?? 'failed');
  return {
    termination: buildRunTermination({ termination: err?.termination, aborted, steered, noLlmBinding }),
    error: {
      code,
      message: String(err?.message ?? err),
      // 上游显式标记优先，其余按码表判（issue #212：此前只认 checkpoint_failed / rate_limited）。
      retryable: err?.retryable === true || isRetryableErrorCode(code),
      // issue #1074：根因面。`rootErrorCode` = 根因码、`details` = 结构化细节，两者都**只在探到时给键**。
      // 与 `code` 的区别见 `rootCauseFieldsForError`：同名不同层，**`termination.errorCode` 一字不改**。
      ...rootCauseFieldsForError(err),
    },
    // erix-agent #180（0.18.0 兑现）：`fail()` 上抛的错误除了 `termination`，还挂与
    // `makeResult` **同一对象口径**的 `usage`/`rounds`/`finalText`
    //   （`erix-agent/src/loop/termination.js:74-91` annotateTermination，
    //     `src/loop/orchestrator.js:950-1008` fail() 尾端 :995-1000 传入 `readLoopPayload()`，
    //     `src/loop/orchestrator.js:1513/1527/1733` usage 累加器与读取器）。
    // usage 形状因此与正常路径的 `result.usage` 同形（`{input_tokens, output_tokens,
    // 可选 cacheRead/cacheWrite}`，`orchestrator.js:514` typedef），故**原样透传**不挑字段。
    // 引擎没挂（旧版引擎 / runToolLoop 之前抛错 / 非引擎错误）→ 回退零值，绝不抛错。
    usage: err?.usage ?? { input_tokens: 0, output_tokens: 0 },
    rounds: err?.rounds ?? 0,
  };
}

/**
 * issue #442（erix-agent **0.30.0** / 上游 #476）：`result.finalTextFallback === true` ⇒ 终稿正文是
 * **引擎兜底文案**（`FORCED_FINAL_FALLBACK_TEXT`，`src/loop/termination.js:832`），不是模型输出。
 *
 * 判据（引擎侧只有一处）：`termination.js` 的 `forcedFinalFallbackApplies()` —— `termination.forcedFinal
 * === true` **且** 终稿正文 trim 后为空。满足时引擎把 `result.finalText` 换成那句固定文案，并在
 * **result 上**（不是 termination 上）置 `finalTextFallback: true`。
 *
 * 三条口径（工单 §M4.1）：
 *   ① **只在 `=== true` 时给这个键**（缺席 = 不是兜底）。绝不写 `false`：那会让「旧 runner / 旧引擎
 *      没有这个字段」与「明确不是兜底」两件事在 DTO 上分不开。
 *   ② 命名跟既有 `final_text` 走 snake_case（IPC / U2 载荷都是这个风格）。
 *   ③ 它**不改终态**：兜底是引擎在 `makeResult` 里做的，`verification` 不会因此变好，`reason` 也不变。
 *
 * @param {{ finalTextFallback?: unknown }|null|undefined} result `runToolLoop` 的返回值
 * @returns {{ final_text_fallback: true }|{}} 直接展开进 IPC 信封的对象
 */
export function finalTextFallbackField(result) {
  return result?.finalTextFallback === true ? { final_text_fallback: true } : {};
}
