// 管理台运维视图（#1244 切片 9 后端，application-shelf.md §4.4；全部 admin only，鉴权在
// http.js 的 handleAdminApi 入口 `requireAdmin`；本模块只做只读投影）。
//
// 三条读口对应 §4.4 的三块内容（第四块「事件收件箱」在 `platform-events.js`）：
//   · GET /api/admin/ops/health   平台健康：Gitea 可达性 / portal DB 状态与平台库大小 / 容器计数 /
//     agentd 心跳新鲜度 / 评审与预检队列 / 端口清扫状态与近期执法事件（读 audit_log 的
//     `internal.port_sweep_*`——切片 8 的裁决：执法事件落 audit_log，platform_events 是后续切片的事）；
//   · GET /api/admin/ops/fdes     每 FDE/owner 资源视图：用户空间磁盘用量、每应用仓库、active/pending
//     端口 claim、容器状态/CPU/内存；**平台库总大小只是平台指标**（顶层一个数），不做按应用库大小排名；
//   · GET /api/admin/ops/warnings 运维告警：陈旧 projects_ro 拷贝 / offboarding 清理例外 / Gitea
//     fail-closed 横幅 / 清扫告警 / 失败或超时的预检作业（有多少来源报多少，缺的给 null）。
//
// 红线与口径：
//   · **零真副作用**：请求路径里不发 HTTP、不跑 `du`、不碰 docker——Gitea 探针、磁盘扫描、容器巡检
//     全部是**注入依赖**（缺省 null ⇒ 相应字段给 null，不编值）；DB 事实（容器账、心跳、claim、
//     releases、audit_log）才由注入的 pool 现读；
//   · 「表/字段现状如何就如实返回，缺的给 null 不编值」：checklist_evaluations 表未落地（§3.2 注记）、
//     docker health/CPU/内存不在 DB（不变式 1：DB 是状态真值，但 docker 实时指标不在库里）⇒ null；
//   · 读反记账（照 admin-seat-content / preview_ports 先例，吞错腿）：
//     - per-FDE 资源视图读的是**他人资源** ⇒ `admin.fde_resources_viewed`（registry 里 readAudit=required）；
//     - 健康/告警/收件箱读的是平台自身的运维账 ⇒ not_required，但照 `admin.preview_ports_usage_listed`
//       先例在 GET 处理内主动记一行；
//   · details 只记形状与计数，不记正文/路径（坐标红线）。

import { ACTIONS } from '../shared/audit-actions.js';
import { parsePageNumber, parsePageSize, paginationOf } from './pagination.js';

/** agentd 心跳周期缺省 15s（runner/agentd.js `ERIX_HEARTBEAT_MS`，gitlight-snapshot 同源事实）；
 *  新鲜度阈值取「约 4 个周期」——比 gitlight 的 60s 快照口径宽一档，运维视图宁可迟钝不误报。 */
export const HEARTBEAT_STALE_MS = 60_000;

/** 近期清扫执法事件/告警的返回条数（列表是摘要，不是审计浏览器——全量归 GET /api/admin/audit）。 */
export const RECENT_SWEEP_LIMIT = 10;
export const WARNING_ITEM_LIMIT = 20;

/** 切片 8 落在 audit_log 的两把执法动作名（从 registry 常量取，不拼字符串，#986 必修3）。 */
const SWEEP_ACTIONS = Object.freeze([
  ACTIONS.INTERNAL_PORT_SWEEP_KILLED,
  ACTIONS.INTERNAL_PORT_SWEEP_WARNED,
]);

async function recordReadAudit({ pool, actorId, action, target, details = {} }, log = console) {
  // 吞错腿（读反记账失败无害；假 pool 同步抛也兜住——口径同 applications.recordAdminAuditLike）。
  // `action: ACTIONS.…` 的传法同时是覆盖闸「required 动作必须被引用」的锚（audit-coverage 扫描该形状）。
  try {
    await pool.query(
      `INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)`,
      [actorId ?? null, action, target, JSON.stringify(details)],
    );
  } catch (err) {
    log.warn?.(`[ops-view] 读反记账失败已忽略 ${action}: ${String(err?.message ?? err)}`);
  }
}

/** 探针/扫描器共用的安全调用：未注入 ⇒ null；抛错 ⇒ 记一次探针失败（不编值、不把整页打挂）。 */
async function safeProbe(fn, args, label, log) {
  if (typeof fn !== 'function') return { ok: false, value: null, unavailable: true };
  try {
    return { ok: true, value: await fn(args), unavailable: false };
  } catch (err) {
    log.warn?.(`[ops-view] ${label} 探针失败，按缺数据投影: ${String(err?.message ?? err)}`);
    return { ok: false, value: null, unavailable: false, failed: true };
  }
}

function countMap(res, key = 'status', n = 'n') {
  const out = {};
  for (const row of res.rows ?? []) out[row[key]] = Number(row[n] ?? 0);
  return out;
}

// ── GET /api/admin/ops/health（§4.4 第一块）───────────────────────────────────

/**
 * 平台健康总览。注入面：
 *   · `giteaProbe`：`(hosts) => ({ reachable, checked_at })` —— 复用既有配置（git_hosts 里 provider=gitea
 *     的行）但**本模块不发请求**；未注入/失败 ⇒ reachable 给 null（不编「可达」）；
 *   · `dockerInspector`：`() => ({ unhealthy })` —— docker health 不在 DB（容器账只记 creating/running/
 *     stopped/exited/removed），未注入 ⇒ unhealthy 计数给 null；
 *   · `heartbeatStaleMs`：心跳新鲜度阈值（缺省 60s，见常量注记）。
 */
export async function opsHealth({
  pool, actorId = null, now = () => new Date(),
  giteaProbe = null, dockerInspector = null, heartbeatStaleMs = HEARTBEAT_STALE_MS,
  log = console,
} = {}) {
  const ts = now();
  const giteaHostsSql = `SELECT name, base_url, provider, mode, enabled FROM git_hosts
                          WHERE provider = 'gitea' ORDER BY name`;

  const [giteaHostsRes, containersRes, agentdRes, releasesRes, queueRes, sweepRecentRes, sweep24hRes] = await Promise.all([
    pool.query(giteaHostsSql),
    pool.query(`SELECT status, count(*)::int AS n FROM containers GROUP BY status`),
    pool.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE last_heartbeat IS NOT NULL AND last_heartbeat >= $1)::int AS fresh
         FROM containers WHERE status = 'running'`,
      [new Date(ts.getTime() - heartbeatStaleMs)],
    ),
    pool.query(`SELECT status, count(*)::int AS n FROM application_releases GROUP BY status`),
    pool.query(`SELECT count(*)::int AS n FROM run_queue WHERE status = 'pending'`),
    pool.query(
      `SELECT action, target, details, created_at FROM audit_log
        WHERE action = ANY($1) ORDER BY created_at DESC LIMIT ${RECENT_SWEEP_LIMIT}`,
      [SWEEP_ACTIONS],
    ),
    pool.query(
      `SELECT action, count(*)::int AS n FROM audit_log
        WHERE action = ANY($1) AND created_at >= $2 GROUP BY action`,
      [SWEEP_ACTIONS, new Date(ts.getTime() - 24 * 3600 * 1000)],
    ),
  ]);

  // 平台库大小：这一条腿**只是尺寸读数**，不是全库探活。语义边界（PR #1386 评审 nit）：
  // 连接级全库故障会先被上面的 `Promise.all` 接住 reject ⇒ 整页 500，根本走不到这里；
  // `'down'` 只会在「其余查询都成功、唯独 `pg_database_size` 自身失败」（如函数权限被撤、
  // 语句级报错）时点亮——失败如实报（不猜 up），但别把它读成「数据库挂了」。
  let db = { status: 'up', size_bytes: null };
  try {
    const sizeRes = await pool.query(`SELECT pg_database_size(current_database()) AS size_bytes`);
    const rawSize = sizeRes.rows?.[0]?.size_bytes;
    // 缺数据 ⇒ null：`Number(null)` 是 0（bigint 有值时以字符串回来，才需要换算）——「0 字节库」是编值。
    db = { status: 'up', size_bytes: rawSize == null ? null : Number(rawSize) };
  } catch (err) {
    log.warn?.(`[ops-view] pg_database_size 探活失败（连接本身可用，见上注语义）: ${String(err?.message ?? err)}`);
    db = { status: 'down', size_bytes: null };
  }

  const hosts = (giteaHostsRes.rows ?? []).map((row) => ({
    name: row.name, base_url: row.base_url, mode: row.mode, enabled: row.enabled === true,
  }));
  const giteaProbeResult = await safeProbe(giteaProbe, { hosts }, 'gitea', log);

  const byStatus = countMap(containersRes);
  const containerCounts = {
    running: byStatus.running ?? 0,
    // 「stopped」按台账状态归并：stopped + exited（都是「停着」）；removed/creating 单列在 by_status。
    stopped: (byStatus.stopped ?? 0) + (byStatus.exited ?? 0),
    // docker health 不在 DB：只有注入的巡检器能给（下方有条件覆写），否则 null（不拿 0 假装「全健康」）。
    unhealthy: null,
    by_status: {
      creating: byStatus.creating ?? 0,
      running: byStatus.running ?? 0,
      stopped: byStatus.stopped ?? 0,
      exited: byStatus.exited ?? 0,
      removed: byStatus.removed ?? 0,
    },
  };
  if (typeof dockerInspector === 'function') {
    const inspect = await safeProbe(dockerInspector, {}, 'docker', log);
    containerCounts.unhealthy = inspect.ok && inspect.value && Number.isFinite(inspect.value.unhealthy)
      ? Number(inspect.value.unhealthy) : null;
  }

  const agentdTotal = Number(agentdRes.rows?.[0]?.total ?? 0);
  const agentdFresh = Number(agentdRes.rows?.[0]?.fresh ?? 0);

  const releaseCounts = countMap(releasesRes);
  const sweepCounts = countMap(sweep24hRes, 'action', 'n');
  const recentEvents = (sweepRecentRes.rows ?? []).map((row) => ({
    action: row.action,
    target: row.target,
    details: typeof row.details === 'string' ? safeJson(row.details) : (row.details ?? null),
    created_at: row.created_at ?? null,
  }));

  const payload = {
    generated_at: ts,
    gitea: {
      configured: hosts.length > 0,
      hosts,
      reachable: giteaProbeResult.ok && giteaProbeResult.value
        && typeof giteaProbeResult.value.reachable === 'boolean' ? giteaProbeResult.value.reachable : null,
      checked_at: giteaProbeResult.value?.checked_at ?? null,
      probe_available: typeof giteaProbe === 'function',
      probe_failed: giteaProbeResult.failed === true,
    },
    db,
    containers: containerCounts,
    agentd: {
      running_total: agentdTotal,
      fresh: agentdFresh,
      stale: Math.max(0, agentdTotal - agentdFresh),
      stale_after_ms: heartbeatStaleMs,
    },
    review_queue: {
      // 现状能如实回答的部分：发布流水线的在飞/失败计数（application_releases）+ 通用 run 队列的
      // pending。checklist_evaluations 表未落地（§3.2 注记）⇒ checklist 段给 null，不编 0。
      releases_by_status: {
        pending_precheck: releaseCounts.pending_precheck ?? 0,
        pending_approval: releaseCounts.pending_approval ?? 0,
        precheck_failed: releaseCounts.precheck_failed ?? 0,
        approved: releaseCounts.approved ?? 0,
        rejected: releaseCounts.rejected ?? 0,
      },
      run_queue_pending: Number(queueRes.rows?.[0]?.n ?? 0),
      checklist_evaluations: null,
    },
    port_sweep: {
      recent_events: recentEvents,
      last_event_at: recentEvents[0]?.created_at ?? null,
      killed_24h: sweepCounts[ACTIONS.INTERNAL_PORT_SWEEP_KILLED] ?? 0,
      warned_24h: sweepCounts[ACTIONS.INTERNAL_PORT_SWEEP_WARNED] ?? 0,
    },
  };
  await recordReadAudit({ pool, actorId, action: ACTIONS.ADMIN_OPS_HEALTH_VIEWED, target: 'ops:health', details: {} }, log);
  return payload;
}

function safeJson(value) {
  try { return JSON.parse(value); } catch { return null; }
}

// ── GET /api/admin/ops/fdes（§4.4 第二块）─────────────────────────────────────

/**
 * 每 FDE/owner 资源视图（admin only；分页照 §1.3）。注入面：
 *   · `diskScanner`：`({ fdeName }) => ({ projects_bytes, projects_ro_bytes, caches_bytes, repos })`
 *     ——磁盘用量扫描**绝不在请求里跑 du**；未注入 ⇒ 这些字段全 null；
 *   · `containerInspector`：`({ fdeName }) => ({ cpu_percent, memory_bytes, health })` —— docker 实时
 *     指标不在 DB；未注入 ⇒ null。
 * 平台库总大小只在顶层出现（平台指标），条目里**没有任何按应用的库大小/排名字段**（§4.4 红线）。
 * 账本集 = 有工位（fde_name 非空）的账号：含 reviewer 这类带容器的 service 账号（运维要看得全）。
 */
export async function opsFdes({
  pool, actorId = null, page, page_size,
  diskScanner = null, containerInspector = null, log = console,
} = {}) {
  const safePage = parsePageNumber(page);
  const safePageSize = parsePageSize(page_size);
  const [totalRes, rowsRes, claimsRes, appsRes, dbSizeRes] = await Promise.all([
    pool.query(`SELECT count(*)::int AS total FROM users WHERE fde_name IS NOT NULL`),
    pool.query(
      `SELECT u.id, u.fde_name, u.login, u.display_name, u.account_type, u.status,
              c.status AS container_status, c.last_heartbeat
         FROM users u
         LEFT JOIN containers c ON c.user_id = u.id
        WHERE u.fde_name IS NOT NULL
        ORDER BY u.fde_name
        LIMIT ${safePageSize} OFFSET ${(safePage - 1) * safePageSize}`,
    ),
    pool.query(
      `SELECT fde_id, status, count(*)::int AS n
         FROM application_port_claims
        WHERE status IN ('active', 'pending')
        GROUP BY fde_id, status`,
    ),
    pool.query(
      `SELECT a.owner_user_id, a.id, a.display_name, a.repo_host, a.repo_org, a.repo_name,
              gh.base_url AS repo_base_url
         FROM applications a
         LEFT JOIN git_hosts gh ON gh.name = a.repo_host
        WHERE a.kind = 'project' AND a.status <> 'archived'`,
    ),
    // 平台库总大小：只作平台指标（§4.4 明文），失败 ⇒ null。
    pool.query(`SELECT pg_database_size(current_database()) AS size_bytes`).catch(() => ({ rows: [] })),
  ]);

  const claimsByFde = new Map();
  for (const row of claimsRes.rows ?? []) {
    if (!claimsByFde.has(row.fde_id)) claimsByFde.set(row.fde_id, { active: 0, pending: 0 });
    const bucket = claimsByFde.get(row.fde_id);
    if (row.status === 'active') bucket.active = Number(row.n ?? 0);
    if (row.status === 'pending') bucket.pending = Number(row.n ?? 0);
  }
  const appsByOwner = new Map();
  for (const row of appsRes.rows ?? []) {
    if (!appsByOwner.has(row.owner_user_id)) appsByOwner.set(row.owner_user_id, []);
    appsByOwner.get(row.owner_user_id).push(row);
  }

  const items = [];
  for (const row of rowsRes.rows ?? []) {
    const disk = await safeProbe(diskScanner, { fdeName: row.fde_name }, `disk:${row.fde_name}`, log);
    const stats = await safeProbe(containerInspector, { fdeName: row.fde_name }, `docker:${row.fde_name}`, log);
    const d = disk.ok && disk.value ? disk.value : {};
    const s = stats.ok && stats.value ? stats.value : {};
    const repos = (appsByOwner.get(row.id) ?? []).map((app) => ({
      application_id: app.id,
      display_name: app.display_name,
      repo_url: app.repo_base_url && app.repo_org && app.repo_name
        ? `${String(app.repo_base_url).replace(/\/+$/, '')}/${app.repo_org}/${app.repo_name}` : null,
      // 仓库大小：扫描器给才有（不在 DB；未注入 ⇒ null，不编）。
      size_bytes: d.repos && Number.isFinite(d.repos[app.id]) ? Number(d.repos[app.id]) : null,
    }));
    items.push({
      user_id: row.id,
      fde_name: row.fde_name,
      login: row.login,
      display_name: row.display_name ?? '',
      account_type: row.account_type ?? 'human',
      user_status: row.status,
      container: {
        status: row.container_status ?? null,
        last_heartbeat: row.last_heartbeat ?? null,
        // docker 实时指标：注入才有（不变式 3 管「状态」，CPU/内存是瞬时读数，不在 DB）。
        cpu_percent: Number.isFinite(s.cpu_percent) ? Number(s.cpu_percent) : null,
        memory_bytes: Number.isFinite(s.memory_bytes) ? Number(s.memory_bytes) : null,
        health: typeof s.health === 'string' ? s.health : null,
      },
      ports: claimsByFde.get(row.id) ?? { active: 0, pending: 0 },
      disk: {
        projects_bytes: Number.isFinite(d.projects_bytes) ? Number(d.projects_bytes) : null,
        projects_ro_bytes: Number.isFinite(d.projects_ro_bytes) ? Number(d.projects_ro_bytes) : null,
        caches_bytes: Number.isFinite(d.caches_bytes) ? Number(d.caches_bytes) : null,
        scanned: disk.ok,
      },
      repos,
    });
  }

  // 平台库总大小：失败（上面 .catch 成空 rows）与缺值都是 null——`Number(null)` 是 0，
  // 「0 字节平台库」是编出来的读数（PR #1386 评审：与 health 腿同口径，缺数据 null 不编值）。
  const rawDbSize = dbSizeRes.rows?.[0]?.size_bytes;
  await recordReadAudit({
    pool, actorId, action: ACTIONS.ADMIN_FDE_RESOURCES_VIEWED, target: 'ops:fdes',
    details: { fde_count: items.length },
  }, log);
  return {
    platform_db_size_bytes: rawDbSize == null ? null : Number(rawDbSize),
    items,
    pagination: paginationOf({
      page: safePage,
      pageSize: safePageSize,
      total: Number(totalRes.rows?.[0]?.total ?? 0),
    }),
  };
}

// ── GET /api/admin/ops/warnings（§4.4 第三块）─────────────────────────────────

/**
 * 运维告警（有多少来源报多少，缺的 null）。注入面：
 *   · `roScanner`：`() => ({ stale_copies, orphan_review_workspaces })` —— projects_ro 陈旧拷贝/孤儿
 *     评审工作区是**宿主文件系统**事实，扫描归注入方（本模块不 ls 不 du）；未注入 ⇒ null；
 *   · `giteaProbe`：同 health（fail-closed 横幅只由探针事实点亮：探针缺失 ⇒ 横幅 null，
 *     不拿「没探针」冒充「没问题」）。
 * DB 侧来源：offboarding 清理例外（fde_offboarding 的 failed/last_error 行）、清扫告警
 * （audit_log warned 动作）、失败预检（application_releases 的 precheck_failed 行）。
 */
export async function opsWarnings({
  pool, actorId = null, giteaProbe = null, roScanner = null, log = console,
} = {}) {
  const [giteaHostsRes, offboardRes, sweepWarnRes, precheckRes] = await Promise.all([
    pool.query(`SELECT name, base_url, mode, enabled FROM git_hosts WHERE provider = 'gitea' ORDER BY name`),
    pool.query(
      `SELECT fde_id, fde_name, state, last_error, attempt, workspace_purge_after, updated_at
         FROM fde_offboarding
        WHERE state = 'failed' OR last_error IS NOT NULL
        ORDER BY updated_at DESC LIMIT ${WARNING_ITEM_LIMIT}`,
    ),
    pool.query(
      `SELECT action, target, details, created_at FROM audit_log
        WHERE action = $1 ORDER BY created_at DESC LIMIT ${WARNING_ITEM_LIMIT}`,
      [ACTIONS.INTERNAL_PORT_SWEEP_WARNED],
    ),
    pool.query(
      `SELECT r.id, r.application_id, r.release_no, r.status, r.precheck_attempts, r.precheck_note,
              a.display_name AS application_name
         FROM application_releases r
         JOIN applications a ON a.id = r.application_id
        WHERE r.status = 'precheck_failed'
        ORDER BY r.created_at DESC LIMIT ${WARNING_ITEM_LIMIT}`,
    ),
  ]);

  const hosts = (giteaHostsRes.rows ?? []).map((row) => ({
    name: row.name, base_url: row.base_url, mode: row.mode, enabled: row.enabled === true,
  }));
  const probe = await safeProbe(giteaProbe, { hosts }, 'gitea', log);
  const reachable = probe.ok && probe.value && typeof probe.value.reachable === 'boolean'
    ? probe.value.reachable : null;
  const ro = await safeProbe(roScanner, {}, 'projects_ro', log);
  const roValue = ro.ok && ro.value ? ro.value : null;

  const sweepWarnings = (sweepWarnRes.rows ?? []).map((row) => ({
    action: row.action,
    target: row.target,
    details: typeof row.details === 'string' ? safeJson(row.details) : (row.details ?? null),
    created_at: row.created_at ?? null,
  }));

  await recordReadAudit({
    pool, actorId, action: ACTIONS.ADMIN_OPS_WARNINGS_VIEWED, target: 'ops:warnings',
    details: { item_count: sweepWarnings.length },
  }, log);
  return {
    projects_ro: {
      // 宿主 fs 事实：扫描器未注入 ⇒ null（「没查」≠「没有问题」）。
      stale_copies: roValue ? (roValue.stale_copies ?? null) : null,
      orphan_review_workspaces: roValue ? (roValue.orphan_review_workspaces ?? null) : null,
      scanned: ro.ok,
    },
    offboarding_exceptions: (offboardRes.rows ?? []).map((row) => ({
      fde_id: row.fde_id,
      fde_name: row.fde_name,
      state: row.state,
      last_error: row.last_error ?? null,
      attempt: Number(row.attempt ?? 0),
      workspace_purge_after: row.workspace_purge_after ?? null,
      updated_at: row.updated_at ?? null,
    })),
    gitea_fail_closed: {
      configured: hosts.length > 0,
      hosts,
      reachable,
      // §8.4/§13.1：Gitea 不可达 ⇒ 平台级 fail-closed + 显著管理员横幅。探针缺失 ⇒ null（不假阴性）。
      banner: reachable === null ? null : reachable === false,
    },
    sweep_warnings: sweepWarnings,
    failed_prechecks: (precheckRes.rows ?? []).map((row) => ({
      release_id: row.id,
      application_id: row.application_id,
      application_name: row.application_name,
      release_no: row.release_no ?? null,
      precheck_attempts: Number(row.precheck_attempts ?? 0),
      precheck_note: row.precheck_note ?? null,
    })),
    // checklist 评估作业表未落地（§3.2 注记）⇒ 无来源可报，null（不编空列表冒充「查过且没有」）。
    checklist_evaluations: null,
  };
}
