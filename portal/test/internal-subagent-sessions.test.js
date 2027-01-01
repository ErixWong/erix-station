// issue #1288（docs/design/subagent-sessions.md）：`POST /api/internal/subagent-sessions` 的语义面。
//
// 这里测的是「一次派生到底写了什么」：三条 INSERT 必须同事务、子的三元组必须能过后续 fencing、
// 重入必须回到**同一个** claim_token。这些都不是能从别的测试里推出来的：
//   · `migrations.test.js` 只管 DDL 形状；
//   · `http.js` 那条路由只是转发（它没有真 Postgres，测不出租约/归属的组合）。
// 假池是**本文件自带**的（`fake-internal-pool.js` 的 `connect()` 只共享 `query`，我要的是
// 事务语句序列与按语句分流，硬套反而看不清）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSubagentSession, heartbeat, InternalError } from '../src/internal.js';
import { getSession } from '../src/sessions.js';
import { seedClaimable } from './fake-internal-pool.js';
// #1347 切片 A：本文件不碰 messages/events 通道 ⇒ 那两条 SQL 回落成空表（判据在 transcript-store.test.js）。
import { emptyChannelBranch, createChannelHandler } from './fake-transcript-channels.js';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '22222222-2222-4222-8222-222222222222';
const CONTAINER = '33333333-3333-4333-8333-333333333333';
const PARENT_SESSION = '44444444-4444-4444-8444-444444444444';
const PARENT_RUN = '55555555-5555-4555-8555-555555555555';
const CHILD_UUID = '66666666-6666-4666-8666-666666666666';
const CHILD_RUN = `sub-${CHILD_UUID}`;
const PARENT_CLAIM = 'parent-claim-token';

/** 最小可用假池：按语句文本分流 + 记录事务语句序列（顺序断言是这里的重点，不是装饰）。 */
class Pool {
  constructor({ sessions = [], runs = [], leases = [], childSessions = [], childRows = [], parentSessionMissing = false,
    platformPromptRow, platformPromptThrows, fdeGitHost, parentRunStatus, inputTextReadFails,
    compensationThrows, compensationNoRow, compensateWhileCancelling, connectThrowsAt } = {}) {
    this.parentSessionMissing = parentSessionMissing;
    this._channel = createChannelHandler();   // #261231-09：真通道腿（pending 写 events 行）
    this.sessions = sessions;   // chat_sessions 行
    this.runs = runs;           // runs 行
    this.leases = leases;       // run_queue 行（父租约）
    this.childSessions = new Set(childSessions.map((x) => (typeof x === 'string' ? x : x.id)));
    // 重放归属核对（评审 #7）用的既有子会话行：默认给「**确实是这个父生的**」那一套，
    // 需要测「uuid 撞上别人的行」时由 `childRows` 覆盖（传对象即可整行替换）。
    this.childRows = new Map();
    for (const entry of [...childSessions, ...childRows]) {
      if (entry && typeof entry === 'object' && entry.missing === true) {
        // `missing: true` = 「主键撞得上，但归属行读不到」（并发删行的那一格）：先登记的合成行被抹掉。
        this.childRows.delete(entry.id);
        continue;
      }
      const row = typeof entry === 'string'
        ? { kind: 'subagent', user_id: USER, parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN }
        : entry;
      this.childRows.set(typeof entry === 'string' ? entry : entry.id, row);
    }
    this.insertedRuns = [];
    this.insertedQueue = [];
    // issue #1300：子的消息锚点行 / transcript 行 / seq 起点 / 子 model（= 假池给的「会话属主绑定出的模型名」）
    this.insertedMessages = [];
    this.transcript = [];
    this.lastSeq = 0;
    this.childModel = 'claude-sonnet-4';
    // issue #1300 补口：平台提示词那一行（默认给一段非空正文 + judge/摘要器，让子 ticket 的
    // `agents_md`/`engine_prompts` 真能渲染出来）与 git host。置 null / throws 即测降级。
    this.platformPromptRow = platformPromptRow === undefined
      ? { agents_md_override: '平台约定正文：先读仓再动手。', title_prompt: '', coach_judge_prompt: '',
        engine_judge_prompt_system: 'JUDGE_SYS', engine_judge_prompt_intro: 'JUDGE_INTRO',
        engine_judge_prompt_instruction: 'JUDGE_INSTR', engine_judge_prompt_direction: 'JUDGE_DIR',
        engine_judge_prompt_appendix: 'JUDGE_APPX', summarizer_prompt_system: 'SUM_SYS',
        summarizer_prompt_guide: 'SUM_GUIDE' }
      : platformPromptRow;
    this.platformPromptThrows = platformPromptThrows === true;
    this.fdeGitHost = fdeGitHost ?? null;
    // 评审 cp-2612261654 P1：父 run 状态在**不同语句的快照里可以不同**（`stopSession` 在两句之间
    // 提交 `cancelling` 但仍留租约）。钩子按阶段求值，阶段集合与实现对齐（不多不少）：
    //   `'gate'`       —— 事务内那道父 run JOIN 队列行的复核；
    //   `'insert'`     —— 子会话 INSERT 自己的谓词；
    //   `'precommit'`  —— 事务内的状态复核（建路径 COMMIT 前、以及 0 行分支那两次）；
    //   `'postcommit'` —— 事务外（COMMIT 之后）的状态复核，防线 3。
    // 缺省不设钩子 ⇒ 从 `runs` 夹具取（既有用例因此一字不改）。
    this.parentRunStatus = parentRunStatus;
    // 小项①：让「锚点在但取文读不到」可造（`fetchInputTextByMessageId` 返回 null）。
    this.inputTextReadFails = inputTextReadFails === true;
    this.compensationThrows = compensationThrows === true;
    // issue #1302 T7.1：造「子已被别人收掉」⇒ 补偿的 `UPDATE … WHERE status='running'` 命中 0 行。
    this.compensationNoRow = compensationNoRow === true;
    // issue #1302 D2（评审 cp-2612262214）：补偿前子已被级联停止标成 `cancelling` 的交错。
    this.compensateWhileCancelling = compensateWhileCancelling === true;
    // P2（评审 cp-2612261730）：让「取连接」这一步自己失败（池耗尽 / 连接报错都发生在 connect() 上）。
    // 按第几次 `connect()` 抛：主流程占第 1 次，补偿的第 2 次才是要害（放 try 外就会 500）。
    this.connectThrowsAt = connectThrowsAt ?? 0;
    this.connects = 0;
    this.lastDequeuedToken = undefined;
    this.txLog = [];
    this.sqlLog = [];
    this.snapshots = [];
    // 事务内/外是区分「提交前复核」与「提交后复核」的唯一根据（两处发的是**同一条** SELECT），
    // 所以在事务语句那里跟住它，而不是靠调用点各自报阶段。
    this.inTx = false;
  }

  /** 事务开始时的写入面快照（ROLLBACK 要能吐干净）。 */
  snapshot() {
    return {
      runs: this.insertedRuns.length,
      queue: this.insertedQueue.length,
      messages: this.insertedMessages.length,
      transcript: this.transcript.length,
      childSessions: [...this.childSessions],
      childRows: [...this.childRows.entries()],
      lastSeq: this.lastSeq,
    };
  }

  restore(snap) {
    this.insertedRuns.length = snap.runs;
    this.insertedQueue.length = snap.queue;
    this.insertedMessages.length = snap.messages;
    this.transcript.length = snap.transcript;
    this.childSessions = new Set(snap.childSessions);
    this.childRows = new Map(snap.childRows);
    this.lastSeq = snap.lastSeq;
  }

  /** 夹具给定的父 run 状态（按阶段）；没给 ⇒ `undefined`，由调用点回落到 `runs` 夹具行。 */
  statusFor(phase) {
    if (this.parentRunStatus === undefined) return undefined;
    return typeof this.parentRunStatus === 'function'
      ? this.parentRunStatus(phase)
      : this.parentRunStatus;
  }

  async query(sql, params = []) {
    this.sqlLog.push(sql.replace(/\s+/g, ' ').trim());
    // issue #1300 起新加的处理器用**空白归一后**的文本分流（多行 SQL 拆断了字面量，
    // 拿原文 `includes` 会隔行失效）；既有处理器仍按原文匹配（不动它们）。
    const q = sql.replace(/\s+/g, ' ').trim();
    // ① `fetchRun`：父 run + 属主（internal.js 的既有辅助，判据在它自己的测试里）
    if (sql.includes('FROM runs r') && sql.includes('JOIN chat_sessions s ON s.id = r.session_id')
      && sql.includes('WHERE r.id = $1')) {
      const run = this.runs.find((r) => r.id === params[0]);
      if (!run) return { rows: [] };
      const s = this.sessions.find((x) => x.id === run.session_id);
      return { rows: [{ ...run, user_id: s?.user_id, project_id: s?.project_id ?? null }] };
    }
    // ② `assertClaimToken`：父租约（`lease_until > now()` 由夹具的行决定）
    if (sql.includes('FROM run_queue WHERE run_id = $1 AND lease_until > now()')) {
      const q = this.leases.find((x) => x.run_id === params[0] && x.unexpired !== false);
      return { rows: q ? [{ claim_token: q.claim_token, status: q.status }] : [] };
    }
    // ③ 父会话（继承源）
    if (sql.includes('SELECT id, user_id, project_id, cwd, kind FROM chat_sessions WHERE id = $1')) {
      if (this.parentSessionMissing === true) return { rows: [] };
      const s = this.sessions.find((x) => x.id === params[0]);
      return { rows: s ? [s] : [] };
    }
    // ③b 重放的归属核对：撞的是主键，主键只证明 uuid 存在，不证明它是这个父生的 ⇒ 必须回读这一行
    if (sql.includes('SELECT kind, user_id, parent_session_id, parent_run_id FROM chat_sessions WHERE id = $1')) {
      const row = this.childRows.get(params[0]);
      return { rows: row ? [{ id: params[0], ...row }] : [] };
    }
    // ④ 子会话插入（`INSERT ... SELECT ... WHERE EXISTS (父租约) ON CONFLICT (id) DO NOTHING`）
    // 评审 261226-07：父租约是**本语句自己的谓词**（不是另发一条锁查询），所以这里要先判 EXISTS；
    // 不成立就是 0 行（随后 assertClaimToken 抛 409 lease_lost）。
    if (sql.includes('INSERT INTO chat_sessions')) {
      if (sql.includes('WHERE EXISTS (SELECT 1 FROM run_queue')) {
        const leaseOk = this.leases.some((x) => x.run_id === params[6] && x.unexpired !== false
          && x.claim_token === params[7]);
        if (!leaseOk) return { rows: [] };
        // ④b 评审 cp-2612261654 P1：谓词里现在多了父 run 状态（与租约同一快照）。
        // ⚠ 不硬编码「看到 JOIN 就过滤」：可派生集合从 SQL 文本里**解析**，再拿夹具状态求值；
        //   解析不到就抛（fence 被撤或 SQL 改形都要假池先红，不能默默放行）。
        if (q.includes('JOIN runs r ON r.id = q.run_id')) {
          if (!/(?:q\.)?lease_until > now\(\)/.test(q)) {
            throw new Error('子会话 INSERT 谓词里没有租约条件了（SQL 改形？）');
          }
          const clause = q.match(/r\.status IN \(([^)]*)\)/);
          if (!clause) {
            throw new Error("子会话 INSERT 谓词里没有 r.status IN (…) —— 取消 fence 的语句防线被撤了");
          }
          const allowed = clause[1].split(',').map((x) => x.trim().replace(/^\s*'|'\s*$/g, ''));
          const st = this.statusFor('insert')
            ?? this.runs.find((r) => r.id === params[6])?.status ?? 'running';
          if (!allowed.includes(st)) return { rows: [] };
        }
      }
      if (this.childSessions.has(params[0])) return { rows: [] };
      this.childSessions.add(params[0]);
      // 插入成功 ⇒ 按**这条 INSERT 自己写的值**记下归属（参数序：id, user_id, project_id, cwd,
      // parent_session_id, parent_run_id）。不记的就是「同一个池里第二次调用被当成别人的行」那种假红。
      this.childRows.set(params[0], {
        kind: 'subagent', user_id: params[1], parent_session_id: params[4], parent_run_id: params[5],
      });
      return { rows: [{ id: params[0] }] };
    }
    // ④c 取消 fence 防线 2/3 的状态复核（同一条 SELECT 在事务内与事务外各发一次）：
    // 事务内 = 提交前复核（`precommit`），事务外 = 提交后复核（`postcommit`）。
    if (q.includes('SELECT r.status FROM runs r WHERE r.id = $1')) {
      const run = this.runs.find((r) => r.id === params[0]);
      if (!run) return { rows: [] };
      return { rows: [{ status: this.statusFor(this.inTx ? 'precommit' : 'postcommit') ?? run.status }] };
    }
    // ⑤ 重入回读：子会话已有 run/queue ⇒ 回同一个 claim_token。
    // issue #1300：这一条现在还要带 run 状态（幂等判据③）、model（进 ticket）与 task 锚点
    // （幂等判据①），故不能再用「逐字拼在一行」的旧特征串——改成按表名 + 谓词分流。
    if (q.includes('FROM runs r JOIN run_queue q ON q.run_id = r.id') && q.includes('WHERE r.session_id = $1')) {
      const rows = this.insertedRuns
        .filter((r) => r.session_id === params[0])
        .map((r) => {
          const queue = this.insertedQueue.find((x) => x.run_id === r.id);
          if (!queue) return null;
          const input = this.transcript.find((t) => t.transcript_key === params[0]
            && String(t.dedup_key).includes(':input:'));
          // #261231-09（方案 C）：无 `:input:` 轮行时，从 events 通道的 pending 行取 messageId（与真 SQL 同口径）。
          let taskMessageId = input ? String(input.dedup_key).split(':input:')[1] : null;
          if (taskMessageId == null) {
            // 忠实建模修好的 SQL（#261231-09 评审 cp-2701011020）：`ORDER BY e.append_seq ASC LIMIT 1` = 取最早 pending。
            const ev = this._channel.tables.events
              .filter((e) => e.transcript_key === String(params[0]) && e.kind === 'input-pending')
              .sort((a, b) => (a.append_seq ?? 0) - (b.append_seq ?? 0))[0];
            if (ev) taskMessageId = String(ev.event_key).replace(/^input-pending:/, '');
          }
          return {
            run_id: r.id,
            run_status: r.status ?? 'running',
            model: r.model ?? null,
            queue_id: queue.id ?? 'queue-row-1',
            claim_token: queue.claim_token,
            lease_until: queue.lease_until,
            task_message_id: taskMessageId,
          };
        })
        .filter(Boolean);
      return { rows };
    }
    // ⑥ 子 run
    if (q.includes('INSERT INTO runs (id, session_id, status, trigger_kind,')) {
      const row = {
        id: params[0], session_id: params[1], status: 'running', trigger_kind: 'subagent',
        // issue #1303 T10 评审 P1-1：body 的 background 必须落到**子 run 行**（outbox 写侧就看这一列）
        background: params[3] ?? false,
        // 假池不跑 `fde_active_binding_model_name_sql` 那个子查询，按测试给的值回（RETURNING 那列）。
        model: this.childModel ?? null,
      };
      this.insertedRuns.push(row);
      return { rows: [{ id: row.id, model: row.model }], rowCount: 1 };
    }
    // ⑦ 已认领的子队列行（SQL 里是 `$1, $2, $2, $3` ⇒ 只有 3 个参：run_id / container_id / claim_token）
    if (q.includes('INSERT INTO run_queue (run_id, container_id, owner_container_id')) {
      const row = {
        run_id: params[0], container_id: params[1], owner_container_id: params[1],
        claim_token: params[2], status: 'claimed', attempts: 1, max_attempts: 1,
        lease_until: new Date(Date.parse('2026-01-01T00:01:30Z')),
      };
      this.insertedQueue.push(row);
      return { rows: [{ id: `queue-of-${params[0]}`, claim_token: params[2], lease_until: row.lease_until }] };
    }
    // ⑦b 防线 3 的补偿（提交后复核发现父不可派生 ⇒ 收掉刚建的子）：两条 UPDATE 的写法照
    // `sessions.js#stopSession` 的出队口径，假池把内存行改成同样的样子，用例才能断言「真收掉了」。
    if (q.includes('UPDATE runs') && q.includes("SET status = 'failed'")
      && q.includes('parent_run_not_active_after_child_commit')) {
      if (this.compensationThrows === true) throw new Error('compensation update exploded');
      if (this.compensationNoRow === true) return { rows: [], rowCount: 0 }; // 已被 reaper/worker 收掉
      const run = this.insertedRuns.find((r) => r.id === params[0]);
      // D2（评审 cp-2612262214）：造「级联停止已抢先把子标成 cancelling」的交错。
      if (this.compensateWhileCancelling === true && run && run.status === 'running') run.status = 'cancelling';
      // ⚠ 先态闸门**按 SQL 文本**定（不拿假池自己的规则兼容产品）：SQL 只捞 `status = 'running'`
      // 时，一条 `cancelling` 的子就是命中 0 行——产品不放宽 WHERE，D2 用判据就红在这里。
      const acceptsCancelling = /status IN \(\s*'running',\s*'cancelling'\s*\)/.test(q);
      const hit = run && (run.status === 'running' || (acceptsCancelling && run.status === 'cancelling'));
      if (!hit) return { rows: [], rowCount: 0 };
      run.status = 'failed';
      run.error = JSON.parse(params[1]);
      run.termination = { reason: 'aborted', detail: 'parent_run_not_active_after_child_commit' };
      run.ended_at = new Date();
      // issue #1302 T7.1：产品的 `RETURNING` 现在多取 `session_id`（子的 seq 轴在子会话上），
      // 假池照真库一样把它回出去（`status_after` 同理：`RETURNING` 回的是**新**列）。
      return { rows: [{ id: run.id, session_id: run.session_id, status_after: 'failed' }], rowCount: 1 };
    }
    if (q.includes('UPDATE run_queue') && q.includes("SET status = 'cancelled'")) {
      const queue = this.insertedQueue.find((x) => x.run_id === params[0]);
      if (queue) {
        // 记下被清掉的 token：它就是并发重放会拿到的那个值，N21 拿它再做一次写者动作。
        this.lastDequeuedToken = queue.claim_token;
        // ⚠ 逐列**按 SQL 文本求值**（评审 cp-2612261741）：原先拿 `claim_token = NULL` 当分流门，
        //   撤掉实现里那一行赋值会让整条分流不命中 ⇒ 测试在 heartbeat 之前就挂（假红，什么也没证明）。
        //   现在门只认「这是出队 UPDATE」，每列清不清由文本决定 ⇒ 撤掉哪个赋值，就只影响哪一列。
        const clears = (re) => re.test(q);
        if (clears(/status\s*=\s*'cancelled'/)) queue.status = 'cancelled';
        if (clears(/claim_token\s*=\s*NULL/)) queue.claim_token = null;
        if (clears(/owner_container_id\s*=\s*NULL/)) queue.owner_container_id = null;
        if (clears(/lease_until\s*=\s*NULL/)) queue.lease_until = null;
        if (clears(/claimed_at\s*=\s*NULL/)) queue.claimed_at = null;
      }
      // issue #1302 T7.1：补偿的出队语句现在 `RETURNING attempts`（合成 run_end 的 `attempt` 取真值）。
      return { rows: queue ? [{ attempts: queue.attempts }] : [], rowCount: queue ? 1 : 0 };
    }
    // issue #1302 T7.1：补偿同事务合成的 `run_end`（以前本假池把它当「旁路读」吐空集 ⇒ 写没写看不见）。
    if (q.includes('INSERT INTO run_events')) {
      const [run_id, session_id, seq, client_event_id, payloadJson] = params;
      (this.runEvents ??= []).push({ run_id, session_id, seq, client_event_id, type: 'run_end', payload: JSON.parse(payloadJson) });
      return { rows: [{}], rowCount: 1 };
    }
    // ⑦c issue #1300 判据 N21：把补偿后的子交给**真实写者路径**（`heartbeat`）验 fence。
    // 只需要 heartbeat 自己那四条语句的最小分流；语义与真库一致：token 不匹配 / 租约不在 ⇒ 不续。
    if (q.includes('UPDATE containers')) return { rows: [] };
    if (q.includes('SELECT claim_token, status, lease_until FROM run_queue WHERE run_id = $1')) {
      const queue = this.insertedQueue.find((x) => x.run_id === params[0]);
      return { rows: queue ? [{ claim_token: queue.claim_token, status: queue.status, lease_until: queue.lease_until }] : [] };
    }
    if (q.includes('UPDATE run_queue SET lease_until = now() + interval')
      && q.includes('AND claim_token = $2 AND lease_until > now()')) {
      const queue = this.insertedQueue.find((x) => x.run_id === params[0]);
      const okLease = queue && queue.claim_token === params[1]
        && new Date(queue.lease_until).getTime() > Date.now();
      if (!okLease) return { rows: [] };
      queue.lease_until = new Date(Date.now() + 90_000);
      return { rows: [{ lease_until: queue.lease_until }] };
    }
    // 心跳尾部的 LiteLLM 投影（`llm.js#getFdeLlmHeartbeatModels`）：本用例只关心 fence，给空投影。
    if (q.includes('SELECT main_model_id, main_model_name, embedding_model_id')) return { rows: [] };
    if (q.includes('SELECT id FROM runs WHERE id = ANY($1::uuid[])')) {
      return { rows: this.insertedRuns.filter((r) => params[0].includes(r.id) && r.cancel_requested_at) };
    }
    // ⑧ issue #1300：容量兜底的 advisory lock（按父 run）
    if (q.includes('pg_advisory_xact_lock(hashtext($1))')) return { rows: [{ pg_advisory_xact_lock: null }] };
    // ⑨ issue #1300：事务内的父 run 复核（父 run JOIN 父队列行：owner_container_id / status / review_only）
    if (q.includes('FROM runs r JOIN run_queue q ON q.run_id = r.id') && q.includes('WHERE r.id = $1')) {
      const run = this.runs.find((x) => x.id === params[0]);
      const lease = this.leases.find((x) => x.run_id === params[0]);
      if (!run || !lease) return { rows: [] };
      return {
        rows: [{
          // 钩子给定时以它为准（否则 'gate' 阶段就是死代码）；没给则照夹具行。
          status: this.statusFor('gate') ?? run.status,
          owner_container_id: lease.owner_container_id ?? CONTAINER,
          review_only: run.review_only ?? null,
        }],
      };
    }
    // ⑩ issue #1300：数子（口径 = 已提交的子会话行；本假池按登记的归属行算，含刚插的那条）
    if (q.includes('COUNT(*)::int AS children FROM chat_sessions WHERE parent_run_id = $1')) {
      const children = [...this.childRows.values()].filter((r) => r.parent_run_id === params[0]).length;
      return { rows: [{ children }] };
    }
    // ⑪ issue #1300：seq 分配器（`seq.js#allocSeq`）
    if (q.includes('UPDATE chat_sessions SET last_seq = last_seq + 1')) {
      this.lastSeq = Number(this.lastSeq ?? 0) + 1;
      return { rows: [{ last_seq: this.lastSeq }] };
    }
    // ⑫ issue #1300：子的首条用户消息锚点行（`content` 恒空串，正文真相在 transcript）
    if (q.includes('INSERT INTO messages (session_id, seq, role, content, attachments)')) {
      const row = {
        id: `msg-of-${params[0]}`, session_id: params[0], seq: params[1], role: 'user',
        content: '', attachments: JSON.parse(params[2]), run_id: null, created_at: new Date(),
      };
      this.insertedMessages.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (q.includes('UPDATE messages SET run_id = $2 WHERE id = $1')) {
      const row = this.insertedMessages.find((m) => m.id === params[0]);
      if (row) row.run_id = params[1];
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    // ⑬ issue #1300：`appendUserInputTurn` 的三根探针 + 落盘（与 `transcript-store.js` 同一套 SQL）
    if (q.includes('SELECT record FROM transcript_rounds WHERE transcript_key = $1 AND dedup_key = $2')) {
      const row = this.transcript.find((t) => t.transcript_key === params[0] && t.dedup_key === params[1]);
      return { rows: row ? [{ record: row.record }] : [] };
    }
    if (q.includes('SELECT MAX(round) AS max_round FROM transcript_rounds')) {
      const rounds = this.transcript.filter((t) => t.transcript_key === params[0]).map((t) => t.round);
      return { rows: [{ max_round: rounds.length > 0 ? Math.max(...rounds) : null }] };
    }
    // `fetchInputTextByMessageId` 的点查（带 `folded` 列，与下面那根幂等探针分得开）——必须排在
    // 通用 `SELECT round, dedup_key, record` 分支之前，否则 `inputTextReadFails` 永远不被走到（N16）。
    if (q.includes('SELECT round, dedup_key, record, folded, created_at FROM transcript_rounds')) {
      if (this.inputTextReadFails === true) return { rows: [] }; // 小项①：锚点在、取文读不到
      const row = this.transcript.find((t) => t.transcript_key === params[0] && t.dedup_key === params[1]);
      return { rows: row ? [{ round: row.round, dedup_key: row.dedup_key, record: row.record, folded: false, created_at: new Date() }] : [] };
    }
    if (q.includes('SELECT round, dedup_key, record') && q.includes('FROM transcript_rounds')) {
      return {
        rows: this.transcript.filter((t) => t.transcript_key === params[0])
          .map((t) => ({ round: t.round, dedup_key: t.dedup_key, record: t.record })),
      };
    }
    if (q.includes('INSERT INTO transcript_rounds')) {
      const record = JSON.parse(params[3]);
      const row = {
        transcript_key: params[0], dedup_key: params[1], round: params[2], record,
      };
      this.transcript.push(row);
      return { rows: [{ id: this.transcript.length }], rowCount: 1 };
    }
    // ⑭ issue #1300 N11：只跑「子会话可读」那一条读链（`sessions.js#getSession`）时需要的读面。
    // 只为这一条用例开（`sessionReadMode`），其余用例仍走「未登记即抛」——那个抛错是本事，不能改成兵底。
    if (this.sessionReadMode === true) {
      if (q.includes('FROM chat_sessions s') && q.includes('WHERE s.id = $1')) {
        // fetchSession：子会话行（kind/父指针/状态）
        const child = this.childRows.get(params[0]);
        if (!child) return { rows: [] };
        return {
          rows: [{
            id: params[0], user_id: child.user_id ?? USER, project_id: 'p1', cwd: '~/projects/demo',
            title: '', title_source: 'auto', bound_model_name: this.childModel ?? null,
            status: 'active', last_seq: this.lastSeq, origin: 'human',
            kind: child.kind ?? 'subagent', parent_session_id: child.parent_session_id ?? PARENT_SESSION,
            parent_run_id: child.parent_run_id ?? PARENT_RUN, message_count: this.insertedMessages.length,
          }],
        };
      }
      if (q.includes('FROM messages WHERE')) {
        // 锚点两条（带分页的那条 + userAnchors）：把手上的锚点行整形状回出去
        const limit = q.includes('ORDER BY seq DESC') ? Number(params[1]) : Infinity;
        const rows = this.insertedMessages
          .filter((m) => m.session_id === params[0])
          .sort((a, b) => (q.includes('ORDER BY seq DESC') ? b.seq - a.seq : a.seq - b.seq))
          .slice(0, limit === Infinity ? undefined : limit)
          .map((m) => ({
            id: m.id, run_id: m.run_id, seq: m.seq, role: m.role, content: null, synthetic: false,
            attachments: m.attachments, cancelled_at: null, created_at: m.created_at,
            anchor_text: m.content,
          }));
        return { rows };
      }
      if (q.includes('FROM transcript_rounds WHERE transcript_key = $1')) {
        const rows = this.transcript
          .filter((t) => t.transcript_key === params[0])
          .map((t) => ({ run_id: null, round: t.round, dedup_key: t.dedup_key, record: t.record, created_at: new Date() }));
        return { rows };
      }
      if (q.includes('FROM runs WHERE session_id = $1 AND status IN')) {
        const rows = this.insertedRuns
          .filter((r) => r.session_id === params[0] && (r.status ?? 'running') === 'running')
          .map((r) => ({ id: r.id, status: r.status ?? 'running' }));
        return { rows };
      }
      // #261231-09（方案 C）：messages / events 两条通道先走真仿真（不能被下面的「旁路读空集」
      // 默认吞掉——那会让 pending 写入被误读成 vanishing 冲突）。run_events 等非通道旁路才回空集。
      const chanInner = this._channel.handle(sql, params);
      if (chanInner) return chanInner;
      // 其余都是诊断/事件类的旁路读（run_events 等）：空集就是它们的合法答案。
      return { rows: [] };
    }
    // ⑮ issue #1300 补口：子 ticket 的宿主级提示词渲染（与 claim 同一入口）会发两条读：
    //   `FROM platform_prompts`（一行兼 feeds agents_md 与 engine_prompts）与 FDE 托管 git host。
    //   旧模式（不带 task）根本不渲染 ⇒ 这两条分流对旧用例是惰的。
    if (/\bFROM platform_prompts\b/i.test(q)) {
      if (this.platformPromptThrows === true) throw new Error('platform_prompts read exploded');
      const row = this.platformPromptRow;
      return { rows: row ? [{ updated_at: null, updated_by: null, ...row }] : [] };
    }
    if (/\bFROM users u\b[\s\S]*\bfde_git_accounts\b/i.test(q)) {
      return { rows: this.fdeGitHost ? [{ base_url: this.fdeGitHost }] : [] };
    }
    // #261231-09（方案 C）：小项①——取文读不到时，**连 events pending 兑底也屏蔽**（否则 N16 会从 pending 行读到正文）。
    if (this.inputTextReadFails === true && /FROM transcript_events WHERE transcript_key = \$1 AND event_key = \$2/i.test(q)) {
      return { rows: [] };
    }
    // #1347 切片 A / #261231-09：messages / events 两条通道走真仿真（预写走 pending ⇒ 写 events 行，
    // emptyChannelBranch 会把一次正常写入误读成 vanishing 冲突）。
    const channelBranch = this._channel.handle(sql, params);
    if (channelBranch) return channelBranch;
    throw new Error(`假池未登记的语句：${sql.replace(/\s+/g, ' ').trim().slice(0, 120)}`);
  }

  connect() {
    const self = this;
    self.connects += 1;
    if (self.connects === self.connectThrowsAt) throw new Error('pool exhausted');
    return {
      async query(sql, params = []) {
        const head = sql.trim().toUpperCase();
        if (head === 'BEGIN' || head === 'COMMIT' || head === 'ROLLBACK') {
          self.txLog.push(head);
          // 同时进 sqlLog：`txLog` 只答「发生过哪些事务语句」，而「校验发生在 BEGIN 之前还是之后」
          // 需要**同一条时间轴**上的顺序（评审 #8 的判据就是这条顺序）。
          self.sqlLog.push(head);
          self.inTx = head === 'BEGIN';
          if (head === 'BEGIN') {
            self.snapshots.push(self.snapshot());
          } else {
            const snap = self.snapshots.pop();
            // ROLLBACK 必须真的把这一事务写过的东西吐掉：否则「失败即零落行」这类断言只是在测假池的
            // 记性，而不是测实现的回滚（评审复审 cp-2612261713 要的就是这一格）。
            if (head === 'ROLLBACK' && snap) self.restore(snap);
          }
          return { rows: [] };
        }
        return self.query(sql, params);
      },
      release() {},
    };
  }
}

function basePool(over = {}) {
  return new Pool({
    sessions: [{ id: PARENT_SESSION, user_id: USER, project_id: 'p1', cwd: '~/projects/demo', kind: 'main' }],
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    leases: [{ run_id: PARENT_RUN, claim_token: PARENT_CLAIM, status: 'claimed' }],
    ...over,
  });
}

const call = (pool, over = {}) => createSubagentSession(pool, {
  container: { id: CONTAINER },
  user: { id: USER },
  body: { parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: CHILD_RUN },
  claimToken: PARENT_CLAIM,
  log: { log() {}, warn() {} },
  ...over,
});

async function expectError(promise, { status, code, field }) {
  let err;
  try {
    await promise;
  } catch (e) { err = e; }
  assert.ok(err instanceof InternalError, `期望 InternalError，实际 ${err?.constructor?.name}: ${err?.message}`);
  assert.equal(err.status, status, `HTTP 状态：${err?.message}`);
  assert.equal(err.code, code);
  if (field !== undefined) assert.deepEqual(err.details, { field });
  return err;
}

// ---------------------------------------------------------------------------

test('T1 首次派生：三条 INSERT 同事务，回子的三元组（会话继承父的 user/project/cwd）', async () => {
  const pool = basePool();
  const res = await call(pool);

  assert.equal(res.session_id, CHILD_UUID, '会话主键 = child_run_id 去 `sub-` 前缀（设计 §3）');
  assert.ok(res.run_id, '子 run id 由本站生成');
  assert.ok(res.claim_token && res.claim_token !== PARENT_CLAIM, '子的 claim_token 是新生成的，不复用父的');
  assert.ok(res.lease_until, '租约到期时刻回给 worker（§5：worker 靠它安排续租节奏）');
  assert.equal(res.replayed, false);

  assert.deepEqual(pool.txLog, ['BEGIN', 'COMMIT'], '三条写必须包在一个事务里');
  assert.equal(pool.insertedRuns.length, 1);
  assert.equal(pool.insertedQueue.length, 1);

  const sessionSql = pool.sqlLog.find((s) => s.includes('INSERT INTO chat_sessions'));
  assert.match(sessionSql, /kind, parent_session_id, parent_run_id/, '判别式与父指针一起写');
  assert.match(sessionSql, /ON CONFLICT \(id\) DO NOTHING/, '幂等靠主键，不靠先查再插');
  const sessionParams = pool.sqlLog.indexOf(sessionSql);
  assert.ok(sessionParams > 0);

  const runSql = pool.sqlLog.find((s) => s.includes('INSERT INTO runs'));
  assert.match(runSql, /'running', 'subagent'/, '子 run 直接 running，trigger_kind 用新枚举值');

  const queueSql = pool.sqlLog.find((s) => s.includes('INSERT INTO run_queue'));
  // `attempts = 1 = max_attempts`：子的认领由本端点发出，回队列等于把它当没有用户输入的普通 run 重跑。
  assert.match(queueSql, /'claimed', 1, 1/, "status='claimed' + attempts=1 + max_attempts=1（设计 §5）");
  assert.match(queueSql, /interval/, 'lease_until 走同一个 LEASE_SECONDS 常量（不自己造数）');

  // 继承的三列：子的文件/笔记作用域本来就是父那套（`cwdFor` 一直这么解析）
  const insertCall = pool.sqlLog.indexOf(sessionSql);
  assert.ok(insertCall >= 0);
  assert.equal(pool.sessions[0].cwd, '~/projects/demo', '夹具前提：父有 cwd');
  assert.equal(pool.insertedQueue[0].container_id, CONTAINER, '队列行绑到当前容器（否则 agentd 的心跳看不到这个子）');
});

test('T2 幂等重放：同一个 child_run_id 回到同一个 run_id 与**同一个** claim_token', async () => {
  const pool = basePool();
  const first = await call(pool);
  const runsAfterFirst = pool.insertedRuns.length;
  const txAfterFirst = [...pool.txLog];

  const again = await call(pool);
  assert.equal(again.replayed, true, '重放要标出来（日志/排障要能分清第一次与重放）');
  assert.equal(again.session_id, first.session_id);
  assert.equal(again.run_id, first.run_id, '重放不得另发一个 run');
  assert.equal(again.claim_token, first.claim_token,
    '重放另发 token 会把还在跑的那个写者的租约从脚下抽掉（它下一次写就 409 lease_lost）');

  assert.equal(pool.insertedRuns.length, runsAfterFirst, '重放不再插 run');
  assert.deepEqual(pool.txLog, [...txAfterFirst, 'BEGIN', 'COMMIT'], '重放也走同一事务路径且干净提交');
});

test('T3 重放的坏形状：会话行在、run 行不在 ⇒ 409 subagent_session_conflict（不猜、不补建）', async () => {
  const pool = basePool({ childSessions: [CHILD_UUID] });
  await expectError(call(pool), { status: 409, code: 'subagent_session_conflict' });
  assert.deepEqual(pool.txLog, ['BEGIN', 'COMMIT'], '回读失败前已提交（本就没有可回滚的写）');
  assert.equal(pool.insertedRuns.length, 0, '不补建 run：两个 run 共用一个会话是更坏的结局');
});

test('T4 child_run_id 形状：缺前缀 / 非 uuid / 缺位一律 400 validation_failed 且 field=child_run_id', async () => {
  for (const bad of [
    CHILD_UUID,                       // 缺 `sub-` 前缀
    'sub-not-a-uuid',
    'sub-66666666-6666-4666-8666-66666666666', // 少一位
    'sub-',
    '',
    null,
    42,
  ]) {
    const pool = basePool();
    const err = await expectError(call(pool, { body: {
      parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: bad,
    } }), { status: 400, code: 'validation_failed', field: 'child_run_id' });
    assert.ok(err.en, '英文面齐（#803 E 片口径）');
    assert.deepEqual(pool.txLog, [], '入参非法时**不得**开事务');
  }
});

test('T5 大写十六进制的 child_run_id 归一成小写主键（uuid 的十六进制不分大小写）', async () => {
  const pool = basePool();
  const res = await call(pool, {
    body: {
      parent_session_id: PARENT_SESSION,
      parent_run_id: PARENT_RUN,
      child_run_id: `sub-${CHILD_UUID.toUpperCase()}`,
    },
  });
  assert.equal(res.session_id, CHILD_UUID, '不归一就会在 Postgres 里铸出一个新主键（身份分裂）');
});

test('T6 父 id 非法：不是 uuid ⇒ 400 且带 field（不落到 DB 报 22P02）', async () => {
  for (const [field, over] of [
    ['parent_session_id', { parent_session_id: '../etc' }],
    ['parent_run_id', { parent_run_id: 'not-a-uuid' }],
  ]) {
    const pool = basePool();
    await expectError(call(pool, {
      body: { parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: CHILD_RUN, ...over },
    }), { status: 400, code: 'validation_failed', field });
  }
});

test('T7 父不存在 ⇒ 404 run_not_found；父属别人 ⇒ 403 run_ownership_mismatch', async () => {
  const missing = basePool({ runs: [] });
  await expectError(call(missing), { status: 404, code: 'run_not_found' });

  const foreign = basePool({ sessions: [{ id: PARENT_SESSION, user_id: OTHER_USER, project_id: null, cwd: null }] });
  await expectError(call(foreign), { status: 403, code: 'run_ownership_mismatch' });
});

test('T8 父 run 不属于那个父会话 ⇒ 400 validation_failed（field=parent_run_id），不产出无父会话的子', async () => {
  // 另一个会话**同属这个用户** ⇒ `fetchRun` 的属主门能过，必须靠「会话对不上」这道门拦住。
  const pool = new Pool({
    sessions: [
      { id: PARENT_SESSION, user_id: USER, project_id: null, cwd: null },
      { id: '99999999-9999-4999-8999-999999999999', user_id: USER, project_id: null, cwd: null },
    ],
    runs: [{ id: PARENT_RUN, session_id: '99999999-9999-4999-8999-999999999999', status: 'running' }],
    leases: [{ run_id: PARENT_RUN, claim_token: PARENT_CLAIM, status: 'claimed' }],
  });
  const err = await expectError(call(pool), { status: 400, code: 'validation_failed' });
  // details 带两个 id 是为了排障（worker 拼错哪一个一眼可见），`field` 才是契约位。
  assert.equal(err.details.field, 'parent_run_id');
  assert.equal(err.details.parent_run_id, PARENT_RUN);
  assert.equal(err.details.parent_session_id, PARENT_SESSION);
  assert.deepEqual(pool.txLog, [], '归属对不上时一条写都不许发');
});

test('T9 父租约就是派生资格：缺 X-Claim-Token ⇒ 400；token 不符或租约过期 ⇒ 409 lease_lost', async () => {
  const noToken = basePool();
  await expectError(call(noToken, { claimToken: '' }), { status: 400, code: 'validation_failed', field: 'claim_token' });

  const wrong = basePool();
  await expectError(call(wrong, { claimToken: 'stale-token' }), { status: 409, code: 'lease_lost' });

  // 终态的父会释放租约（`lease_until` 过期或 token 清空）⇒ 这里用过期的行代表那一站
  const expired = basePool({ leases: [{ run_id: PARENT_RUN, claim_token: PARENT_CLAIM, status: 'done', unexpired: false }] });
  await expectError(call(expired), { status: 409, code: 'lease_lost' });
  // 评审 #8：父租约的**判定**必须在事务里（`BEGIN` 之前判 = check-then-insert，判完租约还能易主）。
  // 所以这里的正确形状是「开了事务、校验没过、干净回滚」，一条写也没有。
  assert.deepEqual(expired.txLog, ['BEGIN', 'ROLLBACK'], 'fence 在事务内：不过就 ROLLBACK，一条写都不发');
  const insertSql = expired.sqlLog.find((q) => q.includes('INSERT INTO chat_sessions'));
  assert.ok(insertSql, '子会话 INSERT 必须发出去（父租约的判定就在它自己的谓词里）');
  // 评审 261226-07：判定不是另发一条「先查再插」，而是 INSERT 语句自己的 `WHERE EXISTS (...)`
  // ⇒ 判定与落库在同一个快照里，中间没有窗口。
  assert.match(insertSql, /WHERE EXISTS \(SELECT 1 FROM run_queue/, '父租约是 INSERT 自己的谓词');
  assert.match(insertSql, /lease_until > now\(\)/, '谓词里要带租约未过期这一半');
  assert.match(insertSql, /claim_token = \$8/, '谓词里要带 token 相符这一半');
  const beginAt = expired.sqlLog.indexOf('BEGIN');
  assert.ok(beginAt >= 0 && expired.sqlLog.indexOf(insertSql) > beginAt, '整件事必须在 BEGIN 之后');
  // 评审 261226-07：**不取任何行锁**。本事务会碰到 chat_sessions / runs / run_queue 三张表，而
  // 既有三条路径的锁序互相矛盾（`provisioner.js:1459`：「任何单事务全序都会与某一方成环」）：
  //   reaper: runs → run_queue → chat_sessions(allocSeq)；stopSession: chat_sessions → runs；
  //   finishRun/releaseRun: runs → run_queue。
  // 只要这里持一把显式行锁，就总有一方与它成环（评审 261226-05/06/07 三轮各撞出一个环）。
  const lockingSql = expired.sqlLog.filter((q) => /FOR SHARE|FOR UPDATE/i.test(q));
  assert.deepEqual(lockingSql, [],
    `这条路径不得取任何显式行锁（否则与 reaper / stopSession / finishRun 三者之一成环）；实际：${JSON.stringify(lockingSql)}`);
});

test('T9b 重放的归属核对：uuid 撞别人的行 ⇒ 409，且**不**回读 run/queue（不把别人 run 的 token 交出去）', async () => {
  for (const [label, row] of [
    ['kind 不是 subagent', { kind: 'main', user_id: USER, parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN }],
    ['父会话不是它', { kind: 'subagent', user_id: USER, parent_session_id: OTHER_USER, parent_run_id: PARENT_RUN }],
    ['父 run 不是它', { kind: 'subagent', user_id: USER, parent_session_id: PARENT_SESSION, parent_run_id: OTHER_USER }],
    ['属主不是它', { kind: 'subagent', user_id: OTHER_USER, parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN }],
    ['会话行读不到（并发删行）', null],
  ]) {
    // `row === null` 那一格：主键在（撞 ON CONFLICT），但归属行读不到（并发删行）
    const pool = row === null
      ? basePool({ childSessions: [CHILD_UUID], childRows: [{ id: CHILD_UUID, missing: true }] })
      // 主键必须先存在（否则 INSERT 直接成功，走不到重放分支），再由 `childRows` 决定它是谁生的
      : basePool({ childSessions: [CHILD_UUID], childRows: [{ id: CHILD_UUID, ...row }] });
    const err = await expectError(call(pool), { status: 409, code: 'subagent_session_conflict' });
    assert.match(String(err.message), /不属于这个父|别人/, label);
    assert.ok(!pool.sqlLog.some((q) => q.includes('SELECT r.id AS run_id, q.claim_token')),
      `${label}：归属没核对过就不许去回读 run/queue（那一步会把 token 交出去）`);
    assert.ok(!pool.sqlLog.some((q) => q.includes('INSERT INTO run_queue')), `${label}：不许插队列`);
    assert.deepEqual(pool.txLog, ['BEGIN', 'ROLLBACK'], `${label}：判定不过要回滚，不许 COMMIT`);
  }
});

test('T9c body 是 JSON 字面量 null ⇒ 400 validation_failed（不是 TypeError 的 500）', async () => {
  const pool = basePool();
  await expectError(call(pool, { body: null }), { status: 400, code: 'validation_failed', field: 'parent_session_id' });
  assert.deepEqual(pool.txLog, [], '校验都没过 ⇒ 一条 SQL 都不许发');
});

test('T10 写中途失败 ⇒ ROLLBACK 且错误原样抛出（不留「有会话没有 run」的半状态）', async () => {
  const pool = basePool();
  const original = pool.query.bind(pool);
  pool.query = async (sql, params) => {
    if (sql.includes('INSERT INTO run_queue')) throw new Error('boom: queue insert failed');
    return original(sql, params);
  };
  await assert.rejects(() => call(pool), /boom: queue insert failed/);
  assert.deepEqual(pool.txLog, ['BEGIN', 'ROLLBACK'], '半状态必须被回滚，且不许再 COMMIT');
});

test('T11 父会话行不在（run 成孤儿）⇒ 404 session_not_found，且此时尚未开事务', async () => {
  // 夹具用 `parentSessionMissing` 表示「`fetchRun` 的 JOIN 能读到属主（run 行还在），但会话行已被删」。
  const pool = basePool({ parentSessionMissing: true });
  await expectError(call(pool), { status: 404, code: 'session_not_found' });
  assert.deepEqual(pool.txLog, [], '继承源都没有 ⇒ 一条写都不许发');
});

const CHILD_CLAIM = 'child-claim-token';

test('T12 子的租约由父的心跳续期（`runs[]` 带子的条目 + 子自己的 token）；token 不符就续不上，也不牵连父', async () => {
  // 设计 §5 靠的就是这一条：子的租约 90s、子的默认死线 240s，不续租必然半途失租。
  // 这里不新建机制——`heartbeat` 只认 `claim_token` + `lease_until`，所以「子能不能续」取决于
  // agentd 有没有把子追加进 `runs[]`、带的是不是**子自己的** token（runner 侧的形状另有 S5/S6 钉）。
  const { pool, userId, containerId, runId } = seedClaimable();
  const user = { id: userId, login: 'alice' };
  const container = { id: containerId, user_id: userId };
  // 租约「快到期但还没过期」才是续租的现场：已经过期的租约按 F1 口径**不许**续（那是另一格，T9 管）。
  pool.queue[0] = { ...pool.queue[0], status: 'claimed', claim_token: PARENT_CLAIM, lease_until: Date.now() + 5000 };
  const childRunId = 'child-run-1';
  pool.runs.push({ id: childRunId, session_id: CHILD_UUID, status: 'running', trigger_kind: 'subagent' });
  pool.queue.push({
    id: 'q-child', run_id: childRunId, container_id: containerId, owner_container_id: containerId,
    status: 'claimed', attempts: 1, max_attempts: 1, claim_token: CHILD_CLAIM,
    lease_until: Date.now() + 5000, created_at: 2,
  });

  const body = {
    agent_version: '0.1',
    runs: [
      { run_id: runId, status: 'running', worker_pid: 1, claim_token: PARENT_CLAIM },
      { run_id: childRunId, status: 'running', worker_pid: 1, claim_token: CHILD_CLAIM },
    ],
  };
  const hb = await heartbeat(pool, { container, user, body, log: { warn() {} } });
  assert.deepEqual(hb.runs.map((r) => r.lease), ['renewed', 'renewed'],
    '子的条目必须和父的一样被续租（否则 90s 后子写什么都拿 lease_lost）');
  // 续租的真实形状：推到 90s 后（`LEASE_SECONDS`），不是「稍微往后挪一点」。
  assert.ok(pool.queue[1].lease_until > Date.now() + 60000,
    `子的 90s 租约被续上了（实际 lease_until = ${new Date(pool.queue[1].lease_until).toISOString()}）`);

  // token 换了（别人 re-claim 过这个子）⇒ 续不上，而且**只**死子这一条：父那条仍是刚续满的
  pool.queue[1].claim_token = 'rotated-by-someone-else';
  // 评审 261226-05：原先这里只写 `lease_until > Date.now()` —— 租约本来就没到期，哪怕错误续了也恒真。
  // 把「续之前的值」存下来逐字比，才能真证明「一条续租 SQL 都没发」。
  const childLeaseBefore = pool.queue[1].lease_until;
  const again = await heartbeat(pool, { container, user, body, log: { warn() {} } });
  assert.equal(again.runs[0].lease, 'renewed', '子的租约问题不许牵连父的续租');
  assert.equal(again.runs[1].lease, 'lease_lost');
  assert.equal(again.runs[1].reason, 'reclaimed', '答案要说清是「被别人认领走了」，不是「过期」——agentd 按这个分岔');
  assert.equal(pool.queue[1].lease_until, childLeaseBefore,
    'token 不符时**一条续租 SQL 都不该发**：租约逐字不变（没被我们续到 +90s 才是对的）');
});

// ---------------------------------------------------------------------------
// #1299 T2：子会话不能当父（深度 1）
// ---------------------------------------------------------------------------
test('T7 #1299 父会话 kind≠main ⇒ 409 subagent_session_conflict，不开事务不写行', async () => {
  // 把一个 kind='subagent' 的会话当 parent_session_id：继承源读到时当场拒（深度 1）。
  const pool = basePool({
    sessions: [{ id: PARENT_SESSION, user_id: USER, project_id: 'p1', cwd: '~/projects/demo', kind: 'subagent' }],
  });
  const err = await expectError(call(pool), { status: 409, code: 'subagent_session_conflict' });
  assert.ok(err.en, '英文面齐（#803 E 片口径）');
  assert.deepEqual(pool.txLog, [], '继承源读到时当场拒 ⇒ 不得开事务（开事务在继承源之后）');
  assert.equal(pool.insertedRuns.length, 0, '不得插子 run');
});

// ---------------------------------------------------------------------------
// issue #1300（M1 portal 侧）：`task` 落库 + 完整子 ticket + 容量兜底 + 幂等补三条
//
// 模式开关是「`task` 这个键在不在」：旧 agentd（#1288 那版）只发旧三件套，它的响应形状必须逐字
// 不变；新 agentd 带上 `task`，portal 才写消息、才回 ticket。下面每个判据都能被撤掉对应修复翻红。
// ---------------------------------------------------------------------------

const TASK = '把 portal/src/internal.js 里的租约逻辑读一遍，列出可复用的辅助函数';

/** 新模式调用：与 `call` 同一套夹具，只是带上 `task`。 */
const FDE_NAME = 'alice';
const ROLE_NAME = 'FDE 交付工程师';
const ROLE_DESCRIPTION = '负责把需求落成可运行的交付，并把结论写回会话。';

// issue #1300 补口：新模式（ticket 模式）的容器/属主夹具带上 `fde_name` + `locale` + 角色名描述——
// 子 ticket 的 `agents_md` 要有署名工位、`role_name`/`role_description` 要有值，缺一样那一格就渲染不出来。
const callTask = (pool, over = {}) => call(pool, {
  container: { id: CONTAINER, fde_name: FDE_NAME },
  user: { id: USER, login: 'alice', display_name: 'Alice', email: 'alice@example.test', locale: 'zh-CN',
    role_name: ROLE_NAME, role_description: ROLE_DESCRIPTION },
  body: { parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: CHILD_RUN, task: TASK },
  ...over,
});

test('N1 新模式：task 落成子的首条用户消息（锚点行 + transcript 输入行，同事务）', async () => {
  const pool = basePool();
  const res = await callTask(pool);

  assert.equal(res.replayed, false);
  assert.equal(pool.insertedMessages.length, 1, '子的会话有一条 user 锚点行（否则 GET /api/sessions/:id 读出来是空的）');
  const anchor = pool.insertedMessages[0];
  assert.equal(anchor.session_id, CHILD_UUID, '锚点行落在子会话上，不是父会话');
  assert.equal(anchor.role, 'user');
  assert.equal(anchor.content, '', '锚点行只当锚点：正文真相在 transcript（与 postMessage 同口径，不双写）');
  assert.deepEqual(anchor.attachments, [], '子没有附件');
  assert.equal(anchor.seq, 1, 'seq 走 allocSeq（last_seq +1），从 1 起');
  assert.equal(anchor.run_id, res.run_id, '锚点行挂到子 run 上（读侧要拿它做 run 归属）');

  // #261231-09（方案 C）：预写不再落 `transcript_rounds`，而是 events 通道的 `input-pending` 行。
  assert.equal(pool.transcript.length, 0, '预写不写 transcript_rounds 轮行（pending 语义）');
  const pend = pool._channel.tables.events.filter((e) => e.kind === 'input-pending');
  assert.equal(pend.length, 1, 'task 落为一条 input-pending 事件（claim 取 task 文本读的就是它）');
  const input = pend[0];
  assert.equal(input.transcript_key, CHILD_UUID, 'transcript key = 子会话 id');
  assert.equal(input.event_key, `input-pending:${anchor.id}`,
    'eventKey 形如 input-pending:<messageId>（fetchInputTextByMessageId / getSession 投影都按这个键映射）');
  assert.equal(input.payload.extId, anchor.id, 'payload.extId = 锁定的 messageId');
  assert.equal(input.payload.message.role, 'user');
  assert.equal(input.payload.message.content[0].text, TASK, 'task 正文逐字进了 pending 事件');

  // 顺序：task 的写发生在同一个事务里（不是「先提交会话再补消息」那种半途形状）
  assert.deepEqual(pool.txLog, ['BEGIN', 'COMMIT']);
  const sqlOf = (needle) => pool.sqlLog.findIndex((s) => s.includes(needle));
  assert.ok(sqlOf('INSERT INTO messages') > sqlOf('BEGIN'), '消息行在事务内');
  assert.ok(sqlOf('INSERT INTO transcript_events') > sqlOf('INSERT INTO messages'), '先锚点再 pending 事件（postMessage 的顺序）');
  assert.ok(sqlOf('INSERT INTO transcript_events') < sqlOf('INSERT INTO run_queue'), 'pending 事件在入队之前（同一父类红线）');
});

test('N2 新模式：回完整子 ticket（子自己的 message_id / resume=false / attachments=[] / model 非空 / session_kind）', async () => {
  const pool = basePool();
  const res = await callTask(pool);
  const t = res.ticket;

  assert.ok(t && typeof t === 'object', 'ticket 在场（M1 的子 worker 靠它起 worker，不能让 agentd 复制父的）');
  assert.equal(t.session_kind, 'subagent', 'agentd 由此区分子，不再走主 run 那套续租/收敛');
  assert.ok(t.lease_until, 'ticket 里带租约（与顶层同值，agentd 只看一处）');
  assert.equal(t.claim_token, res.claim_token, 'ticket 的 token = 子自己的，不是父的');
  assert.notEqual(t.claim_token, PARENT_CLAIM);
  assert.equal(t.run.id, res.run_id, 'run.id 是子的');
  assert.equal(t.run.session_id, CHILD_UUID, 'run.session_id 是子的');
  assert.equal(t.run.message_id, pool.insertedMessages[0].id, 'message_id 是子那条消息（不是父的）');
  assert.equal(t.run.attempt, 1, '子不经 tryClaim ⇒ attempt 恒 1');
  assert.equal(t.run.resume, false, 'resume=false：子的引擎不许去 resume 父的账本');
  assert.deepEqual(t.run.attachments, [], 'attachments 恒空数组（子没有附件，也不能继承父那句的附件）');
  assert.equal(t.run.max_rounds, null, 'max_rounds 不继承（host_max_rounds 是父那次发送的预算）');
  assert.equal(t.run.model, pool.childModel, 'runs.model 非空：子不走 claim，不写就是永久 NULL');
  assert.equal(t.run.task, TASK, 'ticket.task = 请求里的 task（与落库的输入行同源）');
  assert.equal(t.run.cwd, '~/projects/demo', 'cwd 继承父会话（子不接 cwd 入参）');
  assert.deepEqual(t.run.project, { name: 'demo', root_path: '~/projects/demo' }, 'project 快照与 claim 同源');
  assert.ok(t.queue_id, 'queue_id = 子那条队列行的 id');

  // ticket 与 claim 给主 run 的形状同形（键集合一致，只多 session_kind/lease_until）
  for (const key of ['queue_id', 'claim_token', 'lease_expires_at', 'run']) {
    assert.ok(key in t, `ticket 顶层键 ${key} 必须在场（与 claim 同形）`);
  }
  for (const key of ['id', 'session_id', 'attempt', 'cwd', 'project', 'task', 'message_id', 'model',
    'max_rounds', 'review_only', 'resume', 'attachments']) {
    assert.ok(key in t.run, `ticket.run.${key} 必须在场`);
  }

  // issue #1300 补口（判据）：子 worker 吃的是**同一个 ticket 形状**，宿主级四样必须与 claim 同源同现。
  // 缺 `agents_md` ⇒ 没有平台约定段；缺 `engine_prompts` ⇒ 引擎回落内置（折叠摘要器/判官与平台不一致）；
  // 缺 `role_name`/`role_description` ⇒ 没有角色提示。值与形状口径逐字照 claim（见 claim-engine-prompts.test.js）。
  assert.equal(t.run.role_name, ROLE_NAME, 'role_name 来自属主角色（与 claim 同源）');
  assert.equal(t.run.role_description, ROLE_DESCRIPTION, 'role_description 同上');
  assert.equal(t.run.locale, 'zh-CN', 'locale 同源（`assembleTicket` 从 gitIdentity.locale 归一）');
  assert.ok(String(t.run.agents_md).includes('平台约定正文'),
    `agents_md 是平台提示词**正文**（不是文件全文），实际：${JSON.stringify(t.run.agents_md)}`);
  assert.deepEqual(t.run.engine_prompts, {
    judge: {
      system: 'JUDGE_SYS', intro: 'JUDGE_INTRO', instruction: 'JUDGE_INSTR',
      direction: 'JUDGE_DIR', appendix: 'JUDGE_APPX',
    },
    summarizer: { system: 'SUM_SYS', promptGuide: 'SUM_GUIDE' },
  }, 'engine_prompts = judge 五键 + summarizer 两键（与 claim 逐字同形状）');
});

test('N2b 新模式：review_only 继承父（父是只读审查 run ⇒ 子也是；否则恒 null）', async () => {
  const reviewing = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running', review_only: true }],
  });
  assert.equal((await callTask(reviewing)).ticket.run.review_only, true,
    '只读审查 run 的子不得拿到写权限');

  const normal = basePool();
  assert.equal((await callTask(normal)).ticket.run.review_only, null,
    '父没声明 ⇒ null（与 assembleTicket 的 `=== true ? true : null` 口径一致）');
});

test('N3 向后兼容：只带旧三件套 ⇒ 响应形状逐字不变、不写消息、不回 ticket', async () => {
  const pool = basePool();
  const res = await call(pool);
  assert.deepEqual(Object.keys(res), ['session_id', 'run_id', 'claim_token', 'lease_until', 'replayed'],
    '旧 agentd 的响应键集合一字不加（部署序：portal 先上，旧镜像还在跑）');
  assert.equal('ticket' in res, false);
  assert.equal(pool.insertedMessages.length, 0, '旧模式不写消息（子的输入还在引擎名册里）');
  assert.equal(pool.transcript.length, 0);

  const again = await call(pool);
  assert.equal(again.replayed, true);
  assert.deepEqual(Object.keys(again), ['session_id', 'run_id', 'claim_token', 'lease_until', 'replayed'],
    '旧模式的重放同样不带 ticket');
});

test('N4 task 形状：空串 / 纯空白 / 非字符串 ⇒ 400 validation_failed（field=task），且不开事务', async () => {
  for (const bad of ['', '   ', '\n\t', null, 42, {}, []]) {
    const pool = basePool();
    await expectError(callTask(pool, {
      body: { parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: CHILD_RUN, task: bad },
    }), { status: 400, code: 'validation_failed', field: 'task' });
    assert.deepEqual(pool.txLog, [], '400 发生在开事务之前（不留下一个没有消息的子会话壳）');
    assert.equal(pool.insertedRuns.length, 0);
  }
});

test('N5 事务内的父复核：父在 cancelling ⇒ 409；父租约不在本容器 ⇒ 409（都发生在 BEGIN 之后）', async () => {
  const cancelling = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'cancelling' }],
  });
  const e1 = await expectError(callTask(cancelling), { status: 409, code: 'parent_run_not_active' });
  assert.deepEqual(e1.details, { parent_run_id: PARENT_RUN, status: 'cancelling' });
  assert.deepEqual(cancelling.txLog, ['BEGIN', 'ROLLBACK'], '复核在事务内（快照与建行一致），失败即回滚');
  assert.equal(cancelling.insertedRuns.length, 0);
  assert.equal(cancelling.childSessions.has(CHILD_UUID), false,
    '父状态复核在写任何行之前（谓词里也带状态，但这里在 gate 那一步就拦住了）');

  const otherContainer = basePool({
    leases: [{ run_id: PARENT_RUN, claim_token: PARENT_CLAIM, status: 'claimed', owner_container_id: '99999999-9999-4999-8999-999999999999' }],
  });
  const e2 = await expectError(callTask(otherContainer), { status: 409, code: 'parent_container_mismatch' });
  assert.equal(e2.details.owner_container_id, '99999999-9999-4999-8999-999999999999',
    '答案要指名是谁持着租约：这是容器重建后旧实例拿旧 token 来派生的那一格');
  assert.equal(otherContainer.insertedRuns.length, 0);

  const noQueue = basePool({ leases: [] });
  await expectError(callTask(noQueue), { status: 409, code: 'lease_lost' });
});

test('N6 幂等①：同 child_run_id 异 task ⇒ 409 idempotency_conflict，且不重写消息', async () => {
  const pool = basePool();
  const first = await callTask(pool);
  const messagesAfterFirst = pool.insertedMessages.length;
  const transcriptAfterFirst = pool.transcript.length;

  const err = await expectError(callTask(pool, {
    body: { parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: CHILD_RUN, task: '换个任务：只读 README' },
  }), { status: 409, code: 'idempotency_conflict' });
  assert.equal(err.details.reason, 'task_mismatch');
  assert.equal(err.details.session_id, CHILD_UUID);

  assert.equal(pool.insertedMessages.length, messagesAfterFirst, '重放不改写已落的任务（不新增锚点行）');
  assert.equal(pool.transcript.length, transcriptAfterFirst, '也不新增 transcript 行');
  assert.equal(pool.insertedMessages[0].id, first.ticket.run.message_id, '首句仍是第一次那句的锚点');

  // 同 task 的重放仍走成功路径，并带上 ticket
  const again = await callTask(pool);
  assert.equal(again.replayed, true);
  assert.equal(again.ticket.run.message_id, first.ticket.run.message_id, '重放的 ticket 指向同一条消息');
});

test('N7 累计子数闸已撤（#261227-08）：已有 40 个子仍正常建子，不发 COUNT、不发 child_capacity_full', async () => {
  // 旧行为：同一父 run 累计子数 > 32 ⇒ 409 `child_capacity_full`。用户拍板「累计上限不用管」
  // ⇒ 这条现在钉的是**反向**：再多历史子也不拦（撤掉实现——把上限判据加回来——这里就红）。
  const existing = Array.from({ length: 40 }, (_, i) => ({
    id: `${i.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`,
    kind: 'subagent', user_id: USER, parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN,
  }));
  assert.equal(existing.length, 40, '故意越过旧上限 32');
  const pool = basePool({ childRows: existing });
  const res = await callTask(pool);
  assert.ok(res.ticket, '第 33+ 个子照样拿到 ticket');
  assert.equal(res.replayed, false);
  assert.deepEqual(pool.txLog, ['BEGIN', 'COMMIT'], '不再出现「刚插就 ROLLBACK」那一路');
  assert.equal(pool.insertedRuns.length, 1);
  assert.equal(pool.sqlLog.filter((s) => s.includes('COUNT(*)::int AS children')).length, 0,
    '「先数再插」的那条 COUNT 已随之删掉（留着就是一行没人读的查询）');
  // 并发闸不在这里：agentd 的 `childCapacity` 与父状态/租约三道门仍照旧（N20 等钉它们）。
  assert.ok(pool.sqlLog.some((s) => s.includes('pg_advisory_xact_lock(hashtext($1))')),
    '按父 run 的 advisory lock 仍保留（串行同一父的并发派子）');
});

test('N8 幂等③：子已终态的重放 ⇒ 409 subagent_session_finished（不回空 claim_token）', async () => {
  const pool = basePool();
  await callTask(pool);
  // 模拟终态：run 进 finished，队列行的 claim_token 被释放（这正是旧代码回空 token 的那一格）
  pool.insertedRuns[0].status = 'finished';
  pool.insertedQueue[0].claim_token = null;

  const err = await expectError(callTask(pool), { status: 409, code: 'subagent_session_finished' });
  assert.equal(err.retryable, false);
  assert.deepEqual(err.details, { session_id: CHILD_UUID, run_id: pool.insertedRuns[0].id, status: 'finished' });
  assert.equal(pool.insertedRuns.length, 1, '不另发一个 run');

  // 旧模式（无 task）仍照旧回那一套（形状逐字不变，即使 token 已被释放）
  const legacy = await call(pool);
  assert.deepEqual(Object.keys(legacy), ['session_id', 'run_id', 'claim_token', 'lease_until', 'replayed']);
  assert.equal(legacy.claim_token, null, '旧模式的既有行为不在本单改（旧 agentd 不消费 ticket）');
});

test('N9 幂等②：重放不重写消息（#261227-08 后也不再数子：累计闸已撤销）', async () => {
  const pool = basePool();
  await callTask(pool);
  const countSql = (p) => p.sqlLog.filter((s) => s.includes('COUNT(*)::int AS children')).length;
  assert.equal(countSql(pool), 0, '#261227-08：累计子数闸已撤 ⇒ 这条 COUNT 根本不再发');
  await callTask(pool);
  assert.equal(countSql(pool), 0, '重放也不数');
  assert.equal(pool.insertedMessages.length, 1, '重放不再写消息');
});

test('N10 新模式也把 runs.model 写进 INSERT（与 claim 同源的那段派生 SQL）', async () => {
  const pool = basePool();
  await callTask(pool);
  const runSql = pool.sqlLog.find((s) => s.includes('INSERT INTO runs'));
  assert.match(runSql, /INSERT INTO runs \(id, session_id, status, trigger_kind, background, started_at, model\)/,
    'model 在 INSERT 的列里（子不走 tryClaim，没有别的写入点）；background 也在（#1303 T10 评审 P1-1）');
  assert.match(runSql, /FROM fde_llm_bindings b/, '取法与 claim 同源（fdeActiveBindingModelNameSql，不另写一份）');
  assert.equal(pool.insertedRuns[0].model, pool.childModel);
});

test('N11 新模式：子在 running 时，getSession 读得到 task 那条用户消息（public 面）', async () => {
  const pool = basePool();
  pool.sessionReadMode = true; // 只放开这一条读链需要的语句（其余用例仍「未登记即抛」）
  const res = await callTask(pool);

  const view = await getSession(pool, { userId: USER, sessionId: CHILD_UUID });
  assert.equal(view.session.id, CHILD_UUID, '夹具前提：读到的是子会话');
  assert.equal(view.session.kind, 'subagent', '判别式仍在（列表默认 kind=main 不受影响）');
  assert.equal(view.session.parent_run_id, PARENT_RUN);
  assert.equal(view.messages.length, 1, '派生后子会话不再是一张空会话');
  assert.equal(view.messages[0].role, 'user');
  assert.equal(view.messages[0].content, TASK,
    '正文来自 transcript 输入行的投影（契约④：锚点行 content 恒空，不读 messages.content 兜底）');
  assert.equal(view.messages[0].run_id, res.run_id, '消息挂到子 run 上');
  // 旧模式对照：不写 task ⇒ 读出来仍是空的（这正是 #1300 要修的那一格）
  const legacyPool = basePool();
  legacyPool.sessionReadMode = true;
  await call(legacyPool);
  const legacyView = await getSession(legacyPool, { userId: USER, sessionId: CHILD_UUID });
  assert.equal(legacyView.messages.length, 0, '旧模式（无 task）不写消息：读侧形状不变');
});

test('N12 降级：platform_prompts 读失败 ⇒ 子 ticket 照出，engine_prompts 键不出现（角色仍在）', async () => {
  const warns = [];
  const pool = basePool({ platformPromptThrows: true });
  const res = await callTask(pool, { log: { log() {}, warn: (m) => warns.push(String(m)) } });
  const t = res.ticket;

  assert.ok(t && t.run, '读失败绝不阻断派生：ticket 必须在场（旧行为也是「渲染失败只 warn」）');
  assert.ok(typeof t.run.message_id === 'string' && t.run.message_id !== '', '子的身份字段不受影响');
  assert.ok(!('engine_prompts' in t.run), '读不到 ⇒ 整个键不出现（与 claim 逐字同口径，见 #1177B-4）');
  assert.ok(!String(t.run.agents_md ?? '').includes('平台约定正文'),
    '读失败 ⇒ `agents_md` 回落引擎内置正文（不是把 override 空串当正文）；键是否出现由内置文本决定，与 claim 同一行为');
  assert.equal(t.run.role_name, ROLE_NAME, '角色名描述来自 `user`（不依赖提示词读）⇒ 仍在');
  assert.equal(t.run.role_description, ROLE_DESCRIPTION);
  assert.equal(warns.filter((w) => /platform_prompts|platform prompt/i.test(w)).length, 1,
    `只允许一条来自 readRow 的可定位 warn，实际：${JSON.stringify(warns)}`);
  assert.equal(pool.sqlLog.filter((x) => /FROM platform_prompts/i.test(x)).length, 1,
    '一次派生只读一行（agents_md 与 engine_prompts 共用同一份 resolved，#1182 优化 5 同源）');
  assert.equal(pool.txLog.filter((x) => x === 'COMMIT').length, 1, '提示词读失败不回滚已建的子');
});

test('N12b 重放分支也带宿主级四样（agentd 重试走的就是重放那条路）', async () => {
  const pool = basePool();
  const first = await callTask(pool);
  const replay = await callTask(pool); // 同 child_run_id + 同 task ⇒ replayed
  assert.equal(replay.replayed, true, '夹具前提：这是重放分支');

  for (const [label, t] of [['新建', first.ticket], ['重放', replay.ticket]]) {
    assert.equal(t.run.role_name, ROLE_NAME, `${label}分支都要有 role_name`);
    assert.equal(t.run.role_description, ROLE_DESCRIPTION, `${label}分支都要有 role_description`);
    assert.ok(String(t.run.agents_md).includes('平台约定正文'), `${label}分支都要有 agents_md`);
    assert.ok(t.run.engine_prompts?.judge?.system === 'JUDGE_SYS', `${label}分支都要有 engine_prompts`);
  }
  assert.deepEqual(replay.ticket.run, first.ticket.run,
    '重放的 ticket 与新建逐字相同（不能让重试的子 worker 拿到一份缺字段的）');
});

test('N13 旧模式（不带 task）根本不渲染：一条 platform_prompts 读都不发', async () => {
  const pool = basePool();
  const res = await call(pool); // 只带旧三件套
  assert.deepEqual(Object.keys(res), ['session_id', 'run_id', 'claim_token', 'lease_until', 'replayed']);
  assert.ok(!pool.sqlLog.some((s) => /FROM platform_prompts/i.test(s)),
    '旧 agentd 不吃 ticket ⇒ 不渲染、不读库（派生路径的成本不得因补口上涨）');
  assert.ok(!pool.sqlLog.some((s) => /fde_git_accounts/i.test(s)));
});

test('N14 P1 交错：gate 时还 running、INSERT 谓词求值时已 cancelling ⇒ 409 且不落任何子行', async () => {
  // `stopSession` 把父 run 改成 `cancelling` 时**保留租约**（sessions.js:1494-1511，留给 worker 上报
  // 终态）⇒ 「租约仍在」为真而「可派生」为假。这条交错不能靠事务前/事务内的独立查询拦，
  // 必须并进子会话 INSERT 自己的谓词（与租约同一语句快照、无行锁）。
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    parentRunStatus: (phase) => (phase === 'gate' ? 'running' : 'cancelling'),
  });
  const err = await expectError(callTask(pool), { status: 409, code: 'parent_run_not_active' });
  assert.deepEqual(err.details, { parent_run_id: PARENT_RUN, status: 'cancelling' },
    '与前面那道 gate 复核同一错误码与形状（调用方只需要认一个码）');
  assert.equal(pool.childSessions.has(CHILD_UUID), false, '子会话行没建出来');
  assert.equal(pool.childRows.has(CHILD_UUID), false, '假池也没记下归属行（不是「记了但回滚」的假绿）');
  assert.equal(pool.insertedRuns.length, 0, '不落子 run 行');
  assert.equal(pool.insertedQueue.length, 0, '不落队列行（不落没人收敛的孤儿租约）');
  assert.equal(pool.insertedMessages.length, 0, '不落 task 消息');
  assert.deepEqual(pool.txLog, ['BEGIN', 'ROLLBACK'], '整笔回滚');
  const insertSql = pool.sqlLog.find((s) => s.includes('INSERT INTO chat_sessions'));
  assert.match(insertSql, /WHERE EXISTS \(SELECT 1 FROM run_queue q JOIN runs r ON r\.id = q\.run_id/,
    '状态与租约在**同一条** EXISTS 里（不是又一条先查后插）');
  assert.match(insertSql, /r\.status IN \('queued','running'\)/, '可派生态只有 queued/running');
});

test('N14b P1 第二道防线：谓词挡下后（撞主键之外的 0 行），0 行分支必须复核父状态而不是回 200', async () => {
  // 子已存在（撞主键 ⇒ 0 行）而父在两次读之间转入 cancelling：撤掉这道补复核时，这里会
  // 一路走进重放分支回 **200 replayed**，等于告诉调用方「你的父还能派生」。
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    childSessions: [CHILD_UUID],
    parentRunStatus: (phase) => (phase === 'precommit' ? 'cancelling' : 'running'),
  });
  const err = await expectError(callTask(pool), { status: 409, code: 'parent_run_not_active' });
  assert.equal(err.details.status, 'cancelling');
  assert.equal(pool.txLog.includes('COMMIT'), false, '判失败即回滚，不把重放读当成提交');
});

test('N15 幂等①的第二支：既有子会话没有 transcript 输入行 ⇒ reason=task_anchor_missing', async () => {
  const pool = basePool();
  await callTask(pool);
  pool.transcript.length = 0; // 锚点行在、输入源都不在（历史数据/手工删过）
  // #261231-09（方案 C）：pending 下「输入源」是 events 通道的 pending 行；要测「取不到 messageId ⇒ anchor_missing」
  // 必须连 pending 事件一并抹掉（否则 messageId 仍能从 pending 行推出 ⇒ 变成 unreadable 而非 anchor_missing）。
  pool._channel.tables.events.length = 0;
  const err = await expectError(callTask(pool), { status: 409, code: 'idempotency_conflict' });
  assert.equal(err.details.reason, 'task_anchor_missing',
    '取不到 message id 就说「锚点缺」，不要谎报成「内容不一致」');
  assert.equal(err.details.stored_length, 0);
});

test('N16 幂等①的第三支：有锚点但取文读不到 ⇒ reason=task_unreadable（不静默放行）', async () => {
  const pool = basePool({ inputTextReadFails: true });
  const first = await callTask(pool); // 写入路径不读投影 ⇒ 首次派生不受影响
  assert.equal(first.replayed, false, '夹具前提：首次派生成功');
  const err = await expectError(callTask(pool), { status: 409, code: 'idempotency_conflict' });
  assert.equal(err.details.reason, 'task_unreadable',
    '投影读不到已存的 task ⇒ 无法证明一致，宁可 409 也不回一个可能错的任务');
  assert.equal(err.details.stored_length, 0);
  assert.equal(err.details.requested_length, TASK.length);
});

test('N17 防线 2（提交前复核）：谓词时还 running、COMMIT 前的复核看到 cancelling ⇒ 409 + 整笔回滚', async () => {
  // 谓词只覆盖它自己那个快照；从谓词求值到本事务 COMMIT 之间 `stopSession` 仍可提交。
  // READ COMMITTED 下每条语句看最新已提交快照 ⇒ 事务内、COMMIT 前再读一次就能看见那次取消。
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    parentRunStatus: (phase) => (phase === 'precommit' ? 'cancelling' : 'running'),
  });
  const err = await expectError(callTask(pool), { status: 409, code: 'parent_run_not_active' });
  assert.equal(err.details.status, 'cancelling');
  assert.deepEqual(pool.txLog, ['BEGIN', 'ROLLBACK'], '复核在 COMMIT 之前 ⇒ 失败即整笔回滚');
  assert.equal(pool.childSessions.has(CHILD_UUID), false, '子会话行没落');
  assert.equal(pool.insertedRuns.length, 0, '子 run 行没落');
  assert.equal(pool.insertedQueue.length, 0, '队列行没落');
  assert.equal(pool.insertedMessages.length, 0, 'task 消息没落');
  assert.equal(pool.transcript.length, 0, 'transcript 输入行也没落（不是「先写消息再判断」）');
});

test('N18 防线 3（提交后复核 + 补偿）：COMMIT 后看到 cancelling ⇒ 子被收掉成 failed + 队列 cancelled + 409', async () => {
  // 上面那道复核到 COMMIT 之间还剩最后一刀。这一刀只能靠「提交后重读 + 补偿」封：
  // 子行已经提交，回滚不了，所以必须主动把它收掉，而不是留一个没人跑的 running 子。
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    parentRunStatus: (phase) => (phase === 'postcommit' ? 'cancelling' : 'running'),
  });
  const err = await expectError(callTask(pool), { status: 409, code: 'parent_run_not_active' });
  assert.equal(err.details.status, 'cancelling');
  assert.equal(err.details.compensated, true, '答案要说清补偿是否真的改到了行');
  assert.ok(err.details.child_run_id, '指名是哪一条子被收掉');

  const childRun = pool.insertedRuns[0];
  assert.equal(childRun.status, 'failed', '子 run 直接终态（不经 cancelling：没有 worker 会跑它）');
  assert.equal(childRun.error.code, 'parent_run_not_active');
  assert.equal(childRun.error.retryable, false, '不可重试：重试只会再建一个被同样收掉的子');
  assert.equal(childRun.termination.reason, 'aborted');
  assert.equal(childRun.termination.detail, 'parent_run_not_active_after_child_commit');
  assert.ok(childRun.ended_at, 'ended_at 落上（读侧要能算出它活过多久）');

  const queue = pool.insertedQueue[0];
  assert.equal(queue.status, 'cancelled', '队列行按既有出队口径收掉');
  assert.equal(queue.claim_token, null, 'claim_token 清空：fence 之后谁都不能再写这条 run');
  assert.equal(queue.owner_container_id, null);
  assert.equal(queue.lease_until, null, '租约清掉 ⇒ reaper 也不会再把它当活跃行');
  assert.equal(queue.claimed_at, null);

  assert.deepEqual(pool.txLog, ['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT'],
    '上关事务正常提交，补偿另开一个小事务（不能把补偿塞进已提交的连接里）');
  assert.ok(pool.sqlLog.some((x) => /UPDATE runs[\s\S]*SET status = 'failed'/.test(x)), '补偿真的发了 runs 的终态 UPDATE');
  assert.ok(pool.sqlLog.some((x) => /UPDATE run_queue[\s\S]*SET status = 'cancelled'/.test(x)), '补偿真的发了出队 UPDATE');
});

test('#1302 T7.1 补偿同事务合成 run_end（子会话界面不会永远挂「运行中」）+ additive last_reason', async () => {
  // 补偿把 `runs.status` 收成了 failed，但事件流里从来没有它的死法 ⇒ 历史回放/子会话页面拿不到
  // 终态事件（M1 后子是真会话，这不再只是「少一条事件」而是「界面以为还在跑」）。
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    parentRunStatus: (phase) => (phase === 'postcommit' ? 'cancelling' : 'running'),
  });
  await expectError(callTask(pool), { status: 409, code: 'parent_run_not_active' });

  const childRun = pool.insertedRuns[0];
  assert.equal(childRun.error.code, 'parent_run_not_active', '既有契约：error.code 不改');
  assert.equal(childRun.error.last_reason, 'parent_run_not_active', 'additive：runs.error 里直接看得见死因');

  const ends = (pool.runEvents ?? []).filter((e) => e.run_id === childRun.id && e.type === 'run_end');
  assert.equal(ends.length, 1, '补偿必须合成恰一条 run_end（撤掉修复 ⇒ 这里是 0）');
  assert.equal(ends[0].session_id, childRun.session_id, '事件挂在**子会话**上（拿父会话分配 seq 会写错流）');
  assert.equal(ends[0].client_event_id, `${childRun.id}:final:run_end`, '幂等键照 reaper/stopSession 同形');
  assert.equal(ends[0].payload.last_reason, 'parent_run_not_active');
  assert.equal(ends[0].payload.termination.detail, 'parent_run_not_active_after_child_commit');
  assert.equal(ends[0].payload.error.code, 'parent_run_not_active', '载荷里的 error 与 runs.error 同源');
  assert.equal(ends[0].payload.attempt, 1, 'attempt 取队列行的真值（子队列行是已认领建的 ⇒ 1，不是 0）');

  // 同事务：合成的事件必须落在补偿那个小事务里（提交后补写 = 崩溃丢事件，#288 已定口径）。
  const sqls = pool.sqlLog.map((x) => String(x));
  const begins = sqls.map((s, i) => (/^BEGIN/.test(s) ? i : -1)).filter((i) => i >= 0);
  const commits = sqls.map((s, i) => (/^COMMIT/.test(s) ? i : -1)).filter((i) => i >= 0);
  const ins = sqls.findIndex((s) => /INSERT INTO run_events/.test(s));
  assert.ok(begins.length === 2 && commits.length === 2, `补偿必须另开一个小事务：${JSON.stringify(pool.txLog)}`);
  assert.ok(ins > begins[1] && ins < commits[1], `run_end 的 INSERT（${ins}）必须在补偿事务内（BEGIN=${begins[1]} / COMMIT=${commits[1]}）`);
});

test('#1302 D2 交错：子已被级联停成 `cancelling` ⇒ 补偿仍必须收掉它（不得留永久 cancelling）', async () => {
  // 现场（评审 cp-2612262214）：子的队列行**生下来就是 `claimed` + 90s 租约** ⇒ 级联停止把它归入
  // 「有活租约」而标成 `cancelling`；随后创建流程的提交后复核才发现父不可派生。旧补偿只捞
  // `status='running'` ⇒ 命中 0 行却照样把队列行改成 `cancelled` ⇒ 永不被领、reaper 也只扫
  // `claimed`+过期租约 ⇒ 子永远挂在 `cancelling`（界面永远转圈，而实际上已经没人会跑它）。
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    parentRunStatus: (phase) => (phase === 'postcommit' ? 'cancelling' : 'running'),
    compensateWhileCancelling: true,
  });
  const err = await expectError(callTask(pool), { status: 409, code: 'parent_run_not_active' });
  assert.equal(err.details.compensated, true,
    '补偿必须真的改到行（旧实现只捞 running ⇒ 命中 0 行 ⇒ false，子永久 cancelling）');

  const childRun = pool.insertedRuns[0];
  assert.equal(childRun.status, 'failed', 'cancelling → failed 是合法边（validateTransition），必须收干');
  assert.equal(childRun.termination.detail, 'parent_run_not_active_after_child_commit');
  assert.equal(childRun.error.last_reason, 'parent_run_not_active');
  assert.equal(pool.insertedQueue[0].status, 'cancelled', '队列行同步收掉');
  assert.equal((pool.runEvents ?? []).filter((e) => e.type === 'run_end').length, 1,
    '终态事件也必须补上（否则行虽终态、子会话页面依旧挂「运行中」）');
});

test('#1302 T7.1 反例：补偿没改到行（已被别人收掉）⇒ 不得凭空合成 run_end', async () => {
  // `UPDATE … WHERE status='running'` 命中 0 行时，本函数仍会清队列并提交（既有语义）；
  // 但终态事件只能由**真的写了终态的那一方**写，否则同一个 run 会出现两条 run_end
  //（真库上直接撞 `run_events_run_end_key`）。
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    parentRunStatus: (phase) => (phase === 'postcommit' ? 'cancelling' : 'running'),
    compensationNoRow: true,
  });
  const err = await expectError(callTask(pool), { status: 409, code: 'parent_run_not_active' });
  assert.equal(err.details.compensated, false, '一行都没改到 ⇒ compensated=false（既有语义不变）');
  assert.equal((pool.runEvents ?? []).length, 0, '不得替别人写终态事件');
});

test('N18b 补偿自己失败 ⇒ 仍是 409（不是 500），只留一条 warn，兜底交给 reaper', async () => {
  const warns = [];
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    parentRunStatus: (phase) => (phase === 'postcommit' ? 'cancelling' : 'running'),
    compensationThrows: true,
  });
  const err = await expectError(callTask(pool, { log: { log() {}, warn: (m) => warns.push(String(m)) } }),
    { status: 409, code: 'parent_run_not_active' });
  assert.equal(err.details.compensated, false);
  assert.equal(warns.filter((w) => /compensation failed/i.test(w)).length, 1,
    `只留一条可定位 warn，实际：${JSON.stringify(warns)}`);
  assert.equal(pool.insertedRuns[0].status, 'running', '补偿没改成行 ⇒ 子仍是 running，由 reaper 按 max_attempts=1 收敛');
});

test('N19 重放分支也受防线 2/3 覆盖：提交后看到 cancelling ⇒ 409，不再回 200 + 活 token', async () => {
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    childSessions: [CHILD_UUID],
    parentRunStatus: (phase) => (phase === 'postcommit' ? 'cancelling' : 'running'),
  });
  const err = await expectError(callTask(pool), { status: 409, code: 'parent_run_not_active' });
  assert.equal(err.details.status, 'cancelling');
  assert.equal(pool.txLog.includes('COMMIT'), true, '重放本身已提交（它没写行），但答案不得是 200');
});

test('N20 阶段钩子不是死代码：只有 gate 那一格看到 cancelling ⇒ 第一道就拦下（一条写语句都不发）', async () => {
  // 夹具让 `runs` 行本身是 running：只有实现真的把 gate 查询的 status 交出去，这里才会 409。
  // 撤掉 gate 的状态使用（假池改回硬读 `run.status`）这条就红——它钉的是「三道防线的第一道也真在跑」。
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    parentRunStatus: (phase) => (phase === 'gate' ? 'cancelling' : 'running'),
  });
  const err = await expectError(callTask(pool), { status: 409, code: 'parent_run_not_active' });
  assert.equal(err.details.status, 'cancelling');
  assert.equal(pool.sqlLog.some((x) => x.includes('INSERT INTO chat_sessions')), false,
    'gate 先拦 ⇒ 连子会话 INSERT 都不该发（更不会有 advisory lock 之后的写入）');
  assert.deepEqual(pool.txLog, ['BEGIN', 'ROLLBACK']);
});

test('N18c 取连接失败也算补偿失败 ⇒ 仍是 409、compensated:false、恰好一条 warn（不 500）', async () => {
  // P2（评审 cp-2612261730）：`pool.connect()` 若落在 try 外，池耗尽会让承诺的「补偿失败只 warn、
  // 409 照回」退化成 500。第 2 次 connect 正是补偿要的那条连接。
  const warns = [];
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    parentRunStatus: (phase) => (phase === 'postcommit' ? 'cancelling' : 'running'),
    connectThrowsAt: 2,
  });
  const err = await expectError(callTask(pool, { log: { log() {}, warn: (m) => warns.push(String(m)) } }),
    { status: 409, code: 'parent_run_not_active' });
  assert.equal(err.details.compensated, false);
  assert.equal(warns.filter((w) => /compensation failed/i.test(w)).length, 1,
    `只留一条可定位 warn，实际：${JSON.stringify(warns)}`);
  assert.ok(warns.some((w) => /pool exhausted/.test(w)), 'warn 里要说得清失败原因（取连接失败）');
  assert.equal(pool.insertedRuns[0].status, 'running', '什么都没改成 ⇒ 兜底仍是 reaper 的 max_attempts=1');
  assert.deepEqual(pool.txLog, ['BEGIN', 'COMMIT'], '补偿连 BEGIN 都没发生（失败点在取连接）');
});

test('N21 token 由 run_queue 裁定：补偿清掉 claim_token ⇒ 先前发出去的那个 token 再写被 fence（reason 非 expired）', async () => {
  // P1（评审 cp-2612261730 + cp-2612261741）：安全依据是 **fencing**，但必须演得准：
  // `heartbeat` 的判定顺序是「先比 `claim_token`（internal.js:1659），后看租约（:1665）」，
  // 而假池的队列行租约是写死的历史时刻（必然过期）⇒ 先前那版无论 token 有没有被清都会得到
  // `lease_lost / reason='expired'` = **恒真**。这里把租约维度固定成活的（补偿之后手动推回未来），
  // 于是 token 成为唯一变量：被清 ⇒ 落在 token 不符那一支（`reason` 由 `q.status='cancelled'` 决定，
  // 见 internal.js:1659-1661 的三分支）；没被清 ⇒ 走到续租 ⇒ `renewed`。
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
    parentRunStatus: (phase) => (phase === 'postcommit' ? 'cancelling' : 'running'),
  });
  await expectError(callTask(pool), { status: 409, code: 'parent_run_not_active' });
  const handedOut = pool.lastDequeuedToken;
  assert.ok(handedOut, '夹具前提：补偿清掉的是一个非空 token（那正是并发重放会拿到的值）');
  // ⚠ 这里**不**再断言 `insertedQueue[0].claim_token === null`（那一列由 N18 钉死）：在这儿重复一遍
  //   会让「撤掉 claim_token = NULL」先在夹具断言上挂掉，heartbeat 那条真正的 fence 判据永远走不到
  //   （评审 cp-2612261741 指的就是这个：要红在结论上，不是红在前提上）。
  // 隔离变量：租约维度固定为「活」。撤掉实现里的 `claim_token = NULL` 时，这一列仍会被出队清掉，
  // 但那时 token 相符、租约活 ⇒ 结果必须是 `renewed`（红得其所），不是 `expired`。
  pool.insertedQueue[0].lease_until = new Date(Date.now() + 90_000);

  const hb = await heartbeat(pool, {
    container: { id: CONTAINER, fde_name: 'fde-1' },
    user: { id: USER },
    body: { runs: [{ run_id: pool.insertedRuns[0].id, status: 'running', worker_pid: 1, claim_token: handedOut }] },
    log: { log() {}, warn() {} },
  });
  assert.equal(hb.runs[0].lease, 'lease_lost',
    `补偿即撤销：先前发出去的 token 再写必须被 fence（撤掉补偿的 claim_token = NULL 这条会拿到 renewed），实际：${JSON.stringify(hb.runs[0])}`);
  assert.notEqual(hb.runs[0].reason, 'expired',
    `原因不许是租约过期（那说明夹具的租约根本没固定住，判据会恒真），实际：${JSON.stringify(hb.runs[0])}`);
  assert.equal(hb.runs[0].reason, 'terminal',
    'token 不符那一支的 reason 由队列行状态推出（补偿置 cancelled ⇒ terminal），钉死它才能证明走的是 token 维度');
});

test('N22 对照前提（防恒真）：同夹具但不触发补偿 ⇒ 同一 token 走 heartbeat 必须是 renewed', async () => {
  // 这条存在的唯一理由：证明 N21 里的 `lease_lost` **只能**来自补偿清 token —— 同一个假池、同一份
  // 活的租约、同一个由实现发出的 token，不做补偿就续得上。少了它，N21 的 lease_lost 可能是夹具白给的。
  const pool = basePool({
    runs: [{ id: PARENT_RUN, session_id: PARENT_SESSION, status: 'running' }],
  });
  const first = await callTask(pool);
  const queue = pool.insertedQueue[0];
  assert.equal(queue.claim_token, first.claim_token, '夹具前提：响应里回的就是队列行上那个 token');
  // 评审 cp-2612261749：把租约设成一个**比续租结果小**的未来值（30s），这样「续租真的延长了」才能被证：
  // 若先设成 90s，续租同样写 now+90s ⇒ 断言「> now+60s」在没续上也成立。
  queue.lease_until = new Date(Date.now() + 30_000);
  queue.status = 'claimed';
  const leaseBefore = queue.lease_until.getTime();

  const hb = await heartbeat(pool, {
    container: { id: CONTAINER, fde_name: 'fde-1' },
    user: { id: USER },
    body: { runs: [{ run_id: pool.insertedRuns[0].id, status: 'running', worker_pid: 1, claim_token: first.claim_token }] },
    log: { log() {}, warn() {} },
  });
  assert.equal(hb.runs[0].lease, 'renewed',
    `token 与租约都有效时必须续得上（否则 N21 的 lease_lost 是夹具白给的），实际：${JSON.stringify(hb.runs[0])}`);
  const leaseAfter = new Date(pool.insertedQueue[0].lease_until).getTime();
  assert.ok(leaseAfter > leaseBefore, `续租真的把租约往后推了（before=${leaseBefore} after=${leaseAfter}）`);
  assert.ok(leaseAfter > Date.now() + 60_000, '续到 90s 后（LEASE_SECONDS 口径）');
});

// ── issue #1303 T10（评审 P1-1）：`background` 是跨 PR 契约（#1322 的 runner 会透传它）──────────
// 为什么这三条要落在**本文件**：它是唯一真跑 `createSubagentSession` 的夹具，能回答「这一列到底
// 有没有写进 runs 行」。前台/后台在 `trigger_kind` 上同值，只看 trigger_kind 会让每个前台子都被
// 通知第二遍（评审 P1-1 的原始症状），所以钉的是**落库的列值**，不是请求体形状。
test('#1303 T10 background:true ⇒ 写进子 run 行（后台子才进通知 outbox）', async () => {
  const pool = basePool();
  await call(pool, { body: {
    parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: CHILD_RUN, background: true,
  } });
  assert.equal(pool.insertedRuns.length, 1);
  assert.equal(pool.insertedRuns[0].background, true, 'background 必须落 runs 列');
});

test('#1303 T10 background 缺省 ⇒ false（旧 agentd 不发这个键，行为逐字等于今天：不通知）', async () => {
  const pool = basePool();
  await call(pool);
  assert.equal(pool.insertedRuns[0].background, false);
});

test('#1303 T10 background 非布尔 ⇒ 400 validation_failed(field=background)，且零写入', async () => {
  for (const bad of ['true', 1, null, {}]) {
    const pool = basePool();
    await expectError(call(pool, { body: {
      parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: CHILD_RUN, background: bad,
    } }), { status: 400, code: 'validation_failed', field: 'background' });
    assert.equal(pool.insertedRuns.length, 0, `${JSON.stringify(bad)} 必须在任何写入之前被拒`);
    assert.equal(pool.sessionsWritten ?? 0, 0);
  }
});

// #261231-09 评审 cp-2701011020 item4：子会话被多次续发（多条 pending）时，task_message_id
test('多条 input-pending 事件 ⇒ task_message_id 取 append_seq 最早那条（首次 task，非最新）', async () => {
  const pool = basePool();
  await callTask(pool); // 建子：写 1 条 pending（首次 task），并落子 run + 队列行
  const origPend = pool._channel.tables.events.find((e) => e.kind === 'input-pending');
  assert.ok(origPend, '前提：callTask 已落一条 pending');
  const earliestExt = 'earliest-task-000';
  // 注入一条 append_seq 更小、但**数组顺序排在最后**的 pending（模拟真正的首次 task）。
  // 若实现取最新（DESC）或取数组首（未排序）⇒ 都会选 origPend 的 extId；只有按 append_seq ASC 才选到它。
  pool._channel.tables.events.push({
    transcript_key: CHILD_UUID, event_key: `input-pending:${earliestExt}`, kind: 'input-pending', round: null,
    payload: { extId: earliestExt, message: { role: 'user', meta: { source: 'host-input', extId: earliestExt }, content: [{ type: 'text', text: '首次任务' }] } },
    ts: '2020-01-01T00:00:00.000Z', append_seq: 0, extra: {},
  });
  assert.equal(pool._channel.tables.events[pool._channel.tables.events.length - 1].event_key, `input-pending:${earliestExt}`,
    '夹具前提：最早 pending 在数组末尾（区分“取数组首”与“取 append_seq 最早”）');
  const existingSql = 'FROM runs r JOIN run_queue q ON q.run_id = r.id WHERE r.session_id = $1';
  const out = await pool.query(existingSql, [CHILD_UUID]);
  const row = out.rows?.[0];
  assert.ok(row, 'existing 查询返回子 run 行');
  assert.equal(row.task_message_id, earliestExt, '多条 pending ⇒ 取 append_seq 最早那条（首次 task）');
});
