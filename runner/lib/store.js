// station TranscriptStore adapter（IPC 版，runner-integration §9；0.14.0 仅要求 appendRound/load）。
// worker 每 run 一个实例；transport 可注入（生产 = IPC store_request → agentd → portal internal 端点；
// 测试 = 内存 IPC peer 桩）。契约锚点：erix-agent test/contract/transcript-store.js（transcriptStoreContract）。
//
// issue #81 P2（docs/design/conversation-state.md §4.1）：store key 切 session 维度——引擎传来的
// 方法参数 r（=runToolLoop 的 runId 选项）就是 transcript key（sessionId），原样转发新 session
// 端点；makeStore 的第一参只是缺省 key，契约/测试可直接用任意 key 调用各方法（多 key 隔离）。
//
// ⚠️ run 状态与终态记录分离：
//   - 'running'：runs 表生命周期信号（U2 /runs/:id/state）——按 **真 runId**（worker IPC 下行），
//     transcript key（sessionId）绝不进 U2。runId 缺省（旧调用/契约测试）→ 回退引擎传入的 key。
//   - run-state 快照与状态通道（`markRunState` / `saveRunState` / `loadRunState` /
//     `loadRunStateStatus`）已随 **issue #1347 切片 B** 整条退役（erix-agent 0.42 起引擎不再调这四方法，
//     上游 #1261 阶段 2-d 把它们从契约面移出）：本 adapter 的同名方法、agentd 的四条转发、portal 的
//     `/transcript/:key/runstate*` 与 `/runs/:runId/runstate*` 端点、以及 `chat_sessions.engine_run_state`
//     / `engine_run_state_status` 两列（迁移 `0077` DROP）一并删——恢复只靠账本（轮记录 + 恢复行）。
//
// 方法 → IPC method → internal 端点（§9.1 映射表）：
//   appendRound          → PUT /transcript/:key/rounds/:round        （session，P2 新增）
//   load                 → GET /transcript/:key                      （session，P2 新增；agentd 分页拉齐全量后**本层折叠**）
//   loadRawRows          → GET /transcript/:key                      （session，#501；**与 load 同一支** agentd 分页读，不折叠）
//   recall               → GET /runs/:id/transcript/recall          （U7 legacy，保持 run 作用域不动）
//   markRunState / saveRunState / loadRunState / loadRunStateStatus → **已退役**（#1347 切片 B：
//                          原 PUT/GET /transcript/:key/runstate[/status] 与 PUT /runs/:id/state 的
//                          引擎侧调用者一并消失；U2 /runs/:id/state 由 agentd 自己发，不经本 adapter）
//   appendRecoveryRow    → PUT /transcript/:key/recovery-rows         （session，issue #500；true/false）
//   listRecoveryRows     → GET /transcript/:key/recovery-rows          （session，#500；返回**数组**）
//   clearRecoveryRows    → DELETE /transcript/:key/recovery-rows       （session，#500；true/false 原样透出）
//   appendMessage        → PUT /transcript/:key/messages              （session，#1347 切片 A；`{inserted}` → boolean）
//   loadMessages         → GET /transcript/:key/messages               （session，#1347；返回**数组**）
//   appendEvent          → PUT /transcript/:key/events                （session，#1347；`{inserted}` → boolean）
//   loadEvents           → GET /transcript/:key/events                 （session，#1347；返回**数组**）
//   appendFold           → PUT /transcript/:key/folds                 （session，#1347 切片 C；**落账整行**（含分配 seq），非布尔）
//   loadFolds            → GET /transcript/:key/folds                  （session，#1347 切片 C；`{rows}` 按 seq 升序）
//   （旧 run 作用域 U5–U9 端点保留不动，供旧 runner/旧 agentd 兼容——本 adapter 自 P2 起只走 session 端点；
//   旧 run 作用域的 /runstate 两条已随 #1347 切片 B 与 session 侧同批退役，落到统一 404。
//   恢复行**没有** run 作用域旧端点可回退：那张新表只有一个键列，agentd 侧 sessionKey 缺失就是抛错。）
//
// ⚠ **run snapshot 已整条退役（issue #640）**：erix-agent 0.33.0（上游 #838 S2，本站 #530）起引擎不再调
//   `saveRunSnapshot` / `loadLatestRunSnapshot`，本 adapter 的同名方法、agentd 的四条转发、portal 的四个
//   `/checkpoint*` 端点与快照表（迁移 `0041` DROP）一并删——恢复只靠账本（轮记录 + 恢复行）。
//   **不在删列**、故意留下的同名物：错误码 `checkpoint_failed`（理由见 `lib/termination.js` 头注）、
//   `persistence_error.phase` 的 `checkpoint_before_tool` / `checkpoint_after_tool`（旧档案读侧）、
//   事件流里的 `checkpoint` 事件类型、run-state 里恒为 0 的 `deterministic.errors.checkpoint`。
import { foldLedgerRecords } from './transcript-fold.js';
// issue #261231-09（erix-agent 0.44 方案 C）：与 portal 侧 `transcript-store.js#load()` 同口径的
// 未物化输入待办**尾部投影**（IPC 行形状与 portal 侧同构：event `{kind,payload:{extId,message}}`、
// message `{extId}`），供引擎/宿主从 runner 这侧 `load()` 也看见「还有一句在等」。
import { projectPendingInputs, collectMaterializedExtIds, isInputPendingEvent } from 'erix-agent';

const RETRY_DELAYS = [1000, 2000, 5000];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * @param {string} key transcript key（缺省；生产 = sessionId）
 * @param {{request:(method:string, args:object)=>Promise<any>, runId?:string}} options
 *   request：IPC transport（生产侧接 ipcRequest）；runId：真 runId（U2 'running' 上报用，缺省回退 key）
 */
// ── issue #500：恢复行布尔判据的读法（模块级，`makeStore` 之外）──
/**
 * 从 `{added}` / `{cleared}` 应答里取那个布尔。**只对「完全没有应答」fail-closed**：
 * `null` / 非对象 ⇒ 抛（传输层没给出可判定的答案；把它说成 `false` 就是替 portal 编一句
 * 「本来就没有」，而那正是 #500 要防的「把唯一的执行证据说成没有证据」）。
 * 应答是对象但缺这个布尔 ⇒ 读成 `false`：本站 portal 端点恒发 `{added}` / `{cleared}`，
 * 真缺字段说明对端是老版本，此时偏保守的解释是「没写成 / 没删动」——**不会**把
 * 「可能没落账」说成「已落账」。
 * ⚠ 本族唯一被契约点名的 fail-closed 判据在**读**面（`listRecoveryRows` 的「非数组 ⇒ 抛」，
 *   见下面那个方法），它比这里严格，是故意的（引擎要的是 `recovery_rows_unreadable`，不是空账本）。
 */
function readFlag(res, field, method, key) {
  if (res === null || typeof res !== 'object') {
    throw new Error(`malformed ${method} response for ${String(key)}`
      + ` (expected object with {${field}:boolean}, got ${res === null ? 'null' : typeof res})`);
  }
  return res[field] === true;
}

/**
 * `appendMessage` / `appendEvent` 的布尔读法（评审 #1350 finding 6）：应答里那个 `inserted`
 * **必须是显式 boolean**，否则当场报 malformed。
 *
 * 为什么不能共用 `readFlag`：它对「应答是对象但缺那个布尔」读成 `false`——对恢复行那是保守方向
 * （「没写成 / 没删动」），而对这两条**账本写**恰好相反：`false` 在契约里是**已经确认的幂等重复**
 * ⇒ 「portal 少回一个字段」会被误读成「对端说这行早就在了」⇒ 引擎以为落账成功而盘上其实没行。
 * ⇒ 与 `listRecoveryRows` 的「非数组 ⇒ 抛」同一纪律（畸形的写应答不许被翻译成任何一种合法结局）。
 */
function readRequiredFlag(res, field, method, key) {
  if (res === null || typeof res !== 'object') {
    throw new Error(`malformed ${method} response for ${String(key)}`
      + ` (expected object with {${field}:boolean}, got ${res === null ? 'null' : typeof res})`);
  }
  if (typeof res[field] !== 'boolean') {
    throw new Error(`malformed ${method} response for ${String(key)}`
      + ` (expected object with {${field}:boolean}, got {${field}:`
      + `${res[field] === null ? 'null' : typeof res[field]}})`);
  }
  return res[field];
}


export function makeStore(key, { request, runId }) {
  async function requestWithRetry(method, args) {
    let lastErr;
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
      try {
        return await request(method, args);
      } catch (err) {
        lastErr = err;
        // 只有 transport 明确标了可重试才重试（409 一族的 lease_lost / run_terminal 在 agentd
        // 侧已被标成不可重试；旧 `checkpoint_stale` 的同款特判随 snapshot 一起退役，issue #640）。
        const retryable = err?.retryable === true;
        if (!retryable || attempt >= RETRY_DELAYS.length) throw err;
        const delay = RETRY_DELAYS[attempt] * (0.8 + Math.random() * 0.4);
        await sleep(delay);
      }
    }
    throw lastErr;
  }

  return {
    async appendRound(r, record) {
      await requestWithRetry('appendRound', { runId: r, record });
    },
    async load(r) {
      const res = await requestWithRetry('load', { runId: r });
      const records = Array.isArray(res?.records) ? res.records : [];
      // issue #351：上游 0.23.0 的读侧折叠属于 **store 的职责**，不是引擎的职责。
      // `host-consumer-contract.md:2405-2409`：`foldMessageRows` 由 file/memory 两个内置 store 的
      // `load()` 调用，折回轮行才是「host-visible shape of load()」；`:2442`：宿主读账本必须经
      // `load()`。引擎 resume 只调 `foldLedgerMessages`（只把 `partOf` 分片接回原消息），**不做载体
      // 折叠**；`resume-manager.js:239-241` 的 `seq` 播种注释也写明它面向的是「折叠过的输出」。
      // 本站过去直通 portal 原始行 ⇒ 引擎拿到的序列里 `tool_use` 与它的 `tool_result` 之间可以夹一条
      // `:input:` 文本（真标本 index 56），链式 `partOf` 也能把聚合结果劈成两条（index 81）
      // ⇒ 会话永久 `invalid_messages`。
      // 折在全量拉齐之后（agentd `case 'load'` 已把游标翻页聚合成一个数组）；无消息行的账本（≤ 0.22）
      // 由 `foldLedgerRecords` 原样返回**入参本身**，一个字节不改。
      const folded = foldLedgerRecords(records);
      // issue #261231-09（erix-agent 0.44 方案 C）：未物化输入待办尾部投影，与 portal 侧 `load()` 同一把尺。
      // 零待办（events 无 input-pending）⇒ 逐字返回 `folded`（既有 golden / 旧账本零回归）；有待办才多取
      // 一次 messages 算已物化集。取 events/messages 经既有 IPC（与 loadEvents/loadMessages 同一支）。
      // 引擎读口（resume）自己剥 `pending:true`；任何取数异常都退回未投影，绝不因投影而拖垮 `load()`。
      try {
        const evRes = await requestWithRetry('loadEvents', { runId: r });
        const eventRows = Array.isArray(evRes?.rows) ? evRes.rows : [];
        if (!eventRows.some(isInputPendingEvent)) return folded;
        const msgRes = await requestWithRetry('loadMessages', { runId: r });
        const messageRows = Array.isArray(msgRes?.rows) ? msgRes.rows : [];
        return projectPendingInputs(folded, eventRows, collectMaterializedExtIds(messageRows));
      } catch {
        return folded;
      }
    },
    /**
     * issue #501：与 `load()` 共用 peer（= portal internal 端点）的同一条读路径，只是**不过
     * `foldLedgerRecords`**——返回 `load()` 会喂给折叠的那同一批原始行（折叠前）。
     * 上游 #714/#765（`host-consumer-contract.md`）：`foldMessageRows(await loadRawRows(r))` 必须逐字
     * 等于 `await load(r)`，所以这里不复制第二份读路径、也不在此折叠。
     * ⚠ **本方法的调用者是 resume，不是预写**（#501 返修时现验）：引擎在恢复中途挂起的 `tool_use` 时，
     *   用这根探针在**落盘行**上找 `partOf` 锚点（`erix-agent/src/loop/resume-manager.js:889-892`），
     *   缺它就退回 `load()` 的折叠行（= 修前口径：只修内存 + `resume_journal_skipped`）。
     *   预写那半条（`appendUserTurn` 结清悬空 `tool_use`，`append-user-turn.js:310-313`）跑在 **portal 进程内**
     *   （`portal/src/sessions.js` 用 `createSessionTranscriptStore`），runner 侧零调用：
     *   `grep -rn appendUserTurn runner --include=*.js` 只命中注释。
     * ⚠ 「未知 runId」**不是**空数组：portal 对不存在的 session 抛 `404 session_not_found`
     *   （`portal/src/internal.js` 的 `fetchSession`），本方法返回 `[]` 只覆盖「响应成功但没带 `records` 数组」那一种。
     * ⚠ 但「缺它」必须是**真的没这根探针**：本方法存在 ⇒ 请求会一路打到 agentd，那边少了 case 就是
     *   `default` 抛（比缺席更糟）——路由与白名单的一致性由 `runner/test/agentd-store-route.test.js` 钉。
     * agentd 侧也与 `load` 共用同一条分页读：`runner/agentd.js#fetchAllTranscriptRecords`（#501 返修）。
     */
    async loadRawRows(r) {
      const res = await requestWithRetry('loadRawRows', { runId: r });
      return Array.isArray(res?.records) ? res.records : [];
    },
    async recall(r, fromRound, toRound, pattern) {
      const res = await requestWithRetry('recall', { runId: r, fromRound, toRound, pattern });
      return typeof res?.text === 'string' ? res.text : '';
    },
    // run-state 四方法（markRunState / saveRunState / loadRunState / loadRunStateStatus）已随
    // **issue #1347 切片 B** 删除：erix-agent 0.42 起引擎不再调它们 ⇒ 本层方法、`lib/ipc.js` 的
    // `STORE_METHODS` 四项、agentd 的四条 case、portal 的 `/runstate*` 端点与两列（迁移 `0077`）同批退役。
    // 反向自证闸：`runner/test/store-contract-surface.js` 的 `RETIRED_STORE_METHODS`。
    // ── issue #500：账本恢复行三件套（erix-agent 0.32/0.33 的可选能力面，本站全实现）──
    //
    // 三个都**可选**，但本站不允许「在而做错」：引擎按方法名单独探测，名字就是契约。
    //   · 读方法「在但 reject / 返回非数组」⇒ 引擎终局 `recovery_rows_unreadable`；
    //   · 写方法「在而什么都不存」⇒ 引擎以为「执行过了」已落账，实际没落，比证据缺席更容易把
    //     副作用重放一遍。
    // ⇒ 本层的一条纪律：**不吞错、不把畸形应答翻译成「空」**。「空」在契约里只有一个形状
    //（`{rows: []}`），把它与「读坏了」混成一谈就是 #500 要修的那个洞本身。
    // 重试预算在 agentd 那一层已经是有限的（`RECOVERY_ROWS_MAX_RETRIES`），本站这层
    // `requestWithRetry` 只重试 `err.retryable === true` 的错误，两层叠起来仍是**有限**。
    /**
     * 追加一条恢复行（引擎在**执行器返回那一刻**写 `tool-executed`，早于结果行与任何快照写）。
     * @returns {Promise<boolean>} `true` = 写入；`false` = 同 dedupKey 同 payload 的幂等跳过。
     */
    async appendRecoveryRow(r, record) {
      const res = await requestWithRetry('appendRecoveryRow', { runId: r, record });
      return readFlag(res, 'added', 'appendRecoveryRow', r);
    },
    /**
     * 读该 key 的全部恢复行（引擎 resume 时读，按落盘序）。
     * @returns {Promise<object[]>} **数组**；空数组 = 这条 run 没有恢复行（唯一可以静默兜底的回答）。
     * 应答形状不合（不是数组）⇒ **抛出去**：引擎要的是 `recovery_rows_unreadable`，不是空账本。
     */
    async listRecoveryRows(r) {
      const res = await requestWithRetry('listRecoveryRows', { runId: r });
      const rows = res?.rows;
      if (!Array.isArray(rows)) {
        throw new Error(`malformed listRecoveryRows response for ${String(r)}`
          + ` (expected {rows:array}, got ${res === null ? 'null' : typeof rows})`);
      }
      return rows;
    },
    /**
     * fresh start 清盘（引擎在 `resume !== true` 的第一件事）。`true`/`false` **原样透出**：
     * `true` = 至少删了一行，`false` = 本来就没有。两者都是成功；只有**抛错**才是契约里那个
     * `recovery_rows_clear` 终局 ⇒ 本站不许把「删不动」与「没删成」混成一谈。
     */
    async clearRecoveryRows(r) {
      const res = await requestWithRetry('clearRecoveryRows', { runId: r });
      return readFlag(res, 'cleared', 'clearRecoveryRows', r);
    },
    // ── issue #1347 切片 A：messages / events 两条**必需**通道（erix-agent 0.42 / 0.44）──
    //
    // 与恢复行同一套纪律，但**不是同一个重试档**：这两条是账本写（引擎装配期就要求方法在场），
    // 重试沿用 `withRetry` 缺省的无限退避（agentd 侧同口径）。纪律上逐字沿用 #500 那三行：
    //   · **不吞错**：同键异 payload 的 `dedup_payload_conflict` 原样往上抛（portal 409 透上来的错对象），
    //     本层不把它翻译成 `false`——「幂等跳过」与「冲突」在契约里是两个结局；
    //   · **不把畸形应答翻译成「空」**：读方法只认 `{rows:[…]}`，空数组是合法回答，形状不对当场报；
    //   · 写方法返回 boolean：`true` = 落了一行，`false` = 重放命中既有行（两个都是成功）。
    /**
     * 追加一条 messages 通道行（引擎侧幂等键 = `(round, seq)`；`extId` 另走 UNIQUE）。
     * @returns {Promise<boolean>} `true` = 写入；`false` = 同键同 payload 的幂等跳过。
     */
    async appendMessage(r, record) {
      const res = await requestWithRetry('appendMessage', { runId: r, record });
      return readRequiredFlag(res, 'inserted', 'appendMessage', r);
    },
    /**
     * 读该 key 的全部 messages 通道行（按**追加顺序**，不排序不折叠——折叠是引擎的事）。
     * @returns {Promise<object[]>} 数组；空数组 = 该通道没有行。形状不合 ⇒ **抛出去**。
     */
    async loadMessages(r) {
      const res = await requestWithRetry('loadMessages', { runId: r });
      const rows = res?.rows;
      if (!Array.isArray(rows)) {
        throw new Error(`malformed loadMessages response for ${String(r)}`
          + ` (expected {rows:array}, got ${res === null ? 'null' : typeof rows})`);
      }
      return rows;
    },
    /**
     * 追加一条 events 通道行（引擎侧幂等键 = `eventKey`；`ts`/`invocationId` 是墙钟信封，不算差异）。
     * @returns {Promise<boolean>} `true` = 写入；`false` = 同 eventKey 同 payload 的幂等跳过。
     */
    async appendEvent(r, record) {
      const res = await requestWithRetry('appendEvent', { runId: r, record });
      return readRequiredFlag(res, 'inserted', 'appendEvent', r);
    },
    /** 读该 key 的全部 events 通道行（按落盘顺序）；同 `loadMessages` 的「形状不对 ⇒ 抛」纪律。 */
    async loadEvents(r) {
      const res = await requestWithRetry('loadEvents', { runId: r });
      const rows = res?.rows;
      if (!Array.isArray(rows)) {
        throw new Error(`malformed loadEvents response for ${String(r)}`
          + ` (expected {rows:array}, got ${res === null ? 'null' : typeof rows})`);
      }
      return rows;
    },
    /**
     * 可选折叠通道（issue #1347 切片 C，erix-agent 0.44）：写一条折叠行，`seq` 由 store 分配。
     * 应答**必须是对象且 `seq` 为安全整数**（否则当场报 malformed）——返回**落账整行**（含分配 `seq`），
     * 不是布尔（对齐上游 `appendFold`）。
     */
    async appendFold(r, fold) {
      const res = await requestWithRetry('appendFold', { runId: r, record: fold });
      if (res === null || typeof res !== 'object' || !Number.isSafeInteger(res.seq)) {
        throw new Error(`malformed appendFold response for ${String(r)}`
          + ` (expected fold row object with integer seq, got ${res === null ? 'null'
            : (typeof res === 'object' ? `{seq:${res?.seq === null ? 'null' : typeof res?.seq}}` : typeof res)})`);
      }
      return res; // 落账整行（12 列，含 store 分配的 seq）
    },
    /** 读该 key 的全部折叠行（按 seq 升序）；同 `loadEvents` 的「非数组 ⇒ 抛」纪律。 */
    async loadFolds(r) {
      const res = await requestWithRetry('loadFolds', { runId: r });
      const rows = res?.rows;
      if (!Array.isArray(rows)) {
        throw new Error(`malformed loadFolds response for ${String(r)}`
          + ` (expected {rows:array}, got ${res === null ? 'null' : typeof rows})`);
      }
      return rows;
    },
  };
}
