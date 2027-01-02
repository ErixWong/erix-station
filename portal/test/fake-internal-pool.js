// 内存 fake pool：模拟 internal.js 用到的核心 SQL（claim/state/events/release/heartbeat/round/checkpoint）。
// 隔离约定（docs/testing.md §2.1）：注入 fake pool，不碰真实 DB。
// 并发语义：claim 的 UPDATE 在 JS 单线程内同步完成（无内部 await），故并发 claim 只有一个成功（SKIP LOCKED 等价）。

import { hashToken } from '../src/auth.js';
import { deriveSessionBoundModelColumn } from './fake-session-model-derive.js'; // #1081
import { SESSION_BOUND_MODEL_COLUMN } from '../src/llm.js'; // #1088：claim 的 UPDATE…RETURNING 桩需写 runs.model

import { createSessionTextHandler } from './fake-session-text.js';
// issue #1347 切片 A：`transcript_messages` / `transcript_events` 两条通道的共用仿真（与
// `portal/test/transcript-store.test.js` 的 fakeClient 共用一份，判据不两处抄）。
import { createChannelTables, handleTranscriptChannelSql } from './fake-transcript-channels.js';
import { createFoldTables, handleTranscriptFoldSql } from './fake-transcript-folds.js';

export class FakeInternalPool {
  constructor(seed = {}) {
    this.users = seed.users ?? [];
    this.containers = seed.containers ?? [];
    // #1345 切片 0c（contract）：authenticateContainer 只认 api_tokens（kind='container'）——旧列回落已随迁移 0079 结束。
    //   种子行形状：{ id, user_id, container_id, token_hash, kind, revoked_at }。默认空 ⇒ 只有种了 api_tokens 行的用例能过认证。
    this.apiTokens = seed.apiTokens ?? [];
    // roles 可选（authenticateContainer 的 LEFT JOIN roles r 取 name/description）：
    //   [{ id, name, description }]，用户行带 role_id 时才能 JOIN 到。默认空 ⇒ role 字段回 null。
    this.roles = seed.roles ?? [];
    this.projects = seed.projects ?? [];
    this.sessions = seed.sessions ?? [];
    this.runs = seed.runs ?? [];
    this.queue = seed.queue ?? [];
    this.messages = seed.messages ?? [];
    this.events = seed.events ?? [];
    this.rounds = seed.rounds ?? [];
    // issue #1347 切片 A：两条必需通道（迁移 0076）。`append_seq` 与轮记录**共用一个计数器**
    //（`this._claim`）——真库是同一个序列（迁移 0016/0076），不共用就测不到「跨通道入档时序」。
    this.channelTables = seed.channelTables
      ?? createChannelTables({ nextSeq: () => ++this._claim, messages: seed.transcriptMessages ?? [], events: seed.transcriptEvents ?? [] });
    // issue #1347 切片 C：折叠通道表（seq 由 store 分配；本 fake 只扮表与两把唯一键）。
    this.foldTables = createFoldTables({ folds: seed.transcriptFolds ?? [] });
    // ⚠ 快照表相关的桩（`checkpoints` 数组 + 四条 SQL 分支）已随 issue #640 删除；
    //   表由迁移 `0041` DROP，四个 /checkpoint* 端点也不再路由 ⇒ 这里没有可留的语义。
    this.approvals = seed.approvals ?? [];
    // tool_calls 行补齐两列缺省值（NULL 就是 NULL，不是「没这个键」），与真库列默认值同口径。
    this.toolCalls = (seed.toolCalls ?? []).map((row) => Object.assign({ duration_ms: null, result_digest: null }, row, {
      duration_ms: row.duration_ms ?? null,
      result_digest: row.result_digest ?? null,
    }));
    this.usage = seed.usage ?? [];
    // PR #1403 BLOCKER-2：评审 run 终态腿（releaseRun 的 cancelling / attempts 耗尽）必须同事务回写
    // `application_releases`。fake 只实现那三条 SQL（守卫与 RETURNING 按 SQL 说的做）——产品代码里
    // 漏接那一腿，下面的 UPDATE 根本不会发生，用例就红。
    this.releases = seed.releases ?? [];
    this.issues = seed.issues ?? [];
    // issue #117：binding slots hold LiteLLM model_info.id strings; credentials/models live upstream.
    this.llm = {
      providers: seed.llm?.providers ?? [],
      models: seed.llm?.models ?? [],
      bindings: seed.llm?.bindings ?? [],     // [{fde_id, state, gateway, api_key, main_model_id, ...}]
    };
    this.auditLog = [];
    // 计数器一开始就存在：只在建构造后第一次写入时才出现的计数器，会让"没写过"和"没查过"看起来一样。
    this.agentVersionWrites = 0;
    this._claim = 0;
    // 事务模拟（对 `run_events` 的写入 + `allocSeq` + release/reaper 的 runs/run_queue 状态改写建撤销
    // 日志，#292 扩到后两项）：`failCommitOnce = true` 让下一次 COMMIT 抛错。
    this._txn = null;
    this.failCommitOnce = false;
    // 语句时序日志（`{sql, index, txnId}`）：「同事务」是能被观测的契约——只有「在 BEGIN…COMMIT 窗口里」
    // 才叫同事务，把 INSERT 挑到 COMMIT 之后就应当红。
    this.sqlLog = [];
    this._txnId = 0;
    // P3 PR②b B1：`session-text.js` 的取数面（投影取文本）。共用 `this.messages` / `this.rounds` 引用，
    // 所以 putSessionRound / appendUserInputTurn / 终态 assistant 回写的内容对文本读取立即可见。
    this.sessionText = createSessionTextHandler({
      messages: this.messages,
      transcriptRows: this.rounds,
      sessionId: seed.sessionId ?? null,
    });
  }

  _user(id) {
    return this.users.find((u) => u.id === id);
  }
  _role(roleId) {
    return this.roles.find((r) => r.id === roleId);
  }
  _container(id) {
    return this.containers.find((c) => c.id === id);
  }
  _run(id) {
    return this.runs.find((r) => r.id === id);
  }
  _session(id) {
    return this.sessions.find((s) => s.id === id);
  }
  _queue(runId) {
    return this.queue.find((q) => q.run_id === runId);
  }

  /** 已提交 + 本事务未提交暂存的 run_events 合并视图（真库 read-your-writes）。 */
  _eventVisible(pred) {
    return [...this.events, ...(this._txn?.events ?? [])].find(pred);
  }

  _txnEventsPending() {
    return this._txn ? this._txn.events.length : 0;
  }

  async query(sql, params = []) {
    const norm = String(sql).replace(/\s+/g, ' ').trim();
    if (/^BEGIN\b/i.test(norm)) this._txnId += 1;
    const inTxn = this._txn != null || /^BEGIN\b/i.test(norm);
    this.sqlLog.push({ sql: norm, index: this.sqlLog.length, txnId: inTxn ? this._txnId : null });
    const res = await this._query(sql, params);
    if (res && res.rows && !('rowCount' in res)) res.rowCount = res.rows.length;
    return res;
  }

  async _query(sql, params = []) {
    // session-text.js（AI 改名 / 自动标题 / claim task / claim 历史 / 终态幂等）的取数 SQL：优先派发。
    const textHit = this.sessionText(sql, params);
    if (textHit) return textHit;

    // ---- authenticateContainer（#1339 切片 0a）：主路径——统一后的 api_tokens(kind='container') JOIN containers/users/roles。
    //   找不到对应 api_tokens 行（旧测试只种子了 containers.runner_token_hash）⇒ 回空行，上层回落到旧列分支。
    if (sql.includes('FROM api_tokens t') && sql.includes('JOIN containers c')) {
      const tokenHash = params[0];
      // #1339 评审阻断项 3：按 SQL 文本决定语义，不在 JS 里自己筛（否则生产漏谓词时本 fake 仍绿）。
      //   SQL 含 `kind = 'container'` 才按 kind 筛；不含 ⇒ 任意 kind 都能命中（漏谓词会变红）。
      //   SQL 含 `COALESCE(t.revoked_at` 才把容器 revoked_at 合并进来；否则只看令牌自行的 revoked_at。
      const requireContainerKind = /kind\s*=\s*'container'/.test(sql);
      const coalesceContainerRevoked = /COALESCE\(\s*t\.revoked_at/.test(sql);
      const t = this.apiTokens.find((x) => x.token_hash === tokenHash
        && (!requireContainerKind || x.kind === 'container'));
      if (!t) return { rows: [] };
      const c = this.containers.find((x) => x.id === t.container_id);
      if (!c) return { rows: [] };
      const u = this._user(c.user_id);
      const r = u ? this._role(u.role_id) : null;
      return {
        rows: [
          {
            container_id: c.id,
            user_id: c.user_id,
            // COALESCE(t.revoked_at, c.revoked_at)：任一已吊销 ⇒ 非 NULL ⇒ 上层 token_revoked。
            // SQL 未写 COALESCE 时只看 t.revoked_at（按 SQL 说的做）。
            revoked_at: coalesceContainerRevoked ? (t.revoked_at ?? c.revoked_at ?? null) : (t.revoked_at ?? null),
            container_status: c.status ?? 'running',
            fde_name: c.fde_name,
            container_name: c.container_name,
            login: u?.login ?? '',
            display_name: u?.display_name ?? null,
            email: u?.email ?? null,
            user_status: u?.status ?? 'active',
            ...( /\bu\.locale\b/.test(sql) ? { locale: u?.locale ?? null } : {} ),
            ...( /\brole_name\b/.test(sql) ? { role_name: r?.name ?? null } : {} ),
            ...( /\brole_description\b/.test(sql) ? { role_description: r?.description ?? null } : {} ),
          },
        ],
      };
    }

    // ---- #1340：authenticateContainer 的 agent 令牌探测——hash 命中 kind='agent_api' 行
    //   （不 JOIN containers：agent 令牌 container_id 为 NULL）。按 SQL 文本裁决：含 `kind = 'agent_api'` 才筛 kind；
    //   含 `t.revoked_at IS NULL` 才排除已吊销行；含 `JOIN users u` + `u.status = 'active'` 才要求属主活跃
    //   （生产漏谓词时 fake 会“按 SQL 说的做”⇒ 已吊销/停用属主令牌被错判成 403 的用例必红）。
    if (sql.includes('FROM api_tokens t') && /kind\s*=\s*'agent_api'/.test(sql) && !sql.includes('JOIN containers')) {
      const tokenHash = params[0];
      const requireNotRevoked = /t\.revoked_at\s+IS\s+NULL/i.test(sql);
      const requireActiveUser = /JOIN\s+users\s+u/i.test(sql) && /u\.status\s*=\s*'active'/.test(sql);
      const hit = this.apiTokens.some((x) => x.token_hash === tokenHash && x.kind === 'agent_api'
        && (!requireNotRevoked || x.revoked_at == null)
        && (!requireActiveUser || (this._user(x.user_id)?.status ?? 'active') === 'active'));
      return { rows: hit ? [{ hit: 1 }] : [], rowCount: hit ? 1 : 0 };
    }

    // #1345 切片 0c：旧列回落分支已删（authenticateContainer 不再查 containers.runner_token_hash）；
    //   旧列已由迁移 0079 DROP ⇒ 本 fake 不再扮 `FROM containers c JOIN users u ... WHERE c.runner_token_hash = $1`。

    // ---- claim（原子：同步无 await）----
    if (sql.includes('UPDATE run_queue') && sql.includes('FOR UPDATE SKIP LOCKED')) {
      const [containerId, claimToken, userId] = params;
      const now = Date.now();
      const eligible = this.queue
        .filter((q) => {
          const r = this._run(q.run_id);
          if (!r) return false;
          const s = this._session(r.session_id);
          if (!s || s.user_id !== userId) return false;
          if (!['queued', 'running'].includes(r.status)) return false;
          if (q.attempts >= q.max_attempts) return false;
          const leaseExpired = q.status === 'claimed' && q.lease_until != null && q.lease_until < now;
          return q.status === 'pending' || leaseExpired;
        })
        .sort((a, b) => a.created_at - b.created_at);
      if (eligible.length === 0) return { rows: [] };
      const q = eligible[0];
      q.status = 'claimed';
      q.claimed_at = now;
      q.lease_until = now + 90000;
      q.owner_container_id = containerId;
      q.claim_token = claimToken;
      q.attempts += 1;
      return { rows: [{ queue_id: q.id, run_id: q.run_id, claim_token: q.claim_token, lease_until: q.lease_until, attempts: q.attempts }] };
    }

    // ---- reaper：候选扫描（claimed + 租约过期）----
    if (sql.includes('FROM run_queue q JOIN runs r') && sql.includes("q.status = 'claimed'")) {
      const now = Date.now();
      const rows = this.queue
        .filter((q) => q.status === 'claimed' && q.lease_until != null && q.lease_until < now)
        .map((q) => {
          const r = this._run(q.run_id);
          return { run_id: q.run_id, attempts: q.attempts, max_attempts: q.max_attempts, status: r?.status, session_id: r?.session_id };
        });
      return { rows };
    }

    // ---- #1088：claim 的原子写快照（UPDATE runs r SET model = <派生> FROM chat_sessions s … RETURNING <ticket 字段>）----
    //   既写 runs.model 又返回 ticket 需要的列。写值与 RETURNING 的 bound_model_name 都取同一派生值；
    //   真库标量子查询落空 ⇒ SET 写 NULL，故这里 `?? null`（无绑定/脏绑定是 NULL，不是 undefined/空串）。
    if (/^UPDATE\s+runs\b/i.test(String(sql).replace(/\s+/g, ' ').trim())
        && /SET\s+model\s*=/i.test(sql) && sql.includes('FROM chat_sessions s') && /RETURNING/i.test(sql)) {
      const runId = params[0];
      const r = this._run(runId);
      if (!r) return { rows: [] };
      const s = this._session(r.session_id);
      // 真实 SQL 是 `FROM chat_sessions s … WHERE r.id = $1 AND s.id = r.session_id` 的**内连接**：会话行没了
      //   ⇒ 0 行，而不是「返回 run 行、cwd/model 为 NULL」——后者会把「session 已被删」这个真问题
      //   掩盖成一次成功的 claim（#1088 评审第 2 轮：桩与真库语义对齐）。
      if (!s) return { rows: [] };
      const derived = deriveSessionBoundModelColumn(sql, { ownerUserId: s?.user_id ?? null, bindings: this.llm.bindings });
      r.model = derived[SESSION_BOUND_MODEL_COLUMN] ?? null; // 真写进内存行，供用例断言 runs.model
      return {
        rows: [{
          id: r.id,
          session_id: r.session_id,
          [SESSION_BOUND_MODEL_COLUMN]: derived[SESSION_BOUND_MODEL_COLUMN] ?? null,
          cwd: s?.cwd ?? null,
          // T12：RETURNING 列清单里点了 trigger_kind 才回这列（与 reaper 锁定读同一投影纪律）。
          ...( /\btrigger_kind\b/.test(sql) ? { trigger_kind: r.trigger_kind ?? null } : {} ),
          max_rounds: r.run_state?.host_max_rounds ?? null,
          review_only: r.run_state?.host_review_only ?? null,
        }],
      };
    }

    // ---- fetchRun / claim run 行（runs JOIN chat_sessions；含会话 model/cwd 投影）----
    if (sql.includes('FROM runs r') && sql.includes('JOIN chat_sessions s') && sql.includes('WHERE r.id')) {
      const runId = params[0];
      const r = this._run(runId);
      if (!r) return { rows: [] };
      const s = this._session(r.session_id);
      return {
        rows: [
          {
            id: r.id,
            session_id: r.session_id,
            status: r.status,
            cancel_requested_at: r.cancel_requested_at ?? null,
            rounds: r.rounds ?? 0,
            usage: r.usage ?? null,
            error: r.error ?? null,
            termination: r.termination ?? null,
            user_id: s?.user_id ?? null,
            project_id: s?.project_id ?? null,
            // #1081：`run.model` 不再是 `chat_sessions.model` 列 ⇒ 派生列只在 SQL 点了名时才给
            //（按 SQL 说的做）：产品漏了那段片段 ⇒ 这一格 undefined ⇒ ticket 里是 null，用例会红。
            cwd: s?.cwd ?? null,
            // PR #1403 BLOCKER-1 接线：`is_review_job` 只在 SQL 点了名时才给（按 SQL 说的做，同
            // deriveSessionBoundModelColumn 的口径）——产品把那段片段删掉 ⇒ 这里 undefined ⇒
            // execute 点不再豁免评审作业 ⇒ 下面的豁免用例红。
            ...(/AS is_review_job/.test(sql)
              ? { is_review_job: r.run_state?.review_kind === 'release_precheck' }
              : {}),
            ...deriveSessionBoundModelColumn(sql, { ownerUserId: s?.user_id ?? null, bindings: this.llm.bindings }),
          },
        ],
      };
    }

    // ---- T12：列本会话在跑的子 run（按 parent_session_id JOIN chat_sessions→runs）----
    //   `FROM chat_sessions c JOIN runs r ON r.session_id = c.id WHERE c.parent_session_id = $1
    //    AND c.kind='subagent' AND r.status IN (…) ORDER BY since ASC, r.id ASC`
    if (sql.includes('FROM chat_sessions c') && sql.includes('parent_session_id')) {
      const parentSessionId = params[0];
      const rows = this.sessions
        .filter((c) => c.parent_session_id === parentSessionId && c.kind === 'subagent')
        .flatMap((c) => this.runs
          .filter((r) => r.session_id === c.id
            && ['queued', 'running', 'cancelling'].includes(r.status))
          .map((r) => ({
            child_run_id: `sub-${r.session_id}`,
            child_session_id: r.session_id,
            status: r.status,
            since: r.started_at ?? r.queued_at ?? null,
          })));
      rows.sort((a, b) => {
        const am = a.since instanceof Date ? a.since.getTime() : Number(a.since ?? 0);
        const bm = b.since instanceof Date ? b.since.getTime() : Number(b.since ?? 0);
        return (am - bm) || String(a.child_run_id).localeCompare(String(b.child_run_id));
      });
      return { rows };
    }

    // ---- finishRun / reaper：锁 run 行（SELECT id, session_id, status[, trigger_kind] FROM runs … FOR UPDATE）----
    // issue #1302 T7：reaper 的锁定读多取一个 `trigger_kind`（子的终态要说真话）；fake 跟着透传，
    // 没种子该列的旧夹具得到 `null` ⇒ 走父口径（与真库上非子 run 的行为一致）。
    if (sql.includes('SELECT id, session_id, status') && sql.includes('FROM runs') && sql.includes('WHERE id')) {
      const runId = params[0];
      const r = this._run(runId);
      if (!r) return { rows: [] };
      // A1（评审 cp-2612262214）：**按 SELECT 列清单投影**。以前无论调用方选没选 `trigger_kind` 都回它
      // ⇒ 把产品里那个投影删掉、fake 照样给值 ⇒ 「投影还在不在」测不出来。现在 SQL 里没点名
      // `trigger_kind` 就不回这一列（其余列不动：多个列只会让调用方多拿到一个 undefined，不会默默编造事实）。
      const selectPart = sql.slice(0, sql.search(/\bFROM\b/i) < 0 ? sql.length : sql.search(/\bFROM\b/i));
      const row = { id: r.id, session_id: r.session_id, status: r.status };
      if (/\btrigger_kind\b/.test(selectPart)) row.trigger_kind = r.trigger_kind ?? null;
      return { rows: [row] };
    }

    // ---- assertClaimToken / heartbeat / release / events 读 run_queue 单行 ----
    if (sql.includes('FROM run_queue WHERE run_id')) {
      const runId = params[0];
      const q = this._queue(runId);
      if (!q) return { rows: [] };
      // F1：SQL 带 lease_until > now() 时应用层在 DB 模拟租约过期 fencing。
      if (sql.includes('lease_until > now()') && !(q.lease_until != null && q.lease_until > Date.now())) {
        return { rows: [] };
      }
      if (sql.includes('FOR UPDATE')) {
        return { rows: [{ claim_token: q.claim_token, attempts: q.attempts, max_attempts: q.max_attempts, status: q.status, lease_until: q.lease_until }] };
      }
      return { rows: [{ claim_token: q.claim_token, status: q.status, lease_until: q.lease_until }] };
    }

    // P5：claim 的 run 行直接带出 s.cwd（fake 经上方 fetchRun 投影）；不再查询 projects 表。

    // ---- messages（claim 会话历史下行，issue #69：最近 user/assistant，排除当前 message_id，DESC LIMIT）----
    if (sql.includes('FROM messages') && sql.includes('role IN')) {
      const [sessionId, excludeId, limit] = params;
      const rows = [...this.messages]
        .filter((x) => x.session_id === sessionId && ['user', 'assistant'].includes(x.role) && x.id !== excludeId)
        .sort((a, b) => b.seq - a.seq)
        .slice(0, limit)
        .map((m) => ({ role: m.role, content: m.content }));
      return { rows };
    }

    // ---- messages（claim task）----
    if (sql.includes('FROM messages') && sql.includes("role = 'user'")) {
      const runId = params[0];
      const m = [...this.messages].filter((x) => x.run_id === runId && x.role === 'user').sort((a, b) => b.seq - a.seq)[0];
      return { rows: m ? [{ id: m.id, content: m.content, attachments: m.attachments ?? [] }] : [] };
    }

    // ---- setRunState：markRunning ----
    if (sql.includes("SET status = 'running'") && sql.includes('FROM run_queue q')) {
      const [runId, claimToken] = params;
      const r = this._run(runId);
      const q = this._queue(runId);
      if (!r || !q || q.claim_token !== claimToken) return { rows: [] };
      if (q.lease_until == null || q.lease_until <= Date.now()) return { rows: [] };
      if (!['queued', 'running'].includes(r.status)) return { rows: [] };
      r.status = 'running';
      r.started_at = r.started_at ?? Date.now();
      return { rows: [{ id: runId }] };
    }

    // ---- 事务边界（run_events 的 INSERT / allocSeq / runs・run_queue 状态改写都建撤销日志，见文件内 ⚠ 注）----
    if (/^\s*BEGIN\b/i.test(sql)) {
      this._txn = { events: [], undo: [] };
      return { rows: [], rowCount: 0 };
    }
    if (/^\s*COMMIT\b/i.test(sql)) {
      const txn = this._txn ?? { events: [], undo: [] };
      this._txn = null;
      if (this.failCommitOnce) {
        this.failCommitOnce = false;
        // 真库能在这里失败（串行冲突/死锁/连接掉线）。失败 = 本事务的写一钱不值。
        for (const undo of [...txn.undo].reverse()) undo();
        throw Object.assign(new Error('could not serialize access due to concurrent update'), { code: '40001' });
      }
      this.events.push(...txn.events);
      return { rows: [], rowCount: 0 };
    }
    if (/^\s*ROLLBACK\b/i.test(sql)) {
      const txn = this._txn;
      this._txn = null;
      if (txn) for (const undo of [...txn.undo].reverse()) undo();
      return { rows: [], rowCount: 0 };
    }

    // ---- allocSeq ----
    if (sql.includes('SET last_seq = last_seq + 1')) {
      const sessionId = params[0];
      const s = this._session(sessionId);
      const prev = s.last_seq ?? 0;
      s.last_seq = prev + 1;
      if (this._txn) this._txn.undo.push(() => { s.last_seq = prev; }); // 回滚 ⇒ seq 不被消费（真库同一事务）
      return { rows: [{ last_seq: s.last_seq }] };
    }

    // ---- events：查重（真库 read-your-writes：同事务内未提交的暂存行也算看见）----
    if (sql.includes('FROM run_events WHERE run_id') && sql.includes('client_event_id')) {
      const [runId, clientEventId] = params;
      const hit = this._eventVisible((e) => e.run_id === runId && e.client_event_id === clientEventId);
      return { rows: hit ? [{}] : [] };
    }

    // ---- events：插入 ----
    // ⚠ **type / payload 的位置从 SQL 文本里解析，不是写死两形态**（ 的教训：fake 必须
    // 模拟真库，否则「新事件类型接不上」这类事实在单测里结构上不可能被发现——#288 第一版 fake 只认
    // `'run_end'` 字面量与「type 在 $5」两种形态，于是 `attempt_killed`（type 是字面量、payload 在 $5）
    // 被当成 `type = <payload JSON>`，事件凭空「不存在」）。
    // 同时按 docs/data/schema.sql:360-371 的真库约束裁决（不是无条件吞重复）：
    //   * `UNIQUE (run_id, client_event_id)` / `UNIQUE (session_id, seq)`：撞约束时**只有** SQL 里真写了
    //     `ON CONFLICT … DO NOTHING` 才静默跳过（幂等语义由 SQL 提供，不是 fake 白送）；SQL 没写就抛
    //     23505（与真库同形）⇒ 把产品代码里的 `ON CONFLICT DO NOTHING` 摘掉，幂等用例必须红。
    //   * `payload jsonb NOT NULL`：拿不到 payload 参数就抛 23502（上面那种错位会当场炸在这里）。
    // ⚠ 事务语义（#288 变异④「INSERT 挪到 COMMIT 之后」）：run_events 的 INSERT 进**未提交暂存区**，
    //   `COMMIT` 才落到 `events`、`ROLLBACK` 丢弃；同事务内的读（上面的查重 SELECT）看得见暂存行
    //   （真库 read-your-writes）。`failCommitOnce` 让下一次 COMMIT 抛错模拟「提交失败/连接掉线」。
    if (sql.includes('INSERT INTO run_events')) {
      const literalType = sql.match(/VALUES\s*\(\$1,\s*\$2,\s*\$3,\s*\$4,\s*'([a-z_]+)'/)?.[1] ?? null;
      const [runId, sessionId, seq, clientEventId] = params;
      const type = literalType ?? params[4];
      const payload = literalType !== null ? params[4] : params[5];
      if (payload === undefined || payload === null) {
        throw Object.assign(new Error('null value in column "payload" of relation "run_events" violates not-null constraint'), { code: '23502' });
      }
      const dupOnConflict = /ON\s+CONFLICT[^;]*?DO\s+NOTHING/i.test(sql);
      const clash = (key, msg) => {
        if (dupOnConflict) return { rows: [], rowCount: 0 }; // ON CONFLICT DO NOTHING：0 行
        throw Object.assign(new Error(msg), { code: '23505' });
      };
      if (this._eventVisible((e) => e.run_id === runId && e.client_event_id === clientEventId)) {
        return clash('ceid', 'duplicate key value violates unique constraint "run_events_run_id_client_event_id_key"');
      }
      if (this._eventVisible((e) => e.session_id === sessionId && Number(e.seq) === Number(seq))) {
        return clash('seq', 'duplicate key value violates unique constraint "run_events_session_id_seq_key"');
      }
      const row = { run_id: runId, session_id: sessionId, seq, client_event_id: clientEventId, type, payload };
      if (this._txn) this._txn.events.push(row); else this.events.push(row);
      return { rows: [{ id: 'ev' + (this.events.length + this._txnEventsPending()) }], rowCount: 1 };
    }

    // ---- heartbeat：更新容器心跳 ----
    // #404 结案：心跳落账 agent_version（同值不写 ⇒ 这里也照 SQL 的 IS DISTINCT FROM 语义判）
    if (sql.includes('UPDATE containers') && sql.includes('agent_version IS DISTINCT FROM')) {
      const [containerId, version] = params;
      const c = this._container(containerId);
      const changed = Boolean(c) && c.agent_version !== version;
      if (c && changed) c.agent_version = version;
      // "同值不写"必须可观测：真库靠 `IS DISTINCT FROM` 让 UPDATE 命中 0 行（也就不动 updated_at），
      // 这里把它记成计数，判据才能钉住"15s 一次的心跳不许把这一行刷成噪音"。
      this.agentVersionWrites = (this.agentVersionWrites ?? 0) + (changed ? 1 : 0);
      return { rows: [], rowCount: changed ? 1 : 0 };
    }

    if (sql.includes('UPDATE containers') && sql.includes('last_heartbeat')) {
      const [containerId] = params;
      const c = this._container(containerId);
      if (c) c.last_heartbeat = Date.now();
      return { rows: [] };
    }

    // ---- port_observations（观测层 MVP，迁移 0022）：heartbeat listeners 整批替换 ----
    if (sql.includes('SELECT port FROM port_observations')) {
      const list = this.portObservations ?? [];
      return { rows: list.filter((o) => o.container_id === params[0]).map((o) => ({ port: o.port })) };
    }
    // ---- #361：in_use 翻转→重刷 ports.json 的 outbox 入队（bump revision + 插 outbox 行）----
    if (sql.includes('INSERT INTO materialize_revisions')) {
      const [fde_id] = params;
      const revs = (this.materializeRevisions ??= {});
      revs[fde_id] = (revs[fde_id] ?? 0) + 1;
      return { rows: [{ revision: revs[fde_id] }] };
    }
    if (sql.includes('INSERT INTO materialize_outbox')) {
      const [fde_id, op, revision] = params;
      (this.materializeOps ??= []).push({ fde_id, op, revision });
      return { rows: [] };
    }
    if (sql.includes('DELETE FROM port_observations')) {
      this.portObservations = (this.portObservations ?? []).filter((o) => o.container_id !== params[0]);
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO port_observations')) {
      const [fde_id, container_id, port, pid, cwd, cmd, branch, proc_started_at] = params;
      const list = (this.portObservations ??= []);
      const row = { fde_id, container_id, port, pid, cwd, cmd, branch, proc_started_at, observed_at: Date.now() };
      const existing = list.find((o) => o.container_id === container_id && o.port === port);
      if (existing) Object.assign(existing, row);
      else list.push(row);
      return { rows: [] };
    }

    // ---- heartbeat：LLM serving names read alongside the text model_info.id slots ----
    if (sql.includes('FROM fde_llm_bindings') && sql.includes('main_model_id, main_model_name')) {
      const [userId] = params;
      const b = this.llm.bindings.find((x) =>
        x.fde_id === userId && x.state === 'active' && x.gateway === 'litellm' && x.api_key,
      );
      if (!b) return { rows: [] };
      return {
        rows: [{
          main_model_id: b.main_model_id ?? null,
          main_model_name: b.main_model_name ?? null,
          embedding_model_id: b.embedding_model_id ?? null,
          embedding_model_name: b.embedding_model_name ?? null,
          vision_model_id: b.vision_model_id ?? null,
          vision_model_name: b.vision_model_name ?? null,
        }],
      };
    }

    // ---- heartbeat：续租 ----
    if (sql.includes('SET lease_until = now() + interval')) {
      const [runId, claimToken] = params;
      const q = this._queue(runId);
      if (!q || q.claim_token !== claimToken) return { rows: [] };
      if (q.lease_until == null || q.lease_until <= Date.now()) return { rows: [] };
      q.lease_until = Date.now() + 90000;
      return { rows: [{ lease_until: q.lease_until }] };
    }

    // ---- finishRun：runs 终态（$2 参数化 status）----
    if (sql.includes('UPDATE runs SET status = $2')) {
      const [runId, state] = params;
      const r = this._run(runId);
      if (r) {
        r.status = state;
        r.termination = params[2] ? JSON.parse(params[2]) : null;
        r.usage = params[3] ? JSON.parse(params[3]) : null;
        r.rounds = params[4] ?? 0;
        r.error = params[5] ? JSON.parse(params[5]) : null;
        r.ended_at = Date.now();
      }
      return { rows: [] };
    }

    // ---- finishRun：run_queue 终态收敛（$2 参数化 status）----
    if (sql.includes('UPDATE run_queue SET status = $2')) {
      const [runId, status] = params;
      const q = this._queue(runId);
      if (q) {
        q.status = status;
        q.claim_token = null;
        q.owner_container_id = null;
        q.lease_until = null;
        q.claimed_at = null;
      }
      return { rows: [] };
    }

    // ---- releaseUndeliveredClaim（issue #180：孤儿化 claim 回滚；attempts 递减 + RETURNING）----
    if (sql.includes('UPDATE run_queue') && sql.includes('GREATEST(attempts - 1, 0)')) {
      const [runId, claimToken] = params;
      const q = this._queue(runId);
      if (!q || q.claim_token !== claimToken || q.status !== 'claimed') return { rows: [] };
      q.status = 'pending';
      q.claimed_at = null;
      q.lease_until = null;
      q.owner_container_id = null;
      q.claim_token = null;
      q.attempts = Math.max(q.attempts - 1, 0);
      return { rows: [{ attempts: q.attempts, max_attempts: q.max_attempts }] };
    }

    // ---- release/reaper：queue 收敛（字面量 status）----
    // issue #292：与下方 runs 分支一起登记撤销（真库里它们与 run_events 的 INSERT **同一个事务**，
    // COMMIT 失败就得一起作废）。原 fake 只给 run_events/allocSeq 建撤销 ⇒「提交失败后只剩半截
    // 收敛」在单测里结构上不可见（放宽 fake 是禁的，这是反方向的**收紧**）。
    if (sql.includes('UPDATE run_queue SET status=')) {
      const [runId] = params;
      const q = this._queue(runId);
      if (q) {
        const before = { status: q.status, owner_container_id: q.owner_container_id, lease_until: q.lease_until, claimed_at: q.claimed_at, claim_token: q.claim_token };
        if (sql.includes("status='cancelled'")) q.status = 'cancelled';
        else if (sql.includes("status='pending'")) q.status = 'pending';
        else if (sql.includes("status='done'")) q.status = 'done';
        q.owner_container_id = null;
        q.lease_until = null;
        q.claimed_at = null;
        // release（U12）保留 claim_token 供幂等重放；reaper 显式 claim_token=NULL 才清。
        if (sql.includes('claim_token=NULL')) q.claim_token = null;
        if (this._txn) this._txn.undo.push(() => Object.assign(q, before));
      }
      return { rows: [] };
    }

    // ---- release / reaper：runs 收敛（字面量 status）----
    if (sql.includes('UPDATE runs SET status=')) {
      const [runId] = params;
      const r = this._run(runId);
      if (r) {
        const before = { status: r.status, hadEndedAt: 'ended_at' in r, ended_at: r.ended_at, hadError: 'error' in r, error: r.error };
        if (sql.includes("'finished'")) r.status = 'finished';
        else if (sql.includes("'queued'")) r.status = 'queued';
        else if (sql.includes("'failed'")) r.status = 'failed';
        if (sql.includes('ended_at')) r.ended_at = Date.now();
        // issue #1302 T7.1：reaper 分支 ② 现在把终态 `error` 当**参数**传（父/子两套文案），
        // 旧写法是 SQL 里的字面量。fake 跟着记下来，判据才能读到 `runs.error`。
        if (sql.includes('error=$2::jsonb') && params[1] != null) r.error = JSON.parse(params[1]);
        if (this._txn) this._txn.undo.push(() => {
          r.status = before.status;
          if (before.hadEndedAt) r.ended_at = before.ended_at; else delete r.ended_at;
          if (before.hadError) r.error = before.error; else delete r.error;
        });
      }
      return { rows: [] };
    }

    // ---- issue #1347 切片 A：messages / events 两条通道（transcript_messages / transcript_events）----
    // 命中即返回（两张通道表的读写面；合并已移到 JS 侧，这里不再需要轮腿回调）。
    const channelHit = handleTranscriptChannelSql(this.channelTables, sql, params);
    if (channelHit) return channelHit;
    // issue #1347 切片 C：折叠通道（loadFolds SELECT / appendFold INSERT+seed 读轮记录；乐观重试无锁）。
    const foldHit = handleTranscriptFoldSql(this.foldTables, sql, params, {
      readRoundRecords: ({ key }) => this.rounds.filter((x) => x.transcript_key === key),
    });
    if (foldHit) return foldHit;

    // ---- session transcript rounds（issue #81 P2：键 = transcript_key，唯一性 = (key, dedup_key)）----
    if (sql.includes('INSERT INTO transcript_rounds') && sql.includes('transcript_key')) {
      // 两条 INSERT 共用同一列清单，但参数个数不同：
      //   · appendRound（transcript-store）实发 5 参 `[key, dedupKey, round, record, messages]`，
      //     SQL 里 `false`/`NULL`（folded / folded_payload）是字面量，不是参数；
      //   · putSessionRound（internal）实发 7 参 `[key, dedupKey, round, record, folded, messages, foldedPayload]`。
      // 旧代码无条件按 7 参解构，会把 appendRound 的 record 当 folded、messages 当 undefined ⇒ JSON.parse 抛。
      let key; let dedupKey; let round; let record; let messages; let folded; let foldedPayload;
      if (params.length === 5) {
        [key, dedupKey, round, record, messages] = params;
        folded = false;
        foldedPayload = null;
      } else {
        [key, dedupKey, round, record, folded, messages, foldedPayload] = params;
      }
      if (this.rounds.some((x) => x.transcript_key === key && x.dedup_key === dedupKey)) return { rows: [] };
      // append_seq = 插入序（真实 schema 由迁移 0016 的序列保证；fake 用同一自增计数器模拟）。
      const seq = ++this._claim;
      this.rounds.push({ transcript_key: key, dedup_key: dedupKey, run_id: null, round, record: JSON.parse(record), folded: folded === true, messages: JSON.parse(messages), folded_payload: foldedPayload ? JSON.parse(foldedPayload) : null, created_at: seq, append_seq: seq });
      return { rows: [{ id: 'sr' + this.rounds.length }] };
    }
    if (sql.includes('FROM transcript_rounds') && sql.includes('WHERE transcript_key = $1 AND dedup_key = $2')) {
      const [key, dedupKey] = params;
      const r = this.rounds.find((x) => x.transcript_key === key && x.dedup_key === dedupKey);
      return { rows: r ? [{ record: r.record, folded: r.folded }] : [] };
    }
    // loadMaxRound（宿主预写行取 round 续点）：`SELECT MAX(round) AS max_round … WHERE transcript_key = $1`。
    // 空 store ⇒ MAX 为 null（与真库同形，appendHostNoticeTurn 据此派生 round=0）。
    if (sql.includes('SELECT MAX(round) AS max_round') && sql.includes('FROM transcript_rounds')) {
      const [key] = params;
      const rounds = this.rounds.filter((x) => x.transcript_key === key).map((x) => Number(x.round));
      return { rows: [{ max_round: rounds.length ? Math.max(...rounds) : null }] };
    }
    if (sql.includes('UPDATE transcript_rounds SET record') && sql.includes('transcript_key')) {
      const [key, dedupKey, record, folded, messages, foldedPayload] = params;
      const r = this.rounds.find((x) => x.transcript_key === key && x.dedup_key === dedupKey);
      if (r) {
        r.record = JSON.parse(record);
        r.folded = folded === true;
        r.messages = JSON.parse(messages);
        r.folded_payload = foldedPayload ? JSON.parse(foldedPayload) : r.folded_payload ?? null;
      }
      return { rows: [] };
    }
    // #189/#195：recallTranscript 的取数面（round 区间 + record/folded_payload 两列，同 append_seq 保序）。
    if (sql.includes('FROM transcript_rounds') && sql.includes('round BETWEEN')) {
      const [runId, from, to] = params;
      const rows = this.rounds
        .filter((x) => x.run_id === runId && x.round >= from && x.round <= to)
        .sort((a, b) => (a.round - b.round)
          || ((a.append_seq ?? a.created_at ?? 0) - (b.append_seq ?? b.created_at ?? 0)))
        .slice(0, 2000)
        .map((x) => ({ round: x.round, record: x.record, folded_payload: x.folded_payload ?? null }));
      return { rows };
    }
    // ---- 评审 #1350 finding 1：`getSessionTranscript` 改走 `transcript-store.js#readLedgerRows` ----
    // 轮腿的 SQL 与引擎 `load()` **同一条**（`SELECT round, dedup_key, record, append_seq`，无 LIMIT、
    // 无 keyset 谓词：跨通道合并后的行序不再是 `(round, append_seq)` 单调，分页在 JS 侧按**行身份**切）。
    // 照 SQL 文本裁决：只有 SQL 里真写了 `NOT EXISTS` + `split_part` 才仿真 #346 的取消过滤——
    // 产品漏写谓词时 fake **不替它兜底**，相应断言当场红。
    // append_seq 是 bigint：真 pg 驱动当**字符串**返回，fake 同口径。
    if (sql.includes('SELECT round, dedup_key, record, append_seq') && sql.includes('FROM transcript_rounds')) {
      const seqOf = (x) => Number(x.append_seq ?? x.created_at ?? 0);
      const cancelledIds = new Set(this.messages
        .filter((m) => m.cancelled_at !== null && m.cancelled_at !== undefined)
        .map((m) => String(m.id)));
      let rows = this.rounds
        .filter((x) => x.transcript_key === params[0])
        .sort((a, b) => (a.round - b.round) || (seqOf(a) - seqOf(b)))
        .map((x) => ({ round: x.round, dedup_key: x.dedup_key, record: x.record, append_seq: String(seqOf(x)) }));
      if (/NOT EXISTS/i.test(sql) && /split_part/i.test(sql) && sql.includes("':input:'")) {
        rows = rows.filter((r) => {
          const dk = String(r.dedup_key ?? '');
          if (!dk.includes(':input:')) return true;
          return !cancelledIds.has(dk.split(':input:')[1] ?? '');
        });
      }
      return { rows, rowCount: rows.length };
    }

    // issue #338：session transcript 读面是**按行**的 `(round, append_seq)` 真 keyset。
    // 规矩：**照 SQL 文本裁决**——谓词写的是行值比较还是只比 round，由 SQL 自己说了算，
    // 不替产品兜底。旧语义分支留着不是「宽容」：恰恰相反，若 fake 只有 keyset 一支，
    // 有人把谓词改回 `AND round > $2` 时 fake 会拿旧参数集硬套 keyset 语义，
    // M1 变异就变成**空操作**（#338 的丢行 bug 在单测里永远复现不出来）。
    // append_seq 是 bigint：真 pg 驱动把它当**字符串**返回，fake 也返回字符串。
    if (sql.includes('SELECT round, record, append_seq FROM transcript_rounds') && sql.includes('transcript_key')) {
      // 种子行可能没有 append_seq（历史测试只填 created_at）⇒ 同排序口径回落，保证全序可比。
      const seqOf = (x) => Number(x.append_seq ?? x.created_at ?? 0);
      const sorted = (rows) => rows
        .sort((a, b) => (a.round - b.round) || (seqOf(a) - seqOf(b)))
        .map((x) => ({ round: x.round, record: x.record, append_seq: String(seqOf(x)) }));
      if (sql.includes('(round, append_seq) > (')) {
        const [key, cursorRound, cursorSeq, limit] = params;
        const cr = Number(cursorRound);
        // 断点比较用 BigInt（真库 append_seq 是 bigint，可能超 Number.MAX_SAFE_INTEGER；
        // Number 比较会把 9007199254740993 和 …992 当相等 ⇒ fake 比真库宽松）。
        const cs = BigInt(cursorSeq);
        return {
          rows: sorted(this.rounds.filter((x) => x.transcript_key === key
            && (x.round > cr || (x.round === cr && BigInt(seqOf(x)) > cs)))).slice(0, limit),
        };
      }
      // #338 之前的形态（`AND round > $2`，3 个参数）：谓词只看 round ⇒ 同 round 的后继行被跳过。
      // 只在产品真的回退时才走到这里（正常路径上一分支就 return 了）。
      const [key, cursorRound, limit] = params;
      return {
        rows: sorted(this.rounds.filter((x) => x.transcript_key === key && x.round > Number(cursorRound)))
          .slice(0, limit),
      };
    }

    // ---- transcript rounds（run 作用域读；session 读分支在前）----
    if (sql.includes('SELECT round, record FROM transcript_rounds')) {
      const [runId, cursor, limit] = params;
      const rows = this.rounds
        .filter((x) => x.run_id === runId && x.round > cursor)
        .sort((a, b) => (a.round - b.round)
          || ((a.append_seq ?? a.created_at ?? 0) - (b.append_seq ?? b.created_at ?? 0)))
        .slice(0, limit)
        .map((x) => ({ round: x.round, record: x.record }));
      return { rows };
    }

    // ---- session 属主校验（fetchSession）----
    if (sql.includes('SELECT id, user_id FROM chat_sessions WHERE id')) {
      const key = params[0];
      const s = this._session(key);
      return { rows: s ? [{ id: s.id, user_id: s.user_id }] : [] };
    }

    // ---- session 引擎 run state / status：已退役（issue #1347 切片 B）----
    // `saveSessionRunState` / `loadSessionRunState` / `loadSessionRunStateStatus` 已从
    // `portal/src/internal.js` 删除（erix-agent 0.42 起引擎不再读写 run-state）⇒ 它们那两条
    // `chat_sessions.engine_run_state{,_status}` 的 fake 分支同批撤；列本身由迁移 `0077` DROP。
    // 退役形状（有效认证 ⇒ 404 not_found）由 `portal/test/http-runstate.test.js` 钉。

    // ---- transcript rounds ----
    if (sql.includes('INSERT INTO transcript_rounds')) {
      const [runId, round, record, folded, messages, foldedPayload] = params;
      if (this.rounds.some((x) => x.run_id === runId && x.round === round)) return { rows: [] };
      this.rounds.push({ run_id: runId, round, record: JSON.parse(record), folded, messages: JSON.parse(messages), folded_payload: foldedPayload ? JSON.parse(foldedPayload) : null });
      return { rows: [{ id: 'r' + this.rounds.length }] };
    }
    if (sql.includes('FROM transcript_rounds WHERE run_id') && sql.includes('AND round')) {
      const [runId, round] = params;
      const r = this.rounds.find((x) => x.run_id === runId && x.round === round);
      return { rows: r ? [{ record: r.record, folded: r.folded }] : [] };
    }

    // ---- runstate snapshot/status（旧 U8′/U9′）：已退役（issue #1347 切片 B）----
    // `saveRunState` / `loadRunState` / `loadRunStateStatus` 已从 `portal/src/internal.js` 删除
    // （erix-agent 0.42 起引擎不再读写 run-state）⇒ 这两条 fake 分支（F2 的单条条件 UPDATE 与
    // `SELECT run_state` 读侧）同批撤。
    // ⚠ **`runs.run_state` 列本身仍在**：claim ticket 分支还在读 `host_max_rounds` /
    //   `host_review_only`（上面那段），`coach-loop.js` 还在写 `host_coach`；U2 `setRunState` 的
    //   markRunning / 终态走的是 `UPDATE runs ... SET status` 那一支，与本段无关。

    // ---- approvals ----
    if (sql.includes('INSERT INTO approvals')) {
      const [runId, toolCallId] = params;
      if (this.approvals.some((a) => a.run_id === runId && a.tool_call_id === toolCallId)) return { rows: [] };
      const a = { id: 'ap' + (this.approvals.length + 1), run_id: runId, tool_call_id: toolCallId, status: 'pending' };
      this.approvals.push(a);
      return { rows: [{ id: a.id }] };
    }
    if (sql.includes('FROM approvals') && sql.includes('LEFT JOIN users')) {
      const id = params[0];
      const a = this.approvals.find((x) => x.id === id);
      return { rows: a ? [a] : [] };
    }

    // ---- tool_calls（issue #283）----
    // ⚠ **谓词从 SQL 文本里解析，不是写死行为**（ 的教训：fake 必须模拟真库约束，
    // 否则「幂等 / 不擦写」这类性质在单测里结构上不可能被发现）：
    //   * INSERT 走 `ON CONFLICT (run_id, call_id) DO NOTHING`（UNIQUE 在真库里存在）；
    //   * `call_id` NOT NULL ⇒ 给空就报 23502（与真库同形，不许静默吞）；
    //   * UPDATE 的 `AND duration_ms IS NULL` / `AND result_digest IS NULL` 守卫从 SQL 里读：
    //     把产品代码里的守卫删掉，本 fake 就会**真的**把已写值擦成 NULL ⇒ 变异测试必须红。
    if (sql.includes('INSERT INTO tool_calls')) {
      const [runId, callId, round, name, input] = params;
      if (typeof callId !== 'string' || callId === '') {
        throw Object.assign(new Error('null value in column "call_id" of relation "tool_calls" violates not-null constraint'), { code: '23502' });
      }
      if (this.toolCalls.some((x) => x.run_id === runId && x.call_id === callId)) return { rows: [], rowCount: 0 };
      this.toolCalls.push({
        run_id: runId, call_id: callId,
        round: round ?? 0, name: name ?? '', input: input ? JSON.parse(input) : {},
        duration_ms: null, result_digest: null, judged: false, approved: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('UPDATE tool_calls')) {
      const [runId, callId, durationMs, digest] = params;
      const guardDuration = /duration_ms\s+IS\s+NULL/i.test(sql);
      const guardDigest = /result_digest\s+IS\s+NULL/i.test(sql);
      let touched = 0;
      for (const row of this.toolCalls) {
        if (row.run_id !== runId || row.call_id !== callId) continue;
        if (guardDuration && row.duration_ms !== null) continue;
        if (guardDigest && row.result_digest !== null) continue;
        row.duration_ms = durationMs === undefined ? null : durationMs;
        row.result_digest = digest === undefined ? null : digest;
        touched += 1;
      }
      return { rows: [], rowCount: touched };
    }
    if (sql.includes('FROM tool_calls')) {
      const [runId, callId] = params;
      return { rows: this.toolCalls.filter((x) => (runId === undefined || x.run_id === runId)
        && (callId === undefined || x.call_id === callId)) };
    }

    // ---- usage_ledger ----
    if (sql.includes('INSERT INTO usage_ledger')) {
      this.usage.push(params);
      return { rows: [] };
    }

    // ---- messages assistant final_text 读取（M4：终态幂等比对）----
    if (sql.includes('FROM messages') && sql.includes("role = 'assistant'") && sql.includes('ORDER BY seq DESC')) {
      const [runId] = params;
      const m = [...this.messages].filter((x) => x.run_id === runId && x.role === 'assistant').sort((a, b) => b.seq - a.seq)[0];
      return { rows: m ? [{ content: m.content }] : [] };
    }

    // ---- messages assistant 回写（role 为字面量 'assistant'）----
    // P3 PR②b B2：写侧不再把正文当参数（`content` 恒为空串字面量），故从 SQL 文本里取该字面量——
    // 测试因此能钉住「新行 content = ''」；将来若回到写正文，正则取不到而是 undefined，用例自会红。
    if (sql.includes('INSERT INTO messages')) {
      const [sessionId, runId, seq] = params;
      const content = sql.match(/'assistant',\s*'([^']*)'/)?.[1];
      this.messages.push({ id: 'm' + (this.messages.length + 1), session_id: sessionId, run_id: runId, seq, role: 'assistant', content });
      return { rows: [] };
    }

    // ---- application_releases 的评审终态回写（PR #1403 BLOCKER-2）----
    // 自守卫（`precheck_run_id = $1 AND status = 'pending_precheck'`）从 SQL 里读：把守卫删了 fake
    // 就会真的覆盖已裁决的行 ⇒ 变异测试必红。
    if (sql.includes('UPDATE application_releases') && sql.includes('WHERE precheck_run_id = $1')) {
      const note = sql.includes('precheck_note = $2') ? params[1] : null;
      const toStatus = /SET status = 'pending_approval'/.test(sql) ? 'pending_approval' : 'precheck_failed';
      const guardOpen = sql.includes("AND status = 'pending_precheck'");
      const r = this.releases.find((x) => x.precheck_run_id === params[0] && (!guardOpen || x.status === 'pending_precheck'));
      if (!r) return { rows: [], rowCount: 0 };
      r.status = toStatus;
      r.precheck_note = note;
      return { rows: [{ id: r.id, application_id: r.application_id, commit_sha: r.commit_sha, precheck_attempts: r.precheck_attempts ?? 0 }], rowCount: 1 };
    }
    // 只认这条查询自己的**别名**（`AS reviewer_user_id`）：`fetchRun` 用的是同一张 JOIN，按 JOIN 文本
    // 匹配会把它一起吃掉（换行会让字面串不匹配，那种「碰巧对」的匹配下次重构就静默失效）。
    if (sql.includes('AS reviewer_user_id')) {
      const run = this._run(params[0]);
      const ses = run ? this._session(run.session_id) : null;
      return { rows: ses ? [{ reviewer_user_id: ses.user_id }] : [] };
    }
    if (sql.includes('UPDATE application_issues')) return { rows: [], rowCount: 0 };
    if (sql.includes('INSERT INTO application_issues')) {
      this.issues.push({ id: params[0], application_id: params[1], title: params[2], body_md: params[3], line_key: params[4], created_by: params[5], created_by_kind: params[6] });
      return { rows: [], rowCount: 1 };
    }

    // ---- audit ----
    if (sql.includes('INSERT INTO audit_log')) {
      this.auditLog.push(params);
      return { rows: [] };
    }

    return { rows: [] };
  }

  async connect() {
    const pool = this;
    return {
      query: (sql, params) => pool.query(sql, params),
      release() {},
    };
  }

  async end() {}
}

/** 便捷构造：一套最小可认领的 run 现场。 */
export function seedClaimable({ userId = 'u1', containerId = 'c1', runId = 'run1', sessionId = 's1', projectId = 'p1', token = 'tok_plain', bindings = [] } = {}) {
  const pool = new FakeInternalPool({
    users: [{ id: userId, login: 'alice', display_name: 'Alice', email: 'alice@example.test', status: 'active' }],
    containers: [{ id: containerId, user_id: userId, status: 'running', fde_name: 'alice', container_name: 'fde-alice' }],
    // #1345：容器令牌唯一真值 = api_tokens(kind='container')——种一条使 authenticateContainer 能认。
    apiTokens: [{ id: 'at-claim', user_id: userId, container_id: containerId, token_hash: hashToken(token), kind: 'container', revoked_at: null }],
    projects: [{ id: projectId, name: 'proj1', root_path: '~/projects/proj1' }],
    // #1081：会话不再带 `model` 列（派生自下面的绑定行）⇒ 种子行不再放 `model`，免人误读。
    sessions: [{ id: sessionId, user_id: userId, project_id: projectId, cwd: '~/projects/proj1', last_seq: 0 }],
    runs: [{ id: runId, session_id: sessionId, status: 'queued', trigger_kind: 'user_send' }],
    queue: [{ id: 'q1', run_id: runId, container_id: containerId, status: 'pending', attempts: 0, max_attempts: 3, created_at: 1 }],
    messages: [{ id: 'm1', run_id: runId, session_id: sessionId, role: 'user', content: 'hello', seq: 1, attachments: [] }],
    llm: { bindings },
  });
  return { pool, userId, containerId, runId, sessionId, projectId, token };
}
