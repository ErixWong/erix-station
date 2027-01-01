// 确定性看门狗（deterministic watchdog，#1244 切片 10，application-shelf.md §3.5/§3.6）。
//
// 定位（§3.5 逐字）：这是 portal 里的**定时器驱动的确定性检查器，不是 LLM**；timeout / dead agent /
// Gitea down / sweep 告警 / 失败或超时的预检——§3.6 列举的 watchdog 来源在这一拍产出为
// `platform_events` 行（经 `platform-events.js` 的 `recordEvent` upsert 去重：同 event_key 的未决行
// 只刷 `last_seen_at` + `occurrence_count+1`，不重复开行）。
//
// 两条硬红线：
//   · **只产事件、不改业务状态**——本模块对 `run_queue`/`containers`/`application_releases` 全部只 SELECT；
//     超时/取消/重试的状态迁移仍归各自权威路径（lease 回收在 `internal.reapExpiredRuns`，发布状态在
//     `application-releases.js`，容器状态在 `provisioner`）。看门狗是「看得见」的那一层，不是「动手」的那一层。
//   · **不新造超时阈值**——`job_timeout` 照既有 lease/attempt 口径（`q.status='claimed' AND q.lease_until < now()`
//     逐字同 `reapExpiredRuns` 的候选谓词；attempt 耗尽 = `error.code='max_attempts_exceeded'` 的既有终态事实）；
//     `agent_dead` 复用 `ops-view.HEARTBEAT_STALE_MS` 同一把心跳新鲜度尺（单一真值 import，不复制数字）；
//     其「刚置 running」的启动宽限也用**同一个 cutoff（$1）**判 `updated_at`，不引入第二个阈值（PR #1393 评审②）。
//
// 表未落地/接线未落地的类型**如实跳过**（不编谓词，§3.2/切片 7 注记同口径），跳过的理由进每拍摘要：
//   · `no_submission`：判据 = 「预检 run 已到终态但发布单还挂 `pending_precheck`」（全在已落地表上）；
//     今天 `application_releases.precheck_run_id` 恒 NULL（reviewer 排队归切片 7 后半）⇒ 谓词成立不了 ⇒ 自然零产出，
//     接线落地后无需改本模块；
//   · `reviewer_queue_stalled`：评审队列台账（reviewer 服务账号容器 + evaluation 作业表）未落地 ⇒ 跳过；
//   · `checklist_failed`：`checklist_evaluations` 表未落地（§3.2 注记，ops-view 同口径报 null）⇒ 跳过。
//
// manager agent（§3.5）的升级面在 `platform-manager.js`：manager 不可用/未接线时**这一拍仍要升级**，
// 所以每拍末尾由本模块调 `escalateUnresolvedEvents`（确定性腿，source='watchdog'）。
//
// 循环形状照 `startReaperLoop`（#506/#520 同形：`sleepCancellable` 可中断 + `attachLoopWatch` 就地接住
// 拒绝 + `done/settled` 交 gracefulShutdown）；单拍/单探测器异常只 warn，绝不外抛把服务带崩。
// `audit_log` 的时间列是 `ts`（baseline `docs/data/schema.sql` 的 `CREATE TABLE audit_log` 与 http.js
// 审计读面 `a.ts` 同源；本模块只读该表的 `ts`，不引入新列名）。
import { recordEvent } from './platform-events.js';
import { HEARTBEAT_STALE_MS } from './ops-view.js';
import { ACTIONS } from '../shared/audit-actions.js';
import { findPlatformManager, escalateUnresolvedEvents } from './platform-manager.js';
import { envInt, attachLoopWatch, sleepCancellable } from './loop-timing.js';

/** 缺省节拍 60s：看门狗是观测面不是回收路径（回收在 reaper 的 15s 拍），分钟级足够且不叠打库。 */
export const PLATFORM_WATCHDOG_INTERVAL_MS = 60_000;
/** 每条**扫描腿**单拍最多产多少条事件（收件箱不被一拍写爆；剩余下一拍重放，upsert 保证不重复开行）。
 *  单位是扫描腿不是探测器：`job_timeout` 拆两支后各自吃满自己的 LIMIT（PR #1394 评审②：旧文案
 *  「每个探测器」被拆支破坏，单拍实际最多 2×），终态支另带 +1 探针行（不进台账）。 */
export const WATCHDOG_SCAN_LIMIT = 50;
/** 终态事实的回看窗口（24h，ops-view「近 24h」同尺）：这是**扫描范围**，不是触发阈值。 */
export const WATCHDOG_LOOKBACK_MS = 24 * 3600_000;
/** 本切片的 §3.6 类型清单（跳过项也在这里，摘要的 skipped 理由按它对账）。 */
export const WATCHDOG_EVENT_TYPES = Object.freeze([
  'job_timeout', 'agent_dead', 'no_submission', 'gitea_unreachable',
  'reviewer_queue_stalled', 'precheck_failed', 'checklist_failed', 'sweep_warning',
]);

// ── 探测器（每个 = 一条只读 SELECT + 若干 recordEvent；参数全部注入可改）────────────

/**
 * `job_timeout`：租约过期（`claimed` 且 `lease_until < now()`，逐字同 reaper 候选谓词）或
 * attempt 耗尽的终态事实（`run_queue.done` + `runs.failed` + `error.code='max_attempts_exceeded'`）。
 * 状态迁移归 reaper，本探测器只把「这个 run 超时了」记进收件箱。
 *
 * 两处 PR #1393 评审跟进的形状：
 *   · **两支各自一条查询**（评审 nit）：原单查询 `ORDER BY r.ended_at DESC NULLS LAST` 把仍在跑的租约过期行
 *     （`ended_at` 恒 NULL）钉在排序末尾 ⇒ 终态支路一填满 LIMIT，租约支路整拍饿死。拆开后各用各的
 *     LIMIT 与「不饿死」排序（各自从最老的吃起），互不挤占。
 *   · **event_key 带事实维度 `:lease` / `:exhausted`**（评审③）：同一 run 先后命中两类事实时不挤进同一
 *     upsert 行——recordEvent 只刷 `last_seen_at`/occurrence，不刷 title/body/detail，同键会让台账停在旧文案。
 *   · **终态支带截断探针**（PR #1394 评审建议①，同 sweep 评审④口径）：终态支的 `ORDER BY ended_at ASC` +
 *     LIMIT 下，窗内更老的行只会滑出回看窗、永远排不进后续拍——积压会**丢事实**，所以多取一行（LIMIT+1）
 *     做探针，命中即 log.warn「窗内还有没轮到的」，积压可观测而不是静默。租约支不带探针：它是当下事实、
 *     无回看窗，截断只延迟不丢失（未轮到的行下拍仍在候选集里）。
 */
export async function detectJobTimeouts({
  pool, now = () => new Date(), log = console,
  scanLimit = WATCHDOG_SCAN_LIMIT, lookbackMs = WATCHDOG_LOOKBACK_MS,
} = {}) {
  // 租约过期支：候选谓词逐字同 internal.reapExpiredRuns（本探测器不动状态机）；无回看窗（当下事实）。
  const leaseRes = await pool.query(
    `SELECT q.run_id, q.attempts, q.max_attempts, q.lease_until, q.status AS queue_status,
            r.session_id, r.status AS run_status, r.error
       FROM run_queue q
       JOIN runs r ON r.id = q.run_id
      WHERE q.status = 'claimed' AND q.lease_until < now()
      ORDER BY q.lease_until ASC
      LIMIT $1`,
    [scanLimit],
  );
  // attempts 耗尽终态支：历史事实（ended_at 落回看窗内）；`ORDER BY r.ended_at ASC` 从最老的吃起，
  // 已转过的事实靠 event_key 幂等去重（原 DESC 会让窗内更老的行被 LIMIT 静默挤掉，同 sweep 评审④口径）。
  // LIMIT 取 scanLimit+1：多取的那行是截断探针（文件头注；不进台账）。
  const exhaustedRes = await pool.query(
    `SELECT q.run_id, q.attempts, q.max_attempts, q.lease_until, q.status AS queue_status,
            r.session_id, r.status AS run_status, r.error
       FROM run_queue q
       JOIN runs r ON r.id = q.run_id
      WHERE q.status = 'done' AND r.status = 'failed'
        AND r.error ->> 'code' = 'max_attempts_exceeded'
        AND r.ended_at >= $1
      ORDER BY r.ended_at ASC
      LIMIT $2`,
    [new Date(now().getTime() - lookbackMs), scanLimit + 1],
  );
  let exhaustedRows = exhaustedRes.rows ?? [];
  if (exhaustedRows.length > scanLimit) {
    // 探针命中：窗内还有没轮到的终态事实（本拍已按 ASC 转最老的 scanLimit 条）；它们只会滑出窗口，
    // 持续出现 = 积压超吞吐，在日志面（log.warn）点名而不是静默丢事实。
    log.warn?.(`[platform-watchdog] job_timeout 终态支窗内事实超扫描上限 ${scanLimit}（最老优先已转，其余顺延下一拍；持续出现=积压超吞吐，更老事实将滑出回看窗）`);
    exhaustedRows = exhaustedRows.slice(0, scanLimit);
  }
  const events = [];
  const record = async (row, leaseExpired) => {
    const eventKey = `job_timeout:${row.run_id}:${leaseExpired ? 'lease' : 'exhausted'}`;
    const { created } = await recordEvent({
      pool, now,
      eventKey,
      type: 'job_timeout',
      severity: 'warning',
      title: `run ${leaseExpired ? '租约超时（回收中）' : '重试耗尽终态失败'}`,
      body: leaseExpired
        ? 'run_queue 租约已过期（lease_until < now()），reaper 将按既有矩阵收敛（重排/终态）；本事件是超时事实的收件箱留痕。'
        : 'run 以 max_attempts_exceeded 终态失败：认领-崩溃循环耗尽（attempts 达 max_attempts），无人再续。',
      detail: {
        run_id: row.run_id,
        session_id: row.session_id ?? null,
        queue_status: row.queue_status,
        run_status: row.run_status,
        attempts: Number(row.attempts ?? 0),
        max_attempts: Number(row.max_attempts ?? 0),
        lease_expired: leaseExpired,
        error_code: leaseExpired ? null : (row.error?.code ?? null),
      },
      source: 'watchdog',
      subjectType: 'run',
      subjectId: String(row.run_id),
    });
    events.push({ type: 'job_timeout', event_key: eventKey, created });
  };
  for (const row of leaseRes.rows ?? []) await record(row, true);
  for (const row of exhaustedRows) await record(row, false);
  log.debug?.(`[platform-watchdog] job_timeout 产 ${events.length} 条`);
  return events;
}

/**
 * `agent_dead`：running 容器的 agentd 心跳失联（NULL 或早于 `now - heartbeatStaleMs`，
 * 判据与 ops-view `agentd.fresh/stale` 同一把尺——阈值 import 自 `ops-view.js`，不复制数字）。
 *
 * 启动宽限（PR #1393 评审②）：provisioner 把 `status` 置 `running` 到 agentd 首次心跳之间有一个
 * `last_heartbeat IS NULL` 的窗口，原谓词会对每个**刚起**容器持久误报。修法：同一把 cutoff（$1，
 * 即 `now - heartbeatStaleMs`）再多判一条 `updated_at`——置 running / 每次心跳都会刷 `updated_at`，
 * 「这行刚被动过」= 还在宽限内 ⇒ 不产事件；不新造第二个阈值。**保守回落**：`updated_at IS NULL`
 * 视为「无宽限证据」，照常产事件（真库该列 NOT NULL DEFAULT now()，NULL 只可能是数据异常形态）。
 *
 * 写侧契约（PR #1394 评审 BLOCKER 后成立，改动写面前必读）：`updated_at` 必须是**真实变化信号**——
 * reconcile adopt 分支的镜像写已改成 `image IS DISTINCT FROM COALESCE($2, image)` 才执行（provisioner.js
 * adopt 注释同源）：否则每 ≤15s 一拍无条件刷 `updated_at`，年龄恒小于本阈值 ⇒ 宽限永不结束 ⇒ 本探测器
 * **永久静音**（在最该报警时——容器台账 running 而 agentd 死了——反而不产事件）。钉尺测试：
 * `provisioner.test.js`「reconcile 空闲拍不刷 updated_at」与下方宽限用例两面夹。**刚置 running 且无心跳**
 * 的窗口内，`updated_at` 正是「置 running」那一刻（started 分支只在真的启动了容器那一拍执行，兑底收敛
 * UPDATE 的 `status IN (...)` 谓词对已 running 行零命中——两条腿都不会把宽限续成永久），宽限谓词据此成立。
 */
export async function detectDeadAgents({
  pool, now = () => new Date(), log = console,
  heartbeatStaleMs = HEARTBEAT_STALE_MS, scanLimit = WATCHDOG_SCAN_LIMIT,
} = {}) {
  const cutoff = new Date(now().getTime() - heartbeatStaleMs);
  const res = await pool.query(
    `SELECT id, fde_name, container_name, last_heartbeat
       FROM containers
      WHERE status = 'running'
        AND (last_heartbeat IS NULL OR last_heartbeat < $1)
        AND (updated_at IS NULL OR updated_at < $1)
      ORDER BY last_heartbeat NULLS FIRST
      LIMIT $2`,
    [cutoff, scanLimit],
  );
  const events = [];
  for (const row of res.rows ?? []) {
    const eventKey = `agent_dead:${row.fde_name}`;
    const { created } = await recordEvent({
      pool, now,
      eventKey,
      type: 'agent_dead',
      severity: 'critical',
      title: `agentd 心跳失联：${row.fde_name}`,
      body: `容器台账为 running，但 agentd 心跳已超过新鲜度阈值（${heartbeatStaleMs}ms）未上报——容器侧 worker 面已不可用。`,
      detail: {
        fde_name: row.fde_name,
        container_name: row.container_name,
        last_heartbeat: row.last_heartbeat ? new Date(row.last_heartbeat).toISOString() : null,
        stale_after_ms: heartbeatStaleMs,
      },
      source: 'watchdog',
      // 主体用 fde_name（跨容器重建稳定；实例 uuid 重建即换，不适合当去重主体）。
      subjectType: 'container',
      subjectId: String(row.fde_name),
    });
    events.push({ type: 'agent_dead', event_key: eventKey, created });
  }
  return events;
}

/**
 * `gitea_unreachable`：§8.4「Git host 不可达 = 平台级 fail-closed + 显著管理员告警」的事件化落点。
 * 探针是注入件（生产接线复用 `ops-probes.js` 的 `createGiteaProbe`；未注入 ⇒ 无结论就跳过，不编值）。
 * 逐 host 调 `giteaProbe({hosts:[host]})`：`reachable===false` 才产事件；探针自身抛错只 warn（本拍无结论）。
 */
export async function detectGiteaUnreachable({
  pool, now = () => new Date(), log = console, giteaProbe = null, scanLimit = WATCHDOG_SCAN_LIMIT,
} = {}) {
  if (typeof giteaProbe !== 'function') return [];
  const hostsRes = await pool.query(
    `SELECT name, base_url, mode, enabled FROM git_hosts WHERE provider = 'gitea' AND enabled = true ORDER BY name LIMIT $1`,
    [scanLimit],
  );
  const events = [];
  for (const host of hostsRes.rows ?? []) {
    let probe = null;
    try {
      probe = await giteaProbe({ hosts: [host] });
    } catch (err) {
      log.warn?.(`[platform-watchdog] gitea 探针异常（本拍该 host 无结论）${host.name}: ${String(err?.message ?? err)}`);
      continue;
    }
    if (!probe || probe.reachable !== false) continue; // true=可达；null/缺失=没查出来 ⇒ 都不产事件（不假阳）
    const eventKey = `gitea_unreachable:${host.name}`;
    // §8.4 的「显著」：事件行（critical，进收件箱）之外再打一条响亮日志（fail-closed 的运维面信号）。
    log.error?.(`[platform-watchdog] ⚠ Gitea host ${host.name} 不可达——§8.4 平台级 fail-closed，恢复前平台工作应被拒绝`);
    const { created } = await recordEvent({
      pool, now,
      eventKey,
      type: 'gitea_unreachable',
      severity: 'critical',
      title: `Gitea 不可达：${host.name}`,
      body: '健康探针（GET <base_url>/api/v1/version）连 DNS/连接/超时都过不去——§8.4：Gitea 是硬依赖，不可达即平台级 fail-closed，须显著处理直至恢复。',
      detail: { host: host.name, mode: host.mode ?? null, checked_at: probe.checked_at ? new Date(probe.checked_at).toISOString() : null },
      source: 'watchdog',
      subjectType: 'git_host',
      subjectId: String(host.name),
    });
    events.push({ type: 'gitea_unreachable', event_key: eventKey, created });
  }
  return events;
}

/**
 * `precheck_failed`：从已落地表 `application_releases.status='precheck_failed'` 产出（每单一条，
 * owner 重提/重跑离态后事件仍 open 直到 admin 处置——§3.6：事件不因时间自动消失）。
 */
export async function detectPrecheckFailures({
  pool, now = () => new Date(), log = console, scanLimit = WATCHDOG_SCAN_LIMIT,
} = {}) {
  const res = await pool.query(
    `SELECT id, application_id, release_no, precheck_attempts, precheck_note
       FROM application_releases
      WHERE status = 'precheck_failed'
      ORDER BY created_at DESC
      LIMIT $1`,
    [scanLimit],
  );
  const events = [];
  for (const row of res.rows ?? []) {
    const eventKey = `precheck_failed:${row.id}`;
    const { created } = await recordEvent({
      pool, now,
      eventKey,
      type: 'precheck_failed',
      severity: 'warning',
      title: `发布预检失败：release ${row.release_no ?? row.id}`,
      body: row.precheck_note ? `预检失败原因（已存单）：${row.precheck_note}` : '发布单处于 precheck_failed；失败原因见 precheck_note（可能为空）。',
      detail: {
        release_id: row.id,
        application_id: row.application_id,
        release_no: row.release_no ?? null,
        precheck_attempts: Number(row.precheck_attempts ?? 0),
        precheck_note: row.precheck_note ?? null,
      },
      source: 'watchdog',
      subjectType: 'application_release',
      subjectId: String(row.id),
    });
    events.push({ type: 'precheck_failed', event_key: eventKey, created });
  }
  return events;
}

/**
 * `sweep_warning`：从 `audit_log` 的 `internal.port_sweep_warned` 近期记录产出（切片 8 裁决：执法
 * 事件落 audit_log，§3.6 事件表是后续切片——这一条就是「后续切片」把留痕搬进收件箱的那一步）。
 * 一条审计行 = 一次告警事实 ⇒ `event_key` 带审计行 id（跨拍稳定去重：同一行不重复开事件）。
 *
 * 窗口截断两处口径（PR #1393 评审④）：24h 窗口 + LIMIT 下，原 `ORDER BY ts DESC` 永远取**最新**一批，
 * 窗内更老的审计行会被静默漏掉（它们只会滑出窗口，永远排不进 LIMIT）。改为 `ORDER BY ts ASC`——
 * 先转最老的，已转过的靠 event_key 幂等 upsert；再多取一行做**截断探针**（LIMIT+1）：命中即
 * `log.warn`（日志面，非每拍摘要——摘要只带 events/skipped/errors，PR #1394 评审③改注释对实现），
 * 积压可观测而不是静默。
 */
export async function detectSweepWarnings({
  pool, now = () => new Date(), log = console,
  lookbackMs = WATCHDOG_LOOKBACK_MS, scanLimit = WATCHDOG_SCAN_LIMIT,
} = {}) {
  const res = await pool.query(
    `SELECT id, target, details, ts FROM audit_log
      WHERE action = $1 AND ts >= $2
      ORDER BY ts ASC
      LIMIT $3`,
    [ACTIONS.INTERNAL_PORT_SWEEP_WARNED, new Date(now().getTime() - lookbackMs), scanLimit + 1],
  );
  let rows = res.rows ?? [];
  if (rows.length > scanLimit) {
    // LIMIT+1 探针：多取的那行说明窗内还有没轮到的（本拍已按 ASC 转最老的 scanLimit 条）。
    log.warn?.(`[platform-watchdog] sweep_warning 窗内审计行超扫描上限 ${scanLimit}（最老优先已转，其余顺延下一拍；持续出现=积压超吞吐）`);
    rows = rows.slice(0, scanLimit);
  }
  const events = [];
  for (const row of rows) {
    let details = row.details;
    if (typeof details === 'string') {
      try { details = JSON.parse(details); } catch { details = {}; }
    }
    details = details && typeof details === 'object' ? details : {};
    const eventKey = `sweep_warning:${row.id}`;
    const { created } = await recordEvent({
      pool, now,
      eventKey,
      type: 'sweep_warning',
      severity: 'warning',
      title: `端口清扫告警：${details.fde ?? row.target ?? '未知工位'}`,
      body: 'agentd 端口清扫观测到未注册监听但按口径未击杀（warn-only / 观测不完整 / claim 集合缺失过期），留痕见审计行。',
      detail: {
        audit_id: row.id,
        target: row.target ?? null,
        fde: details.fde ?? null,
        port: details.port ?? null,
        reason: details.reason ?? null,
        observed_at: details.at ?? null,
      },
      source: 'watchdog',
      subjectType: 'container',
      subjectId: String(details.fde ?? row.target ?? `audit:${row.id}`),
    });
    events.push({ type: 'sweep_warning', event_key: eventKey, created });
  }
  return events;
}

/**
 * `no_submission`：预检作业**已排队但无提交**——判据 = 「`precheck_run_id` 指向的 run 已到终态，
 * 发布单却还挂 `pending_precheck`」（评审结论没落回来）。全部谓词在已落地表上；今天
 * `precheck_run_id` 恒 NULL（reviewer 排队归切片 7 后半）⇒ 谓词自然不成立，**接线后零改动生效**。
 */
export async function detectNoSubmission({
  pool, now = () => new Date(), log = console, scanLimit = WATCHDOG_SCAN_LIMIT,
} = {}) {
  const res = await pool.query(
    `SELECT r.id AS release_id, r.application_id, r.precheck_run_id, ru.status AS run_status, q.status AS queue_status
       FROM application_releases r
       JOIN run_queue q ON q.run_id = r.precheck_run_id
       JOIN runs ru ON ru.id = r.precheck_run_id
      WHERE r.status = 'pending_precheck'
        AND r.precheck_run_id IS NOT NULL
        AND ru.status IN ('finished', 'failed')
      ORDER BY r.created_at DESC
      LIMIT $1`,
    [scanLimit],
  );
  const events = [];
  for (const row of res.rows ?? []) {
    const eventKey = `no_submission:${row.release_id}`;
    const { created } = await recordEvent({
      pool, now,
      eventKey,
      type: 'no_submission',
      severity: 'warning',
      title: `预检作业无提交：release ${row.release_id}`,
      body: `预检 run 已到终态（${row.run_status}）但发布单仍挂 pending_precheck——评审结果没有提交回来，需要人看一眼。`,
      detail: {
        release_id: row.release_id,
        application_id: row.application_id,
        precheck_run_id: row.precheck_run_id,
        run_status: row.run_status,
        queue_status: row.queue_status,
      },
      source: 'watchdog',
      subjectType: 'application_release',
      subjectId: String(row.release_id),
    });
    events.push({ type: 'no_submission', event_key: eventKey, created });
  }
  return events;
}

// ── 每拍编排 + 常驻循环 ─────────────────────────────────────────────────────────

/**
 * 单拍：逐个探测器（各自包 try/catch：一个探测器打库失败不拖垮其余探测器与升级腿），末尾跑
 * manager 升级面（`platform-manager.js`：manager 未接线/不可用时由这条确定性腿把未解决事件升级给
 * admin——§3.5 明文）。摘要 {events, skipped, errors, manager} 返回（供单测钉），返回的 Promise 不抛。
 */
export async function runWatchdogTick({
  pool, now = () => new Date(), log = console, giteaProbe = null,
  heartbeatStaleMs = HEARTBEAT_STALE_MS, scanLimit = WATCHDOG_SCAN_LIMIT, lookbackMs = WATCHDOG_LOOKBACK_MS,
  escalate = escalateUnresolvedEvents, findManager = findPlatformManager,
} = {}) {
  const summary = { events: [], skipped: {}, errors: {}, manager: null };
  const steps = [
    ['job_timeout', () => detectJobTimeouts({ pool, now, log, scanLimit, lookbackMs })],
    ['agent_dead', () => detectDeadAgents({ pool, now, log, heartbeatStaleMs, scanLimit })],
    ['gitea_unreachable', () => detectGiteaUnreachable({ pool, now, log, giteaProbe, scanLimit })],
    ['precheck_failed', () => detectPrecheckFailures({ pool, now, log, scanLimit })],
    ['sweep_warning', () => detectSweepWarnings({ pool, now, log, lookbackMs, scanLimit })],
    ['no_submission', () => detectNoSubmission({ pool, now, log, scanLimit })],
  ];
  if (typeof giteaProbe !== 'function') summary.skipped.gitea_unreachable = '探针未注入（无结论不产事件，不编可达性）';
  // 台账未落地的类型如实跳过（不编谓词）：理由逐条对 §3.2/切片 7 注记。
  summary.skipped.reviewer_queue_stalled = '评审队列台账未落地（reviewer 服务账号容器 + evaluation 作业表，§3.5）⇒ 无「停滞」可判';
  summary.skipped.checklist_failed = 'checklist_evaluations 表未落地（§3.2 注记；ops-view 同口径报 null）⇒ 无来源可报';
  for (const [name, run] of steps) {
    try {
      const emitted = await run();
      summary.events.push(...(emitted ?? []));
    } catch (err) {
      summary.errors[name] = String(err?.message ?? err);
      log.warn?.(`[platform-watchdog] 探测器 ${name} 异常（本拍跳过该项）：${String(err?.message ?? err)}`);
    }
  }
  // manager 升级面（确定性腿；见 platform-manager.js 文件头的边界注记）。
  try {
    const manager = await findManager({ pool });
    summary.manager = { present: manager !== null };
    const esc = await escalate({ pool, now, log, source: 'watchdog' });
    summary.events.push(...(esc?.escalated ?? []).map((e) => ({ ...e, type: 'manager_escalation' })));
    if ((esc?.failed ?? 0) > 0) summary.errors.manager_escalation = `${esc.failed} 条升级写入失败`;
  } catch (err) {
    summary.errors.manager = String(err?.message ?? err);
    log.warn?.(`[platform-watchdog] manager 升级面异常（本拍跳过）：${String(err?.message ?? err)}`);
  }
  return summary;
}

/**
 * 常驻循环（cli serve 接线；形状照 `startReaperLoop`：#506 可中断 sleep + 就地接住拒绝 + done/settled）。
 * 启动跑一次、此后每 `intervalMs` 一次；`stop()` 立刻中断在眠的 sleep。单拍异常已在 tick 内接住，
 * 循环层再兜一道（tick 自身抛也不带崩循环）。
 *
 * 节拍旋钮 `PLATFORM_WATCHDOG_INTERVAL_MS`（env，正整数毫秒，越界回落缺省 + warn）：
 * ⚠ **compose 部署不传该键**——compose 的 environment 是显式键列表，且 #677 P5 闸禁止新键进 compose，
 * 所以 compose 下恒为缺省 60s；该 env 仅对**非 compose 路径**（裸 node / dev / 单测）可调。
 * 保留 env 而非像 `startReaperLoop` 那样硬编码常量：envInt 自带「回落缺省 + warn」护栏，对 compose
 * 是零成本；硬编码会没收掉裸进程部署 / 排障时现成的节拍调节面（PR #1393 评审①，择「保留 + 注记」）。
 */
export function startPlatformWatchdogLoop(pool, _config = {}, {
  log = console,
  intervalMs = envInt('PLATFORM_WATCHDOG_INTERVAL_MS', PLATFORM_WATCHDOG_INTERVAL_MS, { max: 3_600_000, log }),
  sleep = sleepCancellable,
  now = () => new Date(),
  giteaProbe = null,
  ...tickDeps
} = {}) {
  const abort = new AbortController();
  const tickOnce = async () => {
    try {
      return await runWatchdogTick({ pool, now, log, giteaProbe, ...tickDeps });
    } catch (err) {
      // tick 自己承诺不抛；这一层是「承诺失守」的兵，绝不把异常漏给循环 ⇒ 服务带崩。
      log.warn?.(`[platform-watchdog] 单拍异常（已兜住）：${String(err?.message ?? err)}`);
      return null;
    }
  };
  const done = (async () => {
    while (!abort.signal.aborted) {
      await tickOnce();
      if (!(await sleep(intervalMs, abort.signal))) break; // stop() 不必等满节拍（#506 评审③口径）
    }
  })();
  const { settled } = attachLoopWatch(done, (msg) => log.warn?.(`[platform-watchdog] ${msg}`));
  return {
    stop() { abort.abort(); },
    done,
    settled,
    tick: tickOnce, // 手动一拍（单测 / 排障）
  };
}
