// FDE 独立端口命名空间的 claim 模型（application-shelf 草案切片 8；docs/design/application-shelf.md §10.1）。
//
// 取代口径（必须显式记录）：本模块 + 设计 §10 **取代** #246/#361 的「平台只观测、不做容器侧端口管控」
// 不变式，也取代旧「全局号池 + 每 FDE 10 端口对齐块」的分配模型（fde-platform.md §8.2 的旧口径随迁移作废）：
//   - 端口在**每个 FDE 自己的网络命名空间**里，不发布到宿主（不变式 1 / D4）⇒ 唯一性按 **per-FDE**：
//     `UNIQUE(fde_id, port)`；跨 FDE 同端口合法（全局部分唯一索引由 ports 迁移移除，本模块按新口径写）。
//   - **登记即预留**：`active + pending` 的 claim 占用 `(fde_id, port)`（部分唯一索引由迁移 0081 建，
//     应用层在同一事务 + 每 FDE advisory lock 内预检并兜 23505）；`rejected / revoked` 保留历史、不占位，
//     号码可再 claim。
//   - **≤10 自动通过**：claim 时该 FDE 的 active claim 数 < 10 ⇒ 直接 `active`；≥10 ⇒ `pending` 等管理员
//     批准/驳回（批准后可超 10，§10.1）。配额检查与状态迁移**在同一事务内** + `pg_advisory_xact_lock`
//     （照 `llm.js` / `ipam.js` 的既有用法）。
//   - **跨表一致性**（§10.1）：claim 的 `(fde_id, port)` 必须匹配其引用的 `port_allocations` 行
//     （`port_allocation_id`，且该行 `state <> 'released'`）；claim 的 `fde_id` 必须等于 application 的
//     `owner_user_id`。active claim 在**同一事务**里落 allocation 行并入队 route/ports.json 派生链，
//     claim/allocation/route 不允许分叉。
//
// 表结构（迁移 0081，已随 PR #1380 落地）：`application_port_claims` 列：
//   `id`(apc_ 有序 ID) / `fde_id` / `application_id` / `port_allocation_id`（**可空**）/ `port` / `launch_command`
//   / `status`('pending'|'active'|'rejected'|'revoked') / `requested_by`（**NOT NULL** ⇒ claimPort 必填，评审 S1）
//   / `decided_by` / `decided_at` / `decision_note` / `created_at` / `updated_at`
//   + 部分唯一索引 `application_port_claims_live_uq`：`UNIQUE(fde_id, port) WHERE status IN ('pending','active')`
//   + CHECK：`port_allocation_id IS NOT NULL OR status <> 'active'`（评审 B1：**active 必有 allocation** 是
//     schema 级保证，「pending 不落 allocation、批准时才落」的本分支口径由此成立；假 pool 同语义建模）。
//   ⚠ 无 `revoked_at` 列（#1380 删）：撤销时刻只记 `decided_at`（评审 S2）。
//   `applications` 表（同族迁移）含 `owner_user_id` / `status`。单测用注入式假 pool 钉语义，不碰真库。
import { newId } from './id.js';
import { isPreviewPortInPool, PREVIEW_PORT_POOL_START, PREVIEW_PORT_POOL_END } from './previewpool.js';
import { buildHostname, previewUrl } from './projects.js';
import { enqueueMaterializeChange, enqueueRouteChange } from './outbox.js';
import { enqueueFullRebuild } from './routes.js';
import { parsePageNumber, parsePageSize, paginationOf } from './pagination.js';
import { ACTIONS } from '../shared/audit-actions.js';

/** 每 FDE 的 active claim 自动通过上限（§10.1「≤10 自动 active」，超额进 pending）。 */
export const PORT_CLAIM_ACTIVE_AUTO_LIMIT = 10;

/**
 * claim 域错误载体（#1244 切片 8 接线片）：`httpStatus` 随 code 自带 ⇒ http.js 的 catch 链与
 * ApplicationError/MacroError 同形映射（零新映射规则）。`code`/`en`/`cause` 三格与接线前逐字一致
 * （port-claims.test.js 钉的就是这三格），只是从「裸 Error + 手挂属性」换成带类型的载体。
 */
export class PortClaimError extends Error {
  constructor(code, message, { httpStatus = 400, en = undefined, details = undefined, cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PortClaimError';
    this.code = code;
    this.httpStatus = httpStatus;
    if (en !== undefined) this.en = en;
    if (details !== undefined) this.details = details;
  }
}

/** code → HTTP 状态（§10.1 的错误面：400 参数 / 404 查无 / 403 越权 / 409 状态机与预留冲突）。 */
export const PORT_CLAIM_HTTP_STATUS = Object.freeze({
  port_claim_invalid_args: 400,
  port_claim_application_not_found: 404,
  port_claim_not_found: 404,
  port_claim_owner_mismatch: 403,
  port_claim_forbidden: 403,
  port_claim_bad_status: 409,
  port_claim_reserved: 409,
  port_claim_launch_command_drift: 409,
  port_claim_application_archived: 409,
});

/** claim 状态机（§3.4）：active+pending 预留端口；rejected/revoked 不占位。 */
export const PORT_CLAIM_STATUSES = Object.freeze(['pending', 'active', 'rejected', 'revoked']);
/** 可撤销的源状态（active 与 pending 均可撤；rejected/revoked 是终态）。 */
export const PORT_CLAIM_REVOCABLE = Object.freeze(['active', 'pending']);
/** claim 集合下发/预留判据覆盖的状态（active + pending 都算「已占」）。 */
export const PORT_CLAIM_LIVE = Object.freeze(['active', 'pending']);

export const PORT_CLAIM_PORT_MIN = PREVIEW_PORT_POOL_START;
export const PORT_CLAIM_PORT_MAX = PREVIEW_PORT_POOL_END;
/** launch_command 上限（与心跳 cmd 观测的截断口径一致，审计里同样只截不造）。 */
export const PORT_CLAIM_LAUNCH_COMMAND_MAX = 512;
/** route_outbox 聚合名（与 portalloc.js 同源：一条 allocation 一个聚合实例）。 */
export const PORT_CLAIM_ROUTE_AGGREGATE = 'port_allocation';

function claimError(code, message, en, cause) {
  return new PortClaimError(code, message, {
    httpStatus: PORT_CLAIM_HTTP_STATUS[code] ?? 400, en, cause,
  });
}

function invalidArgs(message, en) {
  return claimError('port_claim_invalid_args', `port-claims: ${message}`, en ? `port-claims: ${en}` : undefined);
}

/** 事务内每 FDE 锁：同一 FDE 的 claim/approve/reject/revoke 串行（配额与预留唯一性的前提）。 */
async function lockFde(client, fdeId) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`port-claims:${fdeId}`]);
}

/** 类 1 同事务审计（本地 DB 写，审计失败即整笔回滚——照 git-hosts/macros 的形状）。 */
async function insertAudit(client, { actorId = null, action, target = '', details = {} } = {}) {
  await client.query(
    'INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)',
    [actorId ?? null, action, target, JSON.stringify(details ?? {})],
  );
}

/** 纯校验（400 类零 SQL 返回）：端口必须落在安全高端号池；launch_command 必填且限长；requestedBy 必填（PR #1381 评审 S1：0081 `requested_by uuid NOT NULL`，形参默认不再是 null 的 fail-open）。 */
function assertClaimInput({ fdeId, applicationId, port, launchCommand, requestedBy, baseDomain }) {
  if (!fdeId || !applicationId) throw invalidArgs('fdeId/applicationId required', 'fdeId/applicationId are required');
  // S1：申请人在 0081 是 NOT NULL 列——缺失/空白必须在这里以 400 挡下，而不是让 INSERT 撞 23502。
  if (typeof requestedBy !== 'string' || requestedBy.trim() === '') {
    throw invalidArgs(
      'requestedBy 必填（0081 requested_by uuid NOT NULL：claim 必须可归因到申请人）',
      'requestedBy is required (0081 declares requested_by uuid NOT NULL: every claim must attribute to a requester)',
    );
  }
  if (!Number.isInteger(port) || !isPreviewPortInPool(port)) {
    throw invalidArgs(
      `port 必须是安全高端号池 ${PORT_CLAIM_PORT_MIN}–${PORT_CLAIM_PORT_MAX} 内的整数（§10.1）`,
      `port must be an integer inside the safe high range ${PORT_CLAIM_PORT_MIN}-${PORT_CLAIM_PORT_MAX}`,
    );
  }
  const cmd = typeof launchCommand === 'string' ? launchCommand.trim() : '';
  if (cmd === '' || cmd.length > PORT_CLAIM_LAUNCH_COMMAND_MAX) {
    throw invalidArgs(
      `launch_command 必填（非空、≤${PORT_CLAIM_LAUNCH_COMMAND_MAX} 字符）：清扫判据要求 cmdline 匹配它（§10.2）`,
      `launch_command is required (non-empty, ≤${PORT_CLAIM_LAUNCH_COMMAND_MAX} chars): the sweep requires the observed cmdline to match it`,
    );
  }
  if (!baseDomain) {
    throw invalidArgs('baseDomain required（hostname 与 Traefik 路由同源生成，§8.5）', 'baseDomain is required (hostname shares the route generator)');
  }
  return cmd;
}

function toClaimDto(row) {
  return {
    id: row.id,
    fde_id: row.fde_id,
    application_id: row.application_id,
    port_allocation_id: row.port_allocation_id ?? null,
    port: Number(row.port),
    launch_command: row.launch_command,
    status: row.status,
  };
}

/**
 * active claim 的 allocation 落库（同事务）：`port_allocations` 是 FDE/port/hostname/state 的权威行
 * （§10.1「claim 的 (fde_id, port) 必须匹配其引用的 allocation」）。幂等靠既有部分唯一索引
 * `(fde_id, port) WHERE state <> 'released'` + ON CONFLICT DO NOTHING（冲突目标必须带谓词，照 portalloc.js）。
 * @returns {{id: string, created: boolean}} 活行 id（新建或复用）
 */
async function ensureActiveAllocation(client, { fdeId, fdeName, baseDomain, publicBaseUrl, port }) {
  const hostname = buildHostname({ fdeName, port, baseDomain });
  const url = previewUrl(hostname, { publicBaseUrl });
  const ins = await client.query(
    `INSERT INTO port_allocations (fde_id, scope, port, role, hostname, url, exposure, state)
     VALUES ($1, 'fde', $2, 'spare', $3, $4, 'private', 'allocated')
     ON CONFLICT (fde_id, port) WHERE state <> 'released' DO NOTHING
     RETURNING id`,
    [fdeId, port, hostname, url],
  );
  if (ins.rows?.length > 0) return { id: ins.rows[0].id, created: true, hostname };
  const sel = await client.query(
    `SELECT id FROM port_allocations WHERE fde_id = $1 AND port = $2 AND state <> 'released'`,
    [fdeId, port],
  );
  if (sel.rows?.length > 0) return { id: sel.rows[0].id, created: false, hostname };
  throw claimError(
    'port_claim_reserved',
    `端口 ${port} 的 allocation 写入被并发事务抢占（DO NOTHING 未命中且活行不可见）：请重试本次 claim`,
    'the allocation insert raced with a concurrent transaction (DO NOTHING hit but no live row visible): retry this claim',
  );
}

/** 事务尾的统一收尾：新 allocation ⇒ 同事务入队派生链（Traefik 路由 + ports.json），与 portalloc 同形状。 */
async function enqueueAllocationDerivation(client, { allocationId, hostname, fdeName, port, fdeId, reason }) {
  await enqueueRouteChange(client, {
    aggregate: PORT_CLAIM_ROUTE_AGGREGATE,
    aggregateId: allocationId,
    op: 'upsert',
    payload: { fde_name: fdeName, hostname, port, scope: 'fde' },
  });
  await enqueueMaterializeChange(client, { fdeId, op: 'upsert', payload: { reason, port } });
}

/**
 * **登记 claim**（owner 经 UI / agent 经 runner tool `port.claim`，§10.1 两条注册渠道共用本函数）。
 * 事务序：BEGIN → 每 FDE 锁 → application owner 校验 → 预留预检 → 配额计数 → [active 时落 allocation + 派生链]
 *        → INSERT claim → 审计 → COMMIT。任一步失败整笔回滚（零残留由调用方的 ROLLBACK 保证）。
 * @param pool pg 连接池（本函数自管事务；照 portalloc.provisionFdePreviewPorts 的形状）
 * @param {{fdeId:string, applicationId:string, port:number, launchCommand:string, requestedBy:string,
 *          baseDomain:string, publicBaseUrl?:string|null, fdeName?:string|null, log?:object}} opts
 *          （requestedBy 必填：0081 `requested_by uuid NOT NULL`，缺失/空白 ⇒ 400 `port_claim_invalid_args` 零 SQL）
 */
export async function claimPort(pool, {
  fdeId, applicationId, port, launchCommand, requestedBy,
  baseDomain, publicBaseUrl = null, fdeName = null, log = console,
} = {}) {
  const cmd = assertClaimInput({ fdeId, applicationId, port, launchCommand, requestedBy, baseDomain });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockFde(client, fdeId);

    // 一致性（§10.1）：claim 的 fde_id 必须等于 application owner；archived 应用拒绝新 claim（§3.1）。
    const app = await client.query(`SELECT id, owner_user_id, status FROM applications WHERE id = $1`, [applicationId]);
    const appRow = app.rows?.[0];
    if (!appRow) {
      throw claimError('port_claim_application_not_found', `application ${applicationId} 不存在（claim 必须挂在注册应用上）`, `application ${applicationId} does not exist`);
    }
    if (appRow.owner_user_id !== fdeId) {
      throw claimError(
        'port_claim_owner_mismatch',
        `application ${applicationId} 的 owner 是 ${appRow.owner_user_id}，不是 claim 的 fde_id=${fdeId}（§10.1 跨表一致性）`,
        `application ${applicationId} is owned by ${appRow.owner_user_id}, not the claiming fde_id=${fdeId}`,
      );
    }
    if (appRow.status === 'archived') {
      throw claimError('port_claim_application_archived', `application ${applicationId} 已归档，拒绝新 claim（§3.1）`, `application ${applicationId} is archived; new claims are rejected`);
    }

    // 预留唯一（active+pending）：同 FDE 该端口已被别的应用占用 ⇒ 冲突；同应用重登同端口 ⇒ 幂等回现状。
    const live = await client.query(
      `SELECT id, application_id, port_allocation_id, status, launch_command FROM application_port_claims
        WHERE fde_id = $1 AND port = $2 AND status IN ('pending','active')`,
      [fdeId, port],
    );
    const holder = live.rows?.[0];
    if (holder && holder.application_id === applicationId) {
      // S6（PR #1381 评审）：launch_command 漂移**不再静默忽略**。判据是择「显式 409 类错误码」而非「原地更新 + 审计」，理由：
      //   ① launch_command 是清扫执法判据（§10.2 cmdline 匹配）——幂等重放路径（agent 每次起应用的 claimPort）
      //      只应**确认**既有 claim，不该顺手改写执法判据；调用方每次带不同命令（含时间戳/pid 类参数）会把
      //      执法判据漂成不可审的东西，且漂移本身（谁换了启动方式）恰恰是需要人看见的事。
      //   ② 换启动方式的正确生命周期是**显式** revoke → re-claim（留两条审计、allocation 语义跟着走），
      //      而不是靠重放悄悄覆盖。错误码带当前值，调用方可据此提示。
      if (typeof holder.launch_command === 'string' && holder.launch_command !== cmd) {
        throw claimError(
          'port_claim_launch_command_drift',
          `应用 ${applicationId} 在端口 ${port} 已有 claim（${holder.id}，launch_command=${JSON.stringify(holder.launch_command)}），本次登记命令 ${JSON.stringify(cmd)} 与之漂移：换启动方式请先撤销再重新 claim（执法判据以 claim 为准，§10.2）`,
          `application ${applicationId} already claims port ${port} (claim ${holder.id}, launch_command=${JSON.stringify(holder.launch_command)}) with a different launch command ${JSON.stringify(cmd)}: revoke and re-claim to change the launch command (the sweep enforces what the claim records)`,
        );
      }
      await client.query('COMMIT');
      log.log?.(`[port-claims] fde=${fdeId} application=${applicationId} 端口 ${port} 已有 ${holder.status} claim（幂等重登，零写入）`);
      // DTO 形状与非幂等分支一致（S6 附带：补 port_allocation_id 键——pending 期为 null 也要「有键」，读端不必猜形状）。
      return { ...toClaimDto({ ...holder, fde_id: fdeId, port }), idempotent: true };
    }
    if (holder) {
      throw claimError(
        'port_claim_reserved',
        `端口 ${port} 已被 claim ${holder.id}（application ${holder.application_id}，状态 ${holder.status}）预留：同 FDE 内一个端口同一时刻只属于一个应用（登记即预留，§10.1）`,
        `port ${port} is reserved by claim ${holder.id} (application ${holder.application_id}, status ${holder.status}): inside one FDE a port belongs to a single application`,
      );
    }

    // 配额与状态迁移同一事务：active 数 < 10 ⇒ 自动 active；≥10 ⇒ pending 等管理员裁决（§10.1）。
    const cnt = await client.query(
      `SELECT count(*)::int AS active_count FROM application_port_claims WHERE fde_id = $1 AND status = 'active'`,
      [fdeId],
    );
    const activeCount = Number(cnt.rows?.[0]?.active_count ?? 0);
    const status = activeCount < PORT_CLAIM_ACTIVE_AUTO_LIMIT ? 'active' : 'pending';

    // active claim 同事务落 allocation + 派生链（claim/allocation/route 不分叉）；pending 不占 allocation 行
    //（未批准的端口不生成路由/URL），批准时才落。
    let allocationId = null;
    let allocationHostname = null;
    let allocationCreated = false;
    if (status === 'active') {
      const name = fdeName ?? (await client.query(`SELECT fde_name FROM users WHERE id = $1`, [fdeId])).rows?.[0]?.fde_name;
      if (!name) {
        throw claimError('port_claim_invalid_args', `users.id=${fdeId} 没有 fde_name，无法生成预览 hostname（§8.5 同源生成）`, `users.id=${fdeId} has no fde_name; the preview hostname cannot be derived`);
      }
      const alloc = await ensureActiveAllocation(client, { fdeId, fdeName: name, baseDomain, publicBaseUrl, port });
      allocationId = alloc.id;
      allocationHostname = alloc.hostname;
      allocationCreated = alloc.created;
      if (alloc.created) {
        await enqueueAllocationDerivation(client, { allocationId: alloc.id, hostname: alloc.hostname, fdeName: name, port, fdeId, reason: 'port_claim_active' });
      }
    }

    const inserted = await client.query(
      `INSERT INTO application_port_claims
         (id, fde_id, application_id, port_allocation_id, port, launch_command, status, requested_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), now())
       RETURNING id, fde_id, application_id, port_allocation_id, port, launch_command, status`,
      [newId('apc'), fdeId, applicationId, allocationId, port, cmd, status, requestedBy],
    );
    const claim = inserted.rows[0];
    await insertAudit(client, {
      actorId: requestedBy,
      action: ACTIONS.USER_PORT_CLAIM_CREATED,
      target: `fde:${fdeId}:${port}`,
      details: { application_id: applicationId, port, status, launch_command: cmd.slice(0, 512), allocation_id: allocationId },
    });
    await client.query('COMMIT');
    log.log?.(`[port-claims] fde=${fdeId} application=${applicationId} claim 端口 ${port} → ${status}（active 数=${activeCount}，配额上限=${PORT_CLAIM_ACTIVE_AUTO_LIMIT}）`);
    return { ...toClaimDto(claim), allocation_created: allocationCreated, idempotent: false };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    // 部分唯一索引兜底（§10.1 的 DB 保证）：预检与 INSERT 之间的并发插行 ⇒ 23505 ⇒ 翻成可操作错误码。
    if (err?.code === '23505') {
      throw claimError(
        'port_claim_reserved',
        `端口 ${port} 的 (fde_id, port) 预留被部分唯一索引拒绝（并发 claim 抢位）：整笔事务已回滚，请重试`,
        `the (fde_id, port) reservation was rejected by the partial unique index (concurrent claim): the whole transaction rolled back, please retry`,
        err,
      );
    }
    throw err;
  } finally {
    client.release();
  }
}

/** 加载 claim 并上锁（approve/reject/revoke 共用）：先按 id 取行拿 fde_id，再上每 FDE 锁重查状态。 */
async function loadClaimForUpdate(client, claimId) {
  const first = await client.query(
    `SELECT id, fde_id, application_id, port_allocation_id, port, launch_command, status
       FROM application_port_claims WHERE id = $1`,
    [claimId],
  );
  const row = first.rows?.[0];
  if (!row) throw claimError('port_claim_not_found', `claim ${claimId} 不存在`, `claim ${claimId} does not exist`);
  await lockFde(client, row.fde_id);
  const again = await client.query(
    `SELECT id, fde_id, application_id, port_allocation_id, port, launch_command, status
       FROM application_port_claims WHERE id = $1 FOR UPDATE`,
    [claimId],
  );
  const locked = again.rows?.[0];
  if (!locked) throw claimError('port_claim_not_found', `claim ${claimId} 在锁窗口内被删除`, `claim ${claimId} vanished inside the lock window`);
  return locked;
}

function assertTransition(from) {
  if (from !== 'pending') {
    throw claimError(
      'port_claim_bad_status',
      `claim 当前状态是 ${from}，只有 pending 可被批准/驳回（active 走 revoke，rejected/revoked 是终态）`,
      `claim status is ${from}; only pending can be approved/rejected (active goes through revoke; rejected/revoked are terminal)`,
    );
  }
}

/**
 * **管理员批准** pending → active（§10.1：批准后的 claim 即使超 10 也是 active ⇒ 此处不再查配额）。
 * pending claim 登记时不落 allocation，批准时才落（同事务 + 派生链），保证 active claim 必有匹配 allocation。
 */
export async function approveClaim(pool, { claimId, decidedBy = null, note = null, baseDomain, publicBaseUrl = null, log = console } = {}) {
  if (!claimId) throw invalidArgs('claimId required', 'claimId is required');
  if (!baseDomain) throw invalidArgs('baseDomain required（批准即生成预览 hostname/路由，§8.5）', 'baseDomain is required (approval derives the preview hostname)');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claim = await loadClaimForUpdate(client, claimId);
    assertTransition(claim.status);

    const fdeName = (await client.query(`SELECT fde_name FROM users WHERE id = $1`, [claim.fde_id])).rows?.[0]?.fde_name;
    if (!fdeName) throw claimError('port_claim_invalid_args', `users.id=${claim.fde_id} 没有 fde_name，无法生成预览 hostname`, `users.id=${claim.fde_id} has no fde_name`);
    const alloc = await ensureActiveAllocation(client, {
      fdeId: claim.fde_id, fdeName, baseDomain, publicBaseUrl, port: Number(claim.port),
    });
    if (alloc.created) {
      await enqueueAllocationDerivation(client, { allocationId: alloc.id, hostname: alloc.hostname, fdeName, port: Number(claim.port), fdeId: claim.fde_id, reason: 'port_claim_approved' });
    }

    const updated = await client.query(
      `UPDATE application_port_claims
          SET status = 'active', port_allocation_id = $2, decided_by = $3, decided_at = now(),
              decision_note = $4, updated_at = now()
        WHERE id = $1
        RETURNING id, fde_id, application_id, port_allocation_id, port, launch_command, status`,
      [claimId, alloc.id, decidedBy, note],
    );
    await insertAudit(client, {
      actorId: decidedBy,
      action: ACTIONS.ADMIN_PORT_CLAIM_APPROVED,
      target: `fde:${claim.fde_id}:${claim.port}`,
      details: { application_id: claim.application_id, port: Number(claim.port), note },
    });
    await client.query('COMMIT');
    log.log?.(`[port-claims] claim=${claimId} pending → active（管理员批准，可超 ${PORT_CLAIM_ACTIVE_AUTO_LIMIT} 上限）`);
    return toClaimDto(updated.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** **管理员驳回** pending → rejected（不消费配额、不占位；号码随预留释放可再 claim）。 */
export async function rejectClaim(pool, { claimId, decidedBy = null, note = null, log = console } = {}) {
  if (!claimId) throw invalidArgs('claimId required', 'claimId is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claim = await loadClaimForUpdate(client, claimId);
    assertTransition(claim.status);
    const updated = await client.query(
      `UPDATE application_port_claims
          SET status = 'rejected', decided_by = $2, decided_at = now(), decision_note = $3, updated_at = now()
        WHERE id = $1
        RETURNING id, fde_id, application_id, port_allocation_id, port, launch_command, status`,
      [claimId, decidedBy, note],
    );
    await insertAudit(client, {
      actorId: decidedBy,
      action: ACTIONS.ADMIN_PORT_CLAIM_REJECTED,
      target: `fde:${claim.fde_id}:${claim.port}`,
      details: { application_id: claim.application_id, port: Number(claim.port), note },
    });
    await client.query('COMMIT');
    log.log?.(`[port-claims] claim=${claimId} pending → rejected`);
    return toClaimDto(updated.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * **撤销** active|pending → revoked（owner 或管理员；权限判定在调用方，本函数只管状态机）。
 * 撤销即释放预留；若该 claim 挂着活 allocation，同事务释放（`state='released'` + 撤 active preview_grants，
 * 照 `moveFdePreviewBlock` 的既有写法）并入队派生链——claim/allocation/route 不分叉（§10.1）。
 * 审计口径（PR #1381 评审 N2）：**撤销统一走 `user.port_claim_revoked` 命名空间**——撤销在语义上是
 * 「owner 域的撤回动作」，管理员代撤也是替 owner 撤（不是管理员自己的配置变更），所以不另开
 * `admin.port_claim_revoked`；actor 身份由审计行的 `actor_id` 区分，`details.from_status` 记源状态。
 * 撤销时刻只记 `decided_at`（0081 无 `revoked_at` 列，PR #1380 已删；本函数不写也不读该列）。
 */
export async function revokeClaim(pool, { claimId, actorId = null, reason = null, log = console } = {}) {
  if (!claimId) throw invalidArgs('claimId required', 'claimId is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claim = await loadClaimForUpdate(client, claimId);
    if (!PORT_CLAIM_REVOCABLE.includes(claim.status)) {
      throw claimError(
        'port_claim_bad_status',
        `claim 当前状态是 ${claim.status}，只有 active/pending 可撤销（rejected/revoked 是终态）`,
        `claim status is ${claim.status}; only active/pending can be revoked`,
      );
    }
    const updated = await client.query(
      `UPDATE application_port_claims
          SET status = 'revoked', decided_by = $2, decided_at = now(), decision_note = $3, updated_at = now()
        WHERE id = $1
        RETURNING id, fde_id, application_id, port_allocation_id, port, launch_command, status`,
      [claimId, actorId, reason],
    );

    // allocation 释放（有活行才动；released 不占位 ⇒ 号码可复用）。
    let releasedAllocation = false;
    if (claim.port_allocation_id) {
      const rel = await client.query(
        `UPDATE port_allocations
            SET state = 'released', released_at = COALESCE(released_at, now())
          WHERE id = $1 AND state <> 'released'
          RETURNING id`,
        [claim.port_allocation_id],
      );
      releasedAllocation = rel.rows?.length > 0;
      if (releasedAllocation) {
        await client.query(
          `UPDATE preview_grants
              SET state = 'revoked', revoked_at = COALESCE(revoked_at, now())
            WHERE allocation_id = ANY($1::uuid[]) AND state = 'active'`,
          [[claim.port_allocation_id]],
        );
        const fdeName = (await client.query(`SELECT fde_name FROM users WHERE id = $1`, [claim.fde_id])).rows?.[0]?.fde_name;
        await enqueueAllocationDerivation(client, {
          allocationId: claim.port_allocation_id,
          hostname: null,
          fdeName: fdeName ?? null,
          port: Number(claim.port),
          fdeId: claim.fde_id,
          reason: 'port_claim_revoked',
        });
      }
    }
    await insertAudit(client, {
      actorId,
      action: ACTIONS.USER_PORT_CLAIM_REVOKED,
      target: `fde:${claim.fde_id}:${claim.port}`,
      details: { application_id: claim.application_id, port: Number(claim.port), from_status: claim.status },
    });
    await client.query('COMMIT');
    log.log?.(`[port-claims] claim=${claimId} ${claim.status} → revoked（allocation 释放=${releasedAllocation}）`);
    return { ...toClaimDto(updated.rows[0]), released_allocation: releasedAllocation };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * **心跳下发用**的 claim 集合（§10.2：agentd 无 DB 访问，claim 集只能随 U4 心跳下行）。
 * 返回 `active + pending` 两类 + `status` 字段：pending 也算「已预留」（§10.1 登记即预留），
 * 清扫侧对 pending claim 上匹配 cwd/launch_command 的进程同样不杀不告（那是 owner 自己的应用，
 * 管理员未批准前杀掉过于激进）；不匹配的照判非法（claim 集缺失/过期时仍只 warn）。
 * `app_dir` 用容器内 `~` 归一形态（与 `port_observations.cwd` / listeners.js 的 normalizeCwd 同口径），
 * portal 不需要知道容器家目录。
 * ⚠ best-effort 由调用方（internal.js 心跳）负责：表缺失（0081 未合入）⇒ 抛错 ⇒ 调用方按「缺失」处理。
 */
export async function listHeartbeatPortClaims(clientOrPool, { fdeId } = {}) {
  if (!fdeId) throw invalidArgs('fdeId required', 'fdeId is required');
  const r = await clientOrPool.query(
    `SELECT id, application_id, port, launch_command, status
       FROM application_port_claims
      WHERE fde_id = $1 AND status IN ('active','pending')
      ORDER BY port ASC`,
    [fdeId],
  );
  return {
    at: new Date().toISOString(),
    claims: (r.rows ?? []).map((row) => ({
      claim_id: row.id,
      port: Number(row.port),
      status: row.status,
      application_id: row.application_id,
      app_dir: `~/projects/${row.application_id}`,
      launch_command: row.launch_command,
    })),
  };
}

/**
 * 心跳**上行** `sweep_events` 的消毒（容器上报 = 半可信输入；照 sanitizeListeners 的口径）：
 * 非法条目丢弃、字符串截断、封顶。非数组 ⇒ []。
 */
export const SWEEP_EVENTS_MAX = 16;
export function sanitizeSweepEvents(raw) {
  if (!Array.isArray(raw)) return [];
  const str = (v, max) => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : null);
  const out = [];
  for (const item of raw.slice(0, SWEEP_EVENTS_MAX)) {
    if (!item || typeof item !== 'object') continue;
    const port = Number(item.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const event = item.event === 'killed' ? 'killed' : item.event === 'warn' ? 'warn' : null;
    if (!event) continue;
    const pid = Number.isInteger(item.pid) && item.pid > 0 ? item.pid : null;
    let at = null;
    if (typeof item.at === 'string' || typeof item.at === 'number') {
      const d = new Date(item.at);
      if (!Number.isNaN(d.getTime())) at = d.toISOString();
    }
    const signals = Array.isArray(item.signals)
      ? item.signals.filter((s) => s === 'SIGTERM' || s === 'SIGKILL').slice(0, 2)
      : null;
    out.push({
      event,
      port,
      pid,
      listen_addr: str(item.listen_addr, 64),
      cwd: str(item.cwd, 512),
      cmd: str(item.cmd, 200),
      reason: str(item.reason, 160),
      signals: signals && signals.length > 0 ? signals : null,
      at,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTTP 接线面（#1244 切片 8 接线片）：列表 / 单行读 / 带权限撤销 / active claims 的路由派生。
// 口径与上面状态机家族一致：**SQL 只在模块**，http.js 只鉴权与转发；假 pool 直测本模块。
// ---------------------------------------------------------------------------

/** 读面 DTO：写面 toClaimDto 的八键 + 撤销/审批留痕（decided_*、requested_by、created_at）。 */
function toClaimReadDto(row) {
  return {
    ...toClaimDto(row),
    requested_by: row.requested_by ?? null,
    decided_by: row.decided_by ?? null,
    decided_at: row.decided_at ?? null,
    decision_note: row.decision_note ?? null,
    created_at: row.created_at ?? null,
  };
}

const CLAIM_READ_COLUMNS = `id, fde_id, application_id, port_allocation_id, port, launch_command, status,
        requested_by, decided_by, decided_at, decision_note, created_at`;

/** 应用存在性 + owner 校验（读面用；查无 ⇒ 404 `port_claim_application_not_found`）。 */
async function assertApplicationReadable(clientOrPool, { applicationId, actorId, actorIsAdmin }) {
  const r = await clientOrPool.query(
    `SELECT id, owner_user_id, status FROM applications WHERE id = $1`,
    [applicationId],
  );
  const row = r.rows?.[0];
  if (!row) {
    throw claimError('port_claim_application_not_found', `application ${applicationId} 不存在`, `application ${applicationId} does not exist`);
  }
  // owner/admin 之外 ⇒ 404（§4.1 口径：claim 是 owner 私域数据，不给第三方留探测面，与 archived 同格）。
  if (row.owner_user_id !== actorId && actorIsAdmin !== true) {
    throw claimError('port_claim_application_not_found', `application ${applicationId} 对本actor 不可见（查无口径）`, `application ${applicationId} is not visible to this actor (answered as not-found)`);
  }
  return row;
}

/**
 * **GET /api/applications/:id/port-claims**：本应用的全部 claim（含终态历史，port 升序）。
 * 可见性：owner 与 admin；第三方一律 404（不留探测面）。只读、零审计。
 */
export async function listApplicationPortClaims(clientOrPool, {
  applicationId, actorId, actorIsAdmin = false,
} = {}) {
  if (!applicationId || !actorId) throw invalidArgs('applicationId/actorId required', 'applicationId/actorId are required');
  await assertApplicationReadable(clientOrPool, { applicationId, actorId, actorIsAdmin });
  const r = await clientOrPool.query(
    `SELECT ${CLAIM_READ_COLUMNS} FROM application_port_claims
      WHERE application_id = $1 ORDER BY port ASC, created_at DESC`,
    [applicationId],
  );
  return { items: (r.rows ?? []).map(toClaimReadDto) };
}

/** 按 id 读单条 claim（撤销/审批前先取行拿 fde_id 做越权判定）；查无 ⇒ null（调用方映 404）。 */
export async function getPortClaimById(clientOrPool, { claimId } = {}) {
  if (!claimId) throw invalidArgs('claimId required', 'claimId is required');
  const r = await clientOrPool.query(
    `SELECT ${CLAIM_READ_COLUMNS} FROM application_port_claims WHERE id = $1`,
    [claimId],
  );
  const row = r.rows?.[0];
  return row ? toClaimReadDto(row) : null;
}

/**
 * **GET /api/admin/port-claims**：跨 FDE 列表（status 过滤 + 页码分页，§1.3 口径同 audit 面）。
 * `status` 非法 ⇒ 400；缺省 = 全状态。附 `fde_name`（管理台要认人）。只读、零审计。
 */
export async function listAdminPortClaims(pool, {
  status = null, page = null, pageSize = null,
} = {}) {
  if (status !== null && status !== '' && !PORT_CLAIM_STATUSES.includes(status)) {
    throw invalidArgs(
      `status 只能是 ${PORT_CLAIM_STATUSES.join('|')} 或留空`,
      `status must be one of ${PORT_CLAIM_STATUSES.join('|')} or empty`,
    );
  }
  const p = parsePageNumber(page);
  const ps = parsePageSize(pageSize);
  const where = status ? 'WHERE c.status = $1' : '';
  const baseParams = status ? [status] : [];
  const cnt = await pool.query(
    `SELECT count(*)::int AS total FROM application_port_claims c ${where}`,
    baseParams,
  );
  const total = Number(cnt.rows?.[0]?.total ?? 0);
  const r = await pool.query(
    `SELECT ${CLAIM_READ_COLUMNS.split(',').map((c) => `c.${c.trim()}`).join(', ')}, u.fde_name
       FROM application_port_claims c
       LEFT JOIN users u ON u.id = c.fde_id
       ${where}
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT $${baseParams.length + 1} OFFSET $${baseParams.length + 2}`,
    [...baseParams, ps, (p - 1) * ps],
  );
  return {
    items: (r.rows ?? []).map((row) => ({ ...toClaimReadDto(row), fde_name: row.fde_name ?? null })),
    pagination: paginationOf({ page: p, pageSize: ps, total }),
  };
}

/**
 * **带越权判据的撤销**（owner 撤自己的 / admin 代撤；revokeClaim 本身只管状态机）：
 * 先读行（查无 ⇒ 404），`fde_id` 对不上且非 admin ⇒ 404（与读面同口径：不给别人的 claim 留探测面），
 * 通过后转 revokeClaim（allocation 释放、派生链、审计都在那一笔事务里）。
 */
export async function revokeClaimChecked(pool, {
  claimId, actorId, actorIsAdmin = false, applicationId = null, reason = null, log = console,
} = {}) {
  const claim = await getPortClaimById(pool, { claimId });
  if (!claim) {
    throw claimError('port_claim_not_found', `claim ${claimId} 不存在`, `claim ${claimId} does not exist`);
  }
  // 路径里的应用与 claim 不同行 ⇒ 同「查无」口径（不给别人的应用套一个 claim 号碰运气）。
  if (applicationId && claim.application_id !== applicationId) {
    throw claimError('port_claim_not_found', `claim ${claimId} 不属于应用 ${applicationId}（查无口径）`, `claim ${claimId} does not belong to application ${applicationId} (answered as not-found)`);
  }
  if (claim.fde_id !== actorId && actorIsAdmin !== true) {
    throw claimError('port_claim_not_found', `claim ${claimId} 不存在或不属于本actor（查无口径）`, `claim ${claimId} does not exist or belongs to another actor (answered as not-found)`);
  }
  return revokeClaim(pool, { claimId, actorId, reason, log });
}

/**
 * **纯函数：按 active claims 生成路由定义**（§10.1「路由派生自 active claims」，M3 的第一块）。
 * 入参是「claim 行 + fde_name + 活 allocation 的 hostname/url」（调用方负责 JOIN，本函数零 SQL、零 IO）；
 * 非 active 的行**直接不进路由**（pending/rejected/revoked 一律排除）。hostname/url 以 allocation 行为准
 * （§10.1 跨表一致性的权威行）；行缺 hostname 时按 §8.5 同源重算兜底。
 */
export function routesFromActiveClaims(rows, { baseDomain, publicBaseUrl = null } = {}) {
  if (!baseDomain) throw invalidArgs('baseDomain required', 'baseDomain is required');
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.status !== 'active') continue;
    const port = Number(row.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const hostname = (typeof row.hostname === 'string' && row.hostname !== '')
      ? row.hostname
      : (row.fde_name ? buildHostname({ fdeName: row.fde_name, port, baseDomain }) : null);
    if (!hostname) continue;
    out.push({
      claim_id: row.id,
      application_id: row.application_id,
      port,
      hostname,
      url: row.url ?? previewUrl(hostname, { publicBaseUrl }),
      allocation_id: row.port_allocation_id ?? null,
    });
  }
  return out.sort((a, b) => (a.hostname < b.hostname ? -1 : a.hostname > b.hostname ? 1 : 0));
}

/** DB 腿：active claims × 活 allocation（JOIN users/allocation）→ routesFromActiveClaims。只读。 */
export async function listActiveClaimRoutes(pool, { baseDomain, publicBaseUrl = null, fdeId = null } = {}) {
  const params = [];
  let where = `WHERE c.status = 'active'`;
  if (fdeId) { params.push(fdeId); where += ` AND c.fde_id = $${params.length}`; }
  const r = await pool.query(
    `SELECT c.id, c.fde_id, c.application_id, c.port_allocation_id, c.port, c.status,
            u.fde_name, a.hostname, a.url
       FROM application_port_claims c
       JOIN users u ON u.id = c.fde_id
       LEFT JOIN port_allocations a ON a.id = c.port_allocation_id AND a.state <> 'released'
       ${where}
      ORDER BY a.hostname NULLS LAST, c.port ASC`,
    params,
  );
  return { routes: routesFromActiveClaims(r.rows ?? [], { baseDomain, publicBaseUrl }) };
}

/**
 * 全量重生成入口（§10.1「迁移/变更后从当前 claims 重新生成 Traefik 定义」）：复用 routes.js 的
 * `enqueueFullRebuild`（全量重建不读 payload，desired state 由 readRouteDesiredState 现查 DB ⇒
 * 路由集合恒等于「活 allocation 行」= active claims 的同事务镜像；pending/rejected/revoked 天然不在）。
 * 端口 claim 的状态机三笔（active/approve/revoke）已在各自事务里 enqueueAllocationDerivation；
 * 本函数是「迁移收口/漂移修复」时的兜底入口。
 */
export async function regenerateRoutesFromActiveClaims(pool, { log = console } = {}) {
  await enqueueFullRebuild(pool);
  log.log?.('[port-claims] active claims ⇒ 已入队 Traefik 全量重建（routes.js reconciler 消费）');
  return { enqueued: true };
}
